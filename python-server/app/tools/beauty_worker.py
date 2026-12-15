"""GLB -> PNG beauty renders for "Model with AI" (headless Blender, Cycles).

The modeling tools see their work through a fast CPU renderer written in JS
(modeling/render.js). This is the slow, path-traced version of the same shots:
real soft shadows, bounced light, glass that refracts, emissive parts that
light their surroundings. Cameras and light come RESOLVED from the JS side
(render.js beautySetup), so a beauty shot frames and lights the model like the
fast preview the AI already judged.

Invoked as a subprocess by app/services/mesh_beauty.py:
  python beauty_worker.py --input in.glb --options options.json --output-dir dir
Writes shot_0.png, shot_1.png... Never import this module from the service:
bpy is not thread-safe, holds ~1 GB once imported, and a crash inside Blender
must not take the API down.

Options (all colours LINEAR rgb, all positions in glTF space: Y up, metres):
  cameras  [{position, target, fov}]   fov = vertical, degrees
  look     {sunDir, sunColor, softness, skyStrength, envTop, envHorizon,
            bgTop, bgHorizon, groundAlbedo, ground, exposure, sceneRadius}
  size     pixels (square)          samples  path-tracing samples
  clay     one matte grey for every model part
  device   auto (a GPU when Cycles finds one) | cpu | gpu

Protocol: JSON lines on stdout prefixed with GENSTUDIO_EVT (bpy prints its own
noise; the parent ignores the rest). Exit codes: 0 ok, 2 render error, 4 bpy missing.
"""
from __future__ import annotations

import argparse
import json
import math
import sys
import time

SENTINEL = "GENSTUDIO_EVT "  # keep in sync with app/services/mesh_beauty.py

# The JS renderer's light units -> Blender's. Calibrated by rendering the same
# scene both ways (a sun of JS strength 3 lights a white floor like a Blender
# sun of ~3.1 W/m2 under the Standard view).
SUN_SCALE = 1.05
SKY_SCALE = 1.0


def emit(obj: dict) -> None:
    sys.stdout.write(SENTINEL + json.dumps(obj, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def progress(stage: str, frac: float, message: str = "") -> None:
    emit({"type": "progress", "stage": stage, "frac": round(float(frac), 4), "message": message})


def fail(error: str, code: int) -> None:
    emit({"type": "result", "ok": False, "error": error})
    sys.exit(code)


def to_blender(v):
    """glTF (x, y up, z toward the viewer) -> Blender (x, y away, z up), as the importer maps it."""
    from mathutils import Vector

    return Vector((float(v[0]), -float(v[2]), float(v[1])))


def _rgba(c, scale=1.0):
    return (float(c[0]) * scale, float(c[1]) * scale, float(c[2]) * scale, 1.0)


def _enum_items(rna, prop):
    return [i.identifier for i in rna.bl_rna.properties[prop].enum_items]


def _use_gpu(scene, wanted: str) -> str:
    """Pick the Cycles device; returns what was used ("CPU" or the GPU backend)."""
    import bpy

    scene.cycles.device = "CPU"
    if wanted == "cpu":
        return "CPU"
    try:
        prefs = bpy.context.preferences.addons["cycles"].preferences
    except (KeyError, AttributeError):
        return "CPU"
    for backend in ("OPTIX", "CUDA", "HIP", "METAL", "ONEAPI"):
        try:
            prefs.compute_device_type = backend
        except TypeError:
            continue  # not built into this Blender
        try:
            prefs.get_devices()
        except Exception:  # noqa: BLE001 - a broken driver must not stop a CPU render
            continue
        gpus = [d for d in prefs.devices if d.type == backend]
        if not gpus:
            continue
        for d in prefs.devices:
            d.use = d.type == backend
        scene.cycles.device = "GPU"
        return backend
    if wanted == "gpu":
        raise RuntimeError("No GPU that Cycles can use was found (device 'gpu'); use 'auto' or 'cpu'.")
    return "CPU"


def _world(scene, look):
    """Sky light from the look's gradient; the camera sees the backdrop gradient."""
    import bpy

    world = bpy.data.worlds.new("beauty_world")
    scene.world = world
    world.use_nodes = True
    nt = world.node_tree
    for n in list(nt.nodes):
        nt.nodes.remove(n)

    coord = nt.nodes.new("ShaderNodeTexCoord")
    split = nt.nodes.new("ShaderNodeSeparateXYZ")
    nt.links.new(coord.outputs["Generated"], split.inputs[0])

    def gradient(top, horizon, strength):
        ramp = nt.nodes.new("ShaderNodeValToRGB")
        ramp.color_ramp.elements[0].position = 0.0
        ramp.color_ramp.elements[0].color = _rgba(horizon)
        ramp.color_ramp.elements[1].position = 0.6
        ramp.color_ramp.elements[1].color = _rgba(top)
        nt.links.new(split.outputs["Z"], ramp.inputs["Fac"])
        bg = nt.nodes.new("ShaderNodeBackground")
        nt.links.new(ramp.outputs["Color"], bg.inputs["Color"])
        bg.inputs["Strength"].default_value = strength
        return bg

    env = gradient(look["envTop"], look["envHorizon"], float(look["skyStrength"]) * SKY_SCALE)
    backdrop = gradient(look["bgTop"], look["bgHorizon"], 1.0)
    path = nt.nodes.new("ShaderNodeLightPath")
    mix = nt.nodes.new("ShaderNodeMixShader")
    nt.links.new(path.outputs["Is Camera Ray"], mix.inputs["Fac"])
    nt.links.new(env.outputs["Background"], mix.inputs[1])
    nt.links.new(backdrop.outputs["Background"], mix.inputs[2])
    out = nt.nodes.new("ShaderNodeOutputWorld")
    nt.links.new(mix.outputs["Shader"], out.inputs["Surface"])


def _sun(scene, look):
    import bpy

    color = [float(c) for c in look["sunColor"]]
    peak = max(color + [1e-6])
    data = bpy.data.lights.new("beauty_sun", "SUN")
    data.color = tuple(c / peak for c in color)
    data.energy = peak * SUN_SCALE
    # The JS softness (0..1) widens the penumbra: map it to the sun's disc.
    data.angle = math.radians(0.5 + 12.0 * float(look.get("softness", 0.3)))
    obj = bpy.data.objects.new("beauty_sun", data)
    scene.collection.objects.link(obj)
    toward_sun = to_blender(look["sunDir"]).normalized()
    # A sun's rays travel along its local -Z.
    obj.rotation_euler = (-toward_sun).to_track_quat("-Z", "Y").to_euler()


def _ground(scene, look):
    import bpy

    r = max(float(look.get("sceneRadius", 1.0)), 0.05) * 60.0
    mesh = bpy.data.meshes.new("beauty_ground")
    mesh.from_pydata([(-r, -r, 0), (r, -r, 0), (r, r, 0), (-r, r, 0)], [], [(0, 1, 2, 3)])
    mat = bpy.data.materials.new("beauty_ground")
    mat.use_nodes = True
    nt = mat.node_tree
    bsdf = next(n for n in nt.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = _rgba(look["groundAlbedo"])
    bsdf.inputs["Roughness"].default_value = 0.9
    out = next(n for n in nt.nodes if n.type == "OUTPUT_MATERIAL")
    # Far away the ground fades into the backdrop's horizon, as in render.js:
    # fade = 1 - exp(-(distance / (14 x scene radius))^2), seen by the camera
    # only (bounced light and shadows keep the plain ground).
    cam = nt.nodes.new("ShaderNodeCameraData")
    far = nt.nodes.new("ShaderNodeMath")
    far.operation = "DIVIDE"
    far.inputs[1].default_value = max(float(look.get("sceneRadius", 1.0)), 0.05) * 14.0
    nt.links.new(cam.outputs["View Distance"], far.inputs[0])
    sq = nt.nodes.new("ShaderNodeMath")
    sq.operation = "POWER"
    sq.inputs[1].default_value = 2.0
    nt.links.new(far.outputs[0], sq.inputs[0])
    neg = nt.nodes.new("ShaderNodeMath")
    neg.operation = "MULTIPLY"
    neg.inputs[1].default_value = -1.0
    nt.links.new(sq.outputs[0], neg.inputs[0])
    ex = nt.nodes.new("ShaderNodeMath")
    ex.operation = "EXPONENT"
    nt.links.new(neg.outputs[0], ex.inputs[0])
    fade = nt.nodes.new("ShaderNodeMath")
    fade.operation = "SUBTRACT"
    fade.inputs[0].default_value = 1.0
    nt.links.new(ex.outputs[0], fade.inputs[1])
    path = nt.nodes.new("ShaderNodeLightPath")
    only_cam = nt.nodes.new("ShaderNodeMath")
    only_cam.operation = "MULTIPLY"
    nt.links.new(fade.outputs[0], only_cam.inputs[0])
    nt.links.new(path.outputs["Is Camera Ray"], only_cam.inputs[1])
    haze = nt.nodes.new("ShaderNodeEmission")
    haze.inputs["Color"].default_value = _rgba(look["bgHorizon"])
    haze.inputs["Strength"].default_value = 1.0
    mix = nt.nodes.new("ShaderNodeMixShader")
    nt.links.new(only_cam.outputs[0], mix.inputs["Fac"])
    nt.links.new(bsdf.outputs["BSDF"], mix.inputs[1])
    nt.links.new(haze.outputs["Emission"], mix.inputs[2])
    nt.links.new(mix.outputs["Shader"], out.inputs["Surface"])
    mesh.materials.append(mat)
    obj = bpy.data.objects.new("beauty_ground", mesh)
    scene.collection.objects.link(obj)


def _clay(objects):
    import bpy

    mat = bpy.data.materials.new("beauty_clay")
    mat.use_nodes = True
    bsdf = next(n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED")
    bsdf.inputs["Base Color"].default_value = (0.42, 0.42, 0.42, 1.0)
    bsdf.inputs["Roughness"].default_value = 0.6
    for obj in objects:
        if obj.type != "MESH":
            continue
        obj.data.materials.clear()
        obj.data.materials.append(mat)


def render(input_path: str, options: dict, out_dir: str) -> dict:
    import bpy

    started = time.time()
    look = options["look"]
    cameras = options["cameras"]
    size = int(options.get("size", 512))
    samples = int(options.get("samples", 64))

    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene

    progress("import", 0.05, "Importing the model…")
    # TEMPERANCE: the default bone heuristic adds an Icosphere widget mesh.
    bpy.ops.import_scene.gltf(filepath=input_path, bone_heuristic="TEMPERANCE")
    model = [o for o in scene.objects if o.type == "MESH"]
    if not model:
        raise RuntimeError("The model has no mesh to render.")
    if options.get("clay"):
        _clay(model)

    _world(scene, look)
    _sun(scene, look)
    if look.get("ground", True):
        _ground(scene, look)

    # The engine enum under-reports until Cycles registers: assign, don't check.
    try:
        scene.render.engine = "CYCLES"
    except TypeError as exc:
        raise RuntimeError(f"This Blender has no Cycles: {exc}") from exc
    device = _use_gpu(scene, str(options.get("device", "auto")).lower())
    scene.cycles.samples = samples
    scene.cycles.use_adaptive_sampling = True
    scene.cycles.use_denoising = True
    scene.cycles.max_bounces = 8
    scene.cycles.transmission_bounces = 8
    scene.cycles.blur_glossy = 1.0  # fewer fireflies from small bright highlights
    scene.cycles.sample_clamp_indirect = 10.0
    scene.render.resolution_x = size
    scene.render.resolution_y = size
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = False
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    views = _enum_items(scene.view_settings, "view_transform")
    scene.view_settings.view_transform = "AgX" if "AgX" in views else ("Filmic" if "Filmic" in views else "Standard")
    scene.view_settings.exposure = float(look.get("exposure", 0.0))

    cam_data = bpy.data.cameras.new("beauty_cam")
    cam_data.sensor_fit = "VERTICAL"
    cam_data.clip_start = max(0.001, float(look.get("sceneRadius", 1.0)) * 0.002)
    cam_data.clip_end = max(100.0, float(look.get("sceneRadius", 1.0)) * 400.0)
    cam = bpy.data.objects.new("beauty_cam", cam_data)
    scene.collection.objects.link(cam)
    scene.camera = cam

    files = []
    for i, shot in enumerate(cameras):
        progress("render", 0.1 + 0.85 * i / len(cameras), f"Rendering shot {i + 1} of {len(cameras)}…")
        cam_data.angle_y = math.radians(float(shot.get("fov", 35)))
        position = to_blender(shot["position"])
        direction = to_blender(shot["target"]) - position
        cam.location = position
        cam.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
        path = f"{out_dir}/shot_{i}.png"
        scene.render.filepath = path
        bpy.ops.render.render(write_still=True)
        files.append(path)
    return {"files": files, "device": device, "seconds": round(time.time() - started, 2)}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True)
    parser.add_argument("--options", required=True)
    parser.add_argument("--output-dir", required=True)
    args = parser.parse_args()

    try:
        import bpy  # noqa: F401
    except ImportError as exc:
        fail(f"bpy is not installed in this environment: {exc}", 4)

    try:
        with open(args.options, encoding="utf-8") as f:
            options = json.load(f)
        result = render(args.input, options, args.output_dir)
    except Exception as exc:  # noqa: BLE001 - everything must surface to the parent
        import traceback

        traceback.print_exc()
        fail(f"{type(exc).__name__}: {exc}", 2)
    else:
        emit({"type": "result", "ok": True, **result})


if __name__ == "__main__":
    main()
