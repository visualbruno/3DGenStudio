"""Run an AI-written Blender Python script and return its meshes ("Model with AI").

The `script` op of the modeling vocabulary (modeling/ops.js): the AI writes
ordinary bpy code, this worker runs it in an empty scene and returns every
visible mesh the scene ends with - modifiers applied, instances realised,
in glTF axes - plus each one's material.

Invoked as a subprocess by app/services/mesh_script.py:
  python script_worker.py --script code.py --options options.json --output-dir dir
Writes geometry.bin (per group: float32 positions, then uint32 indices) and
reports the layout on stdout. Never import this module from the service: bpy
is not thread-safe, and the code it runs is the AI's.

Options:
  params         {name: number}: the model's params, readable as P["NAME"] or P.NAME
  inputs         path of a JSON list of shapes put into the scene first, as
                 objects named after them: [{name, positions_b64, indices_b64,
                 material}] (glTF axes, float32 / uint32)
  max_triangles  error when the scene holds more
  max_objects    error when it holds more groups (objects x materials)

Protocol: JSON lines on stdout prefixed with GENSTUDIO_EVT (bpy and the script
print their own lines; the parent keeps the script's print() output as the log).
A script error is a normal result (ok false, with its line); exit codes: 0 done,
2 internal error, 4 bpy missing.
"""
from __future__ import annotations

import argparse
import contextlib
import io
import json
import math
import os
import sys
import time
import traceback

SENTINEL = "GENSTUDIO_EVT "  # keep in sync with app/services/mesh_script.py
SCRIPT_NAME = "<script>"
LOG_LIMIT = 4000


def emit(obj: dict) -> None:
    sys.__stdout__.write(SENTINEL + json.dumps(obj, separators=(",", ":")) + "\n")
    sys.__stdout__.flush()


def finish(result: dict, code: int = 0) -> None:
    emit({"type": "result", **result})
    sys.exit(code)


class Params(dict):
    """The model's params: P["WIDTH"] or P.WIDTH, with a useful error for a typo."""

    names: list = []

    def __missing__(self, key):
        if key in self.names:
            raise KeyError(f"param {key!r} reaches a script only when its name is written in the code, e.g. P[{key!r}]")
        known = ", ".join(sorted(set(self.names) | set(self))) or "none"
        raise KeyError(f"no param {key!r} in this model (params: {known})")

    def __getattr__(self, key):
        try:
            return self[key]
        except KeyError as exc:
            raise AttributeError(str(exc)) from None


def _linear(c: float) -> float:
    c = max(0.0, min(1.0, float(c)))
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def _srgb(c: float) -> float:
    c = max(0.0, min(1.0, float(c)))
    return c * 12.92 if c <= 0.0031308 else 1.055 * c ** (1 / 2.4) - 0.055


def material_info(mat) -> dict | None:
    """A Blender material -> {name, color (sRGB 0..1), roughness, metallic}."""
    if mat is None:
        return None
    color = list(mat.diffuse_color[:3])
    roughness = float(mat.roughness)
    metallic = float(mat.metallic)
    bsdf = None
    if mat.node_tree:
        bsdf = next((n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
    if bsdf is not None:
        # The node's values win, except where the script left a node input at
        # Blender's default and set the material's viewport value instead
        # (mat.diffuse_color = red is a common way to colour a material).
        # A linked input keeps its default (a texture is not one colour).
        inputs = {i.name: i for i in bsdf.inputs}
        near = lambda a, b: all(abs(x - y) < 1e-3 for x, y in zip(a, b))  # noqa: E731
        if "Base Color" in inputs:
            node_color = list(inputs["Base Color"].default_value[:3])
            if not (near(node_color, (0.8, 0.8, 0.8)) and not near(color, (0.8, 0.8, 0.8))):
                color = node_color
        if "Roughness" in inputs:
            node_rough = float(inputs["Roughness"].default_value)
            if not (abs(node_rough - 0.5) < 1e-3 and abs(roughness - 0.4) > 1e-3):
                roughness = node_rough
        if "Metallic" in inputs:
            node_metal = float(inputs["Metallic"].default_value)
            if not (node_metal < 1e-3 and metallic > 1e-3):
                metallic = node_metal
    return {
        "name": mat.name,
        "color": [round(_srgb(c), 4) for c in color],
        "roughness": round(max(0.0, min(1.0, roughness)), 3),
        "metallic": round(max(0.0, min(1.0, metallic)), 3),
    }


def add_inputs(bpy, np, inputs: list, max_triangles: int) -> list[str]:
    """The model's shapes the op sends in, as Blender objects named after their op ids."""
    import base64

    names = []
    total = 0
    for item in inputs:
        name = item["name"]
        pos = np.frombuffer(base64.b64decode(item["positions_b64"]), dtype=np.float32).astype(np.float64).reshape(-1, 3)
        tri = np.frombuffer(base64.b64decode(item["indices_b64"]), dtype=np.uint32).astype(np.int64).reshape(-1, 3)
        total += len(tri)
        if total > max_triangles:
            raise ValueError(f"the inputs hold more than {max_triangles} triangles (at {name!r}): send fewer or "
                             "lighter shapes, or ask the user to raise Max triangles per script in Settings > AI Agent")
        if len(tri) and int(tri.max()) >= len(pos):
            raise ValueError(f"input {name!r} is malformed (an index past its vertices)")
        # One welded mesh: subdivision and modifiers tear a mesh whose
        # vertices are split along its edges.
        key = np.round(pos * 1e6).astype(np.int64)
        _, first, inverse = np.unique(key, axis=0, return_index=True, return_inverse=True)
        pos = pos[first]
        tri = inverse.reshape(-1)[tri]
        tri = tri[(tri[:, 0] != tri[:, 1]) & (tri[:, 1] != tri[:, 2]) & (tri[:, 0] != tri[:, 2])]
        # glTF (x, y up, z toward the viewer) -> Blender (x, y away, z up).
        verts = np.column_stack((pos[:, 0], -pos[:, 2], pos[:, 1]))
        me = bpy.data.meshes.new(name)
        me.from_pydata(verts.tolist(), [], tri.tolist())
        me.validate()
        ob = bpy.data.objects.new(name, me)
        bpy.context.collection.objects.link(ob)
        m = item.get("material") or None
        if m and (m.get("name") or m.get("color")):
            # Named after the model's material (a preset or a material op), so
            # an object that keeps it comes back with that material.
            mat_name = m.get("name") or f"{name}_color"
            mat = bpy.data.materials.get(mat_name) or bpy.data.materials.new(mat_name)
            bsdf = next((n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None) if mat.node_tree else None
            color = m.get("color")
            if color and None not in color:
                lin = [_linear(c) for c in color]
                mat.diffuse_color = (*lin, 1.0)
                if bsdf is not None and "Base Color" in bsdf.inputs:
                    bsdf.inputs["Base Color"].default_value = (*lin, 1.0)
            for key_name, socket in (("roughness", "Roughness"), ("metallic", "Metallic")):
                value = m.get(key_name)
                if value is not None:
                    setattr(mat, key_name, float(value))
                    if bsdf is not None and socket in bsdf.inputs:
                        bsdf.inputs[socket].default_value = float(value)
            me.materials.append(mat)
        names.append(ob.name)
    return names


def script_error(code_lines: list[str], exc: BaseException) -> dict:
    """The script's own line and message for an exception (not bpy's internals)."""
    line = None
    if isinstance(exc, SyntaxError) and exc.filename == SCRIPT_NAME:
        line = exc.lineno
    else:
        for frame in traceback.extract_tb(exc.__traceback__):
            if frame.filename == SCRIPT_NAME:
                line = frame.lineno
    message = f"{type(exc).__name__}: {exc}"
    if line and 0 < line <= len(code_lines):
        message = f"line {line}: {message} (in: {code_lines[line - 1].strip()[:160]})"
    return {"ok": False, "error": message, "line": line}


def collect(bpy, np, max_triangles: int, max_objects: int, out_path: str) -> dict:
    """Every visible mesh of the evaluated scene, grouped by object and material."""
    depsgraph = bpy.context.evaluated_depsgraph_get()
    groups: dict[str, dict] = {}
    order: list[str] = []
    total = 0
    convertible = {"MESH", "CURVE", "SURFACE", "META", "FONT"}

    for inst in depsgraph.object_instances:
        ob = inst.object
        if ob.type not in convertible:
            continue
        orig = ob.original
        if orig.name.startswith("_"):
            continue  # helper objects: the script's own cutters, guides...
        if not inst.is_instance:
            if orig.hide_render or not orig.visible_get():
                continue
            if ob.is_instancer and not ob.show_instancer_for_render:
                continue
        try:
            mesh = ob.to_mesh()
        except RuntimeError:
            continue
        try:
            mesh.calc_loop_triangles()
            n_tri = len(mesh.loop_triangles)
            n_vert = len(mesh.vertices)
            if not n_tri or not n_vert:
                continue
            total += n_tri
            if total > max_triangles:
                biggest = sorted(((g["name"], g["triangles"]) for g in groups.values()), key=lambda x: -x[1])[:5]
                listed = ", ".join(f"{n} {t}" for n, t in biggest)
                raise ValueError(
                    f"the scene has more than {max_triangles} triangles (at {orig.name!r}); "
                    f"lower subdivision levels, counts or resolution, or ask the user to raise Max triangles "
                    f"per script in Settings > AI Agent (largest so far: {listed or 'none'})"
                )
            co = np.empty(n_vert * 3, dtype=np.float64)
            mesh.vertices.foreach_get("co", co)
            co = co.reshape(-1, 3)
            m = np.array(inst.matrix_world, dtype=np.float64)
            world = co @ m[:3, :3].T + m[:3, 3]
            # Blender (x, y away, z up) -> glTF (x, y up, z toward the viewer).
            gl = np.column_stack((world[:, 0], world[:, 2], -world[:, 1]))
            tri = np.empty(n_tri * 3, dtype=np.int64)
            mesh.loop_triangles.foreach_get("vertices", tri)
            tri = tri.reshape(-1, 3)
            if np.linalg.det(m[:3, :3]) < 0:
                tri = tri[:, [0, 2, 1]]  # a mirrored object: keep its triangles facing out
            mat_index = np.empty(n_tri, dtype=np.int64)
            mesh.loop_triangles.foreach_get("material_index", mat_index)
            # Weld vertices at the same spot: curves with filled caps (and
            # some modifiers) leave duplicates there, which reads as open.
            key = np.round(gl * 1e6).astype(np.int64)
            _, first, inverse = np.unique(key, axis=0, return_index=True, return_inverse=True)
            gl = gl[first]
            tri = inverse.reshape(-1)[tri]
            keep = (tri[:, 0] != tri[:, 1]) & (tri[:, 1] != tri[:, 2]) & (tri[:, 0] != tri[:, 2])
            tri, mat_index = tri[keep], mat_index[keep]
            slots = [s.material for s in ob.material_slots] or list(mesh.materials)
            used = np.unique(mat_index)
            for idx in used:
                mat = slots[idx] if 0 <= idx < len(slots) else None
                key = orig.name if len(used) == 1 else f"{orig.name}.{mat.name if mat else idx}"
                sel = tri[mat_index == idx]
                verts_used, remap = np.unique(sel.ravel(), return_inverse=True)
                g = groups.get(key)
                if g is None:
                    if len(groups) >= max_objects:
                        raise ValueError(
                            f"the scene has more than {max_objects} objects (with one part per material); "
                            "join small objects (bpy.ops.object.join) or prefix helpers with _"
                        )
                    g = {"name": key, "object": orig.name, "material": material_info(mat),
                         "positions": [], "indices": [], "vertices": 0, "triangles": 0}
                    groups[key] = g
                    order.append(key)
                g["positions"].append(gl[verts_used].astype(np.float32))
                g["indices"].append((remap.reshape(-1, 3) + g["vertices"]).astype(np.uint32))
                g["vertices"] += len(verts_used)
                g["triangles"] += len(sel)
        finally:
            ob.to_mesh_clear()

    layout = []
    with open(out_path, "wb") as f:
        offset = 0
        for key in order:
            g = groups[key]
            pos = np.concatenate(g["positions"]).ravel()
            ind = np.concatenate(g["indices"]).ravel()
            f.write(pos.tobytes())
            f.write(ind.tobytes())
            layout.append({
                "name": g["name"], "object": g["object"], "material": g["material"],
                "vertices": int(g["vertices"]), "triangles": int(g["triangles"]),
                "offset": offset,
            })
            offset += pos.nbytes + ind.nbytes
    return {"groups": layout, "triangles": total}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--script", required=True)
    parser.add_argument("--options", required=True)
    parser.add_argument("--output-dir", required=True)
    args = parser.parse_args()

    started = time.time()
    with open(args.options, encoding="utf-8") as f:
        options = json.load(f)
    with open(args.script, encoding="utf-8") as f:
        code = f.read()
    code_lines = code.splitlines()

    try:
        import bpy
        import numpy as np
    except ImportError as exc:
        finish({"ok": False, "error": f"bpy is not installed in the Mesh Tools environment ({exc})"}, 4)
        return

    try:
        compiled = compile(code, SCRIPT_NAME, "exec")
    except SyntaxError as exc:
        finish({**script_error(code_lines, exc), "log": ""})
        return

    bpy.ops.wm.read_factory_settings(use_empty=True)
    max_triangles = int(options.get("max_triangles") or 300000)
    inputs = []
    if options.get("inputs"):
        with open(options["inputs"], encoding="utf-8") as f:
            inputs = json.load(f)
    try:
        add_inputs(bpy, np, inputs, max_triangles)
    except ValueError as exc:
        finish({"ok": False, "error": str(exc), "line": None, "log": ""})
        return
    os.chdir(args.output_dir)  # anything the script writes lands in the job folder
    log = io.StringIO()
    scope = {"__name__": "__main__", "__file__": SCRIPT_NAME, "bpy": bpy, "math": math,
             "P": Params({k: float(v) for k, v in (options.get("params") or {}).items()})}
    scope["P"].names = [str(n) for n in options.get("param_names") or []]
    emit({"type": "progress", "stage": "running", "frac": 0.1, "message": "Running the script"})
    try:
        with contextlib.redirect_stdout(log), contextlib.redirect_stderr(log):
            exec(compiled, scope)  # noqa: S102 - running the AI's script is this worker's job
    except SystemExit as exc:
        if exc.code not in (None, 0):
            finish({"ok": False, "error": f"the script called exit({exc.code})", "line": None,
                    "log": log.getvalue()[-LOG_LIMIT:]})
            return
    except BaseException as exc:  # noqa: BLE001 - every script failure goes back to the AI
        finish({**script_error(code_lines, exc), "log": log.getvalue()[-LOG_LIMIT:]})
        return

    emit({"type": "progress", "stage": "meshes", "frac": 0.8, "message": "Collecting the meshes"})
    try:
        out = collect(bpy, np, max_triangles, int(options.get("max_objects") or 64),
                      os.path.join(args.output_dir, "geometry.bin"))
    except ValueError as exc:
        finish({"ok": False, "error": str(exc), "line": None, "log": log.getvalue()[-LOG_LIMIT:]})
        return
    except Exception as exc:  # noqa: BLE001
        finish({"ok": False, "error": f"reading the scene failed: {type(exc).__name__}: {exc}", "line": None,
                "log": log.getvalue()[-LOG_LIMIT:]}, 2)
        return

    finish({
        "ok": True,
        **out,
        "log": log.getvalue()[-LOG_LIMIT:],
        "seconds": round(time.time() - started, 2),
        "blender": bpy.app.version_string,
    })


if __name__ == "__main__":
    main()
