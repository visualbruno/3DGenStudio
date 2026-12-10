"""Stage 2b (quads) - field-aligned quad remeshing with AutoRemesher.

AutoRemesher (https://github.com/huxingyi/autoremesher, MIT) solves a cross
field on the surface, parameterizes it and extracts a quad mesh along the
integer grid, so edge loops follow the shape. It runs as a separate executable,
`autoremesher_cli`, built from python-server/native/autoremesher: a crash or a
runaway island cannot take the service down, and a stuck run can be killed.

Measured 2026-12-10 against the previous quad option (pymeshlab triangle
pairing) on 8 organic models and props at 5k quads, fed the same watertight shell:
irregular vertices 46-58% -> 0.7-5%, quad corners 29 deg -> 6-12 deg off square,
and after `project_to_surface` the same or a smaller distance to the original.
It is not universal, which is why the pipeline keeps a triangle result next to
it and only swaps when `assess()` passes:

- thin structures (walls, branches, leaves) tear: the house came back with 3k
  open edges and 39 pieces, a tree with Hausdorff 16%;
- it undershoots the face budget by 25-57%, so `remesh_to_budget` re-runs it;
- even on a closed shell it leaves a few open edges and 1-2 triangle scraps,
  which `drop_debris` and `seal_holes` clean up;
- raw AI meshes (triangle soups) are hopeless input; feed it the shell.

Polygons travel as (sides, idx): sides[i] is the corner count of polygon i and
idx holds every polygon's vertex indices back to back.
"""
from __future__ import annotations

import math
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import threading

import numpy as np

BINARY_NAME = "autoremesher_cli" + (".exe" if sys.platform == "win32" else "")
# python-server/app/services/autoretopo/quadremesh.py -> python-server/
_SERVER_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
BUILD_HINT = ("run python-server/native/autoremesher/build.bat (Windows) or build.sh "
              "(Linux/macOS); it needs CMake and a C++ compiler")


class QuadRemeshUnavailable(RuntimeError):
    """The binary is missing or cannot run on this machine."""


class QuadRemeshFailed(RuntimeError):
    """The binary ran but produced nothing usable for this mesh."""


# --------------------------------------------------------------------------- binary

def platform_tag() -> str:
    """Folder under python-server/bin for this machine: win-x64, mac-arm64, linux-x64..."""
    system = {"win32": "win", "darwin": "mac"}.get(sys.platform, "linux")
    machine = platform.machine().lower()
    if machine in ("arm64", "aarch64"):
        arch = "arm64"
    elif machine in ("amd64", "x86_64", "x64"):
        arch = "x64"
    else:
        arch = machine or "unknown"
    return f"{system}-{arch}"


def find_binary() -> str | None:
    """AUTOREMESHER_BIN, then python-server/bin/<platform>/, then PATH.

    Not cached: building the binary while the service runs makes it available
    to the next request without a restart."""
    env = os.environ.get("AUTOREMESHER_BIN")
    if env and os.path.isfile(env):
        return env
    bundled = os.path.join(_SERVER_ROOT, "bin", platform_tag(), BINARY_NAME)
    if os.path.isfile(bundled):
        return bundled
    return shutil.which(BINARY_NAME)


def available() -> bool:
    return find_binary() is not None


def _quarantined(path: str) -> bool:
    try:
        return subprocess.run(["xattr", "-p", "com.apple.quarantine", path],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                              timeout=10).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def _make_runnable(path: str) -> str:
    """Best-effort fixes for a binary that arrived inside an installer or a zip.
    Returns the path to run: the binary itself, or a fixed copy of it when it
    sits somewhere read-only (an AppImage mount, an app in /Applications the
    user cannot write to)."""
    if sys.platform == "win32":
        return path
    try:
        mode = os.stat(path).st_mode
        if not mode & 0o111:
            os.chmod(path, mode | 0o755)
    except OSError:
        pass
    needs_copy = not os.access(path, os.X_OK)
    if sys.platform == "darwin":
        # A binary copied out of a downloaded .dmg/.zip carries the quarantine
        # flag, and Gatekeeper refuses to exec a quarantined command-line tool
        # without a notarized signature. The app bundle itself was approved by
        # the user on first launch; this nested tool was not.
        try:
            subprocess.run(["xattr", "-d", "com.apple.quarantine", path],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
        except (OSError, subprocess.SubprocessError):
            pass
        needs_copy = needs_copy or _quarantined(path)
    if not needs_copy:
        return path
    # A copy written by this process carries neither problem: shutil.copyfile
    # copies no extended attributes, and the copy's mode is ours to set.
    st = os.stat(path)
    cache = os.path.join(tempfile.gettempdir(), "3dgenstudio-autoremesher",
                         f"{st.st_size}-{int(st.st_mtime)}")
    target = os.path.join(cache, BINARY_NAME)
    if not os.access(target, os.X_OK):
        os.makedirs(cache, exist_ok=True)
        partial = target + f".{os.getpid()}.part"
        shutil.copyfile(path, partial)
        os.chmod(partial, 0o755)
        os.replace(partial, target)
    return target


def _write_input(path, V, F):
    V = np.ascontiguousarray(V, dtype="<f8")
    F = np.ascontiguousarray(F, dtype="<u4")
    with open(path, "wb") as f:
        f.write(b"ARM1")
        f.write(np.array([len(V), len(F)], dtype="<u4").tobytes())
        f.write(V.tobytes())
        f.write(F.tobytes())


def _read_output(path):
    with open(path, "rb") as f:
        data = f.read()
    if data[:4] != b"ARQ1":
        raise QuadRemeshFailed("unexpected output format")
    nv, npoly, nidx = np.frombuffer(data, dtype="<u4", count=3, offset=4)
    off = 16
    V = np.frombuffer(data, dtype="<f8", count=int(nv) * 3, offset=off).reshape(-1, 3).copy()
    off += int(nv) * 24
    sides = np.frombuffer(data, dtype="<u4", count=int(npoly), offset=off).astype(np.int64)
    off += int(npoly) * 4
    idx = np.frombuffer(data, dtype="<u4", count=int(nidx), offset=off).astype(np.int64)
    if int(sides.sum()) != len(idx) or (len(idx) and idx.max() >= len(V)):
        raise QuadRemeshFailed("corrupt output mesh")
    return V, sides, idx


def run_cli(V, F, target_quads, *, adaptivity=1.0, anisotropy=1.0, sharp_edge_deg=90.0,
            progress=None, timeout=1800):
    """One AutoRemesher run. Returns (V, sides, idx). `progress(frac, status)`."""
    exe = find_binary()
    if exe is None:
        raise QuadRemeshUnavailable(f"autoremesher_cli not found for {platform_tag()} - {BUILD_HINT}")
    try:
        exe = _make_runnable(exe)
    except OSError as e:
        raise QuadRemeshUnavailable(f"cannot prepare {exe} to run: {e}") from e
    with tempfile.TemporaryDirectory(prefix="autoremesher-") as work:
        src, dst = os.path.join(work, "in.arm"), os.path.join(work, "out.arq")
        _write_input(src, V, F)
        cmd = [exe, "--input", src, "--output", dst, "--target-quads", str(int(target_quads)),
               "--adaptivity", f"{adaptivity:g}", "--anisotropy", f"{anisotropy:g}",
               "--sharp-edge", f"{sharp_edge_deg:g}"]
        try:
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                    stdin=subprocess.DEVNULL, text=True, bufsize=1,
                                    errors="replace")
        except OSError as e:   # wrong architecture, missing exec bit, Gatekeeper...
            raise QuadRemeshUnavailable(f"cannot start {exe}: {e}") from e

        timed_out = threading.Event()

        def _kill():
            timed_out.set()
            proc.kill()

        watchdog = threading.Timer(timeout, _kill)
        watchdog.daemon = True
        watchdog.start()
        errors = []
        try:
            for line in proc.stdout:
                if line.startswith("PROGRESS "):
                    parts = line.rstrip("\n").split(" ", 2)
                    if progress is not None:
                        try:
                            progress(int(parts[1]) / 1000.0, parts[2] if len(parts) > 2 else "")
                        except (ValueError, IndexError):
                            pass
                elif line.startswith("ERROR "):
                    errors.append(line[6:].strip())
            code = proc.wait()
        finally:
            watchdog.cancel()
            if proc.poll() is None:   # an exception above (e.g. in `progress`)
                proc.kill()
                proc.wait()
        if timed_out.is_set():
            raise QuadRemeshFailed(f"quad remesh took longer than {timeout} s and was stopped")
        if code != 0 or not os.path.exists(dst):
            detail = "; ".join(errors) or f"exit code {code}"
            raise QuadRemeshFailed(f"quad remesh failed: {detail}")
        return _read_output(dst)


# --------------------------------------------------------------------- polygon helpers

def _offsets(sides):
    return np.concatenate([[0], np.cumsum(sides)[:-1]]).astype(np.int64)


def halfedges(sides, idx):
    """Directed edges (a -> b) of every polygon, and the polygon each belongs to."""
    if len(sides) == 0:
        return np.zeros((0, 2), np.int64), np.zeros(0, np.int64)
    poly = np.repeat(np.arange(len(sides)), sides)
    off = _offsets(sides)[poly]
    local = np.arange(len(idx)) - off
    nxt = off + (local + 1) % sides[poly]
    return np.stack([idx, idx[nxt]], axis=1), poly


def polygons(sides, idx):
    off = _offsets(sides)
    return [idx[o:o + s].tolist() for o, s in zip(off, sides)]


def from_polygons(polys):
    sides = np.fromiter((len(p) for p in polys), dtype=np.int64, count=len(polys))
    idx = np.fromiter((v for p in polys for v in p), dtype=np.int64, count=int(sides.sum()))
    return sides, idx


def compact(V, sides, idx):
    """Drop unreferenced vertices."""
    used = np.unique(idx)
    remap = np.full(len(V), -1, np.int64)
    remap[used] = np.arange(len(used))
    return V[used], sides, remap[idx]


def _components(n_verts, sides, idx):
    """Component label per polygon (vertex-connected)."""
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components
    he, poly = halfedges(sides, idx)
    g = coo_matrix((np.ones(len(he)), (he[:, 0], he[:, 1])), shape=(n_verts, n_verts))
    _, vlab = connected_components(g, directed=False)
    return vlab[idx[_offsets(sides)]]


def drop_debris(V, sides, idx, min_faces=8):
    """Remove pieces smaller than `min_faces` polygons (AutoRemesher leaves 1-2
    triangle scraps behind when it resolves non-manifold spots). Returns
    (V, sides, idx, polygons_dropped)."""
    if len(sides) == 0:
        return V, sides, idx, 0
    lab = _components(len(V), sides, idx)
    counts = np.bincount(lab)
    keep = counts[lab] >= min_faces
    if keep.all():
        return V, sides, idx, 0
    poly_keep = np.repeat(keep, sides)
    V2, s2, i2 = compact(V, sides[keep], idx[poly_keep])
    return V2, s2, i2, int((~keep).sum())


def drop_duplicates(V, sides, idx):
    """AutoRemesher sometimes emits the same polygon twice (seen where its hole
    fixer patches a loop that was already closed), which makes each of its edges
    three-way. Identical copies collapse to one; copies wound against each other
    are a zero-volume fin and both go, leaving a hole for seal_holes.
    Returns (sides, idx, polygons_dropped)."""
    off = _offsets(sides)
    groups = {}
    for p, (o, s) in enumerate(zip(off, sides)):
        cyc = idx[o:o + s].tolist()
        groups.setdefault(tuple(sorted(cyc)), []).append((p, cyc))
    drop = []
    for members in groups.values():
        if len(members) < 2:
            continue

        def canonical(cyc):
            k = cyc.index(min(cyc))
            return tuple(cyc[k:] + cyc[:k])

        windings = {canonical(c) for _, c in members}
        if len(windings) == 1:
            drop.extend(p for p, _ in members[1:])
        else:
            drop.extend(p for p, _ in members)
    if not drop:
        return sides, idx, 0
    keep = np.ones(len(sides), bool)
    keep[drop] = False
    return sides[keep], idx[np.repeat(keep, sides)], len(drop)


def topology(V, sides, idx):
    """Counts the guard and the stats need, on the polygon mesh itself."""
    he, _ = halfedges(sides, idx)
    und = np.sort(he, axis=1)
    uniq, inv, counts = np.unique(und, axis=0, return_inverse=True, return_counts=True)
    inv = inv.reshape(-1)
    boundary = counts == 1
    # the same directed edge twice = two neighbours wound the same way
    _, dcounts = np.unique(he, axis=0, return_counts=True)
    valence = np.bincount(uniq.reshape(-1), minlength=len(V))
    on_boundary = np.zeros(len(V), bool)
    on_boundary[uniq[boundary].reshape(-1)] = True
    interior = (valence > 0) & ~on_boundary
    n_quads = int((sides == 4).sum())
    return {
        "polygons": int(len(sides)),
        "quads": n_quads,
        "pct_quads": round(100.0 * n_quads / max(len(sides), 1), 2),
        "irregular_vertex_pct": round(100.0 * float(np.mean(valence[interior] != 4)) if interior.any() else 0.0, 2),
        "boundary_edges": int(boundary.sum()),
        "nonmanifold_edges": int((counts > 2).sum()),
        "inconsistent_winding_edges": int((dcounts > 1).sum()),
        "components": int(len(np.unique(_components(len(V), sides, idx)))) if len(sides) else 0,
    }


def seal_holes(V, sides, idx, max_hole_edges=64):
    """Close the small boundary loops AutoRemesher leaves on a closed input.

    Loops of 3 or 4 edges become one triangle or quad. Longer loops get a centre
    vertex and a fan of quads (plus one triangle when the loop is odd), so the
    patch stays quad-dominant; projection then pulls the centre onto the surface.
    A loop that touches a vertex with two boundary exits is ambiguous and is left
    open, as is anything longer than `max_hole_edges` - the guard sees both.
    Returns (V, sides, idx, holes_closed)."""
    he, _ = halfedges(sides, idx)
    und = np.sort(he, axis=1)
    _, inv, counts = np.unique(und, axis=0, return_inverse=True, return_counts=True)
    bhe = he[counts[inv.reshape(-1)] == 1]
    if len(bhe) == 0:
        return V, sides, idx, 0
    starts, n_out = np.unique(bhe[:, 0], return_counts=True)
    pinched = set(starts[n_out > 1].tolist())
    nxt = {int(a): int(b) for a, b in bhe if int(a) not in pinched}

    new_polys, new_verts = [], []
    seen = set()
    holes = 0
    for start in list(nxt):
        if start in seen:
            continue
        loop, v = [], start
        while v in nxt and v not in seen and len(loop) <= max_hole_edges:
            seen.add(v)
            loop.append(v)
            v = nxt[v]
        if v != start or len(loop) < 3 or len(loop) > max_hole_edges:
            continue
        r = loop[::-1]   # the patch runs against the hole's boundary direction
        n = len(r)
        holes += 1
        if n in (3, 4):
            new_polys.append(r)
            continue
        c = len(V) + len(new_verts)
        new_verts.append(V[r].mean(axis=0))
        last = n - 1 if n % 2 else n
        for k in range(0, last, 2):
            new_polys.append([r[k], r[k + 1], r[(k + 2) % n], c])
        if n % 2:
            new_polys.append([r[n - 1], r[0], c])
    if not new_polys:
        return V, sides, idx, 0
    s_add, i_add = from_polygons(new_polys)
    if new_verts:
        V = np.vstack([V, np.asarray(new_verts)])
    return V, np.concatenate([sides, s_add]), np.concatenate([idx, i_add]), holes


def fan_triangles(sides, idx):
    """Plain fan triangulation, connectivity only (normals, projection, volume).
    Unlike `triangulate` it may reuse an edge, which is harmless there."""
    off = _offsets(sides)
    out = []
    for o, s in zip(off.tolist(), sides.tolist()):
        out.extend((idx[o], idx[o + k], idx[o + k + 1]) for k in range(1, s - 1))
    return np.asarray(out, np.int64).reshape(-1, 3)


def triangulate(V, sides, idx):
    """Triangles for the GLB, with every quad's two triangles ADJACENT and the
    quads FIRST: triangles 2k and 2k+1 form quad k for k < quad_pairs. Each quad
    is split along its shorter diagonal; other polygons are fanned.

    A diagonal must not already be an edge of the mesh, nor another polygon's
    diagonal: two quads that share opposite corners (or a quad whose corners are
    also joined by a real edge) would otherwise put that edge in four triangles,
    and the triangle mesh stops being manifold although the quad mesh is. Such
    polygons take their other diagonal (or another fan apex) instead. When none
    is free - a small fold where AutoRemesher wrapped quads around a pocket - the
    polygon is fanned around a new centre vertex, which only adds fresh edges.
    Those quads are left out of quad_pairs.
    Returns (V, F, quad_pairs); V gains one vertex per centre fan."""
    n = max(len(V), 1)

    def key(a, b):
        return np.minimum(a, b) * n + np.maximum(a, b)

    off = _offsets(sides)
    he, _ = halfedges(sides, idx)
    used = set(key(he[:, 0], he[:, 1]).tolist())   # real edges, then diagonals as chosen

    q = np.flatnonzero(sides == 4)
    qi = idx[off[q][:, None] + np.arange(4)]
    d02 = np.linalg.norm(V[qi[:, 0]] - V[qi[:, 2]], axis=1)
    d13 = np.linalg.norm(V[qi[:, 1]] - V[qi[:, 3]], axis=1)
    use13 = d13 < d02
    k02, k13 = key(qi[:, 0], qi[:, 2]), key(qi[:, 1], qi[:, 3])
    preferred = np.where(use13, k13, k02)
    pk, pcount = np.unique(preferred, return_counts=True)
    clash = np.isin(preferred, pk[pcount > 1]) | np.fromiter(
        (k in used for k in preferred.tolist()), bool, count=len(preferred))
    used.update(preferred[~clash].tolist())
    centre = np.zeros(len(q), bool)
    for j in np.flatnonzero(clash):
        first, second = (int(k13[j]), int(k02[j])) if use13[j] else (int(k02[j]), int(k13[j]))
        if first not in used:
            used.add(first)
        elif second not in used:
            use13[j] = not use13[j]
            used.add(second)
        else:
            centre[j] = True
    paired = ~centre
    t1 = np.where(use13[:, None], qi[:, [0, 1, 3]], qi[:, [0, 1, 2]])[paired]
    t2 = np.where(use13[:, None], qi[:, [1, 2, 3]], qi[:, [0, 2, 3]])[paired]
    quad_tris = np.stack([t1, t2], axis=1).reshape(-1, 3)

    rest, centres = [], []

    def centre_fan(cyc):
        c = len(V) + len(centres)
        centres.append(V[cyc].mean(axis=0))
        rest.extend((cyc[k], cyc[(k + 1) % len(cyc)], c) for k in range(len(cyc)))

    for row in qi[centre]:
        centre_fan(row.tolist())
    for p in np.flatnonzero(sides != 4):
        cyc = idx[off[p]:off[p] + sides[p]].tolist()
        s = len(cyc)
        if s == 3:
            rest.append(tuple(cyc))
            continue
        for r in range(s):   # first apex whose fan diagonals are all free
            diag = [int(min(cyc[r], cyc[(r + k) % s]) * n + max(cyc[r], cyc[(r + k) % s]))
                    for k in range(2, s - 1)]
            if not any(d in used for d in diag):
                cyc = cyc[r:] + cyc[:r]
                used.update(diag)
                rest.extend((cyc[0], cyc[k], cyc[k + 1]) for k in range(1, s - 1))
                break
        else:
            centre_fan(cyc)
    F = np.vstack([quad_tris, np.asarray(rest, np.int64).reshape(-1, 3)]) if rest else quad_tris
    if centres:
        V = np.vstack([V, np.asarray(centres)])
    return V, np.ascontiguousarray(F, dtype=np.int64), int(paired.sum())


def orient_outward(V, sides, idx):
    """Flip every polygon when a closed result is wound inside-out."""
    F = fan_triangles(sides, idx)
    a, b, c = V[F[:, 0]], V[F[:, 1]], V[F[:, 2]]
    volume = float(np.einsum("ij,ij->i", a, np.cross(b, c)).sum()) / 6.0
    if volume >= 0:
        return sides, idx
    off = _offsets(sides)
    flipped = np.concatenate([idx[o:o + s][::-1] for o, s in zip(off, sides)]) if len(sides) else idx
    return sides, flipped


# ------------------------------------------------------------------ budget calibration

def remesh_to_budget(V, F, target_quads, *, passes=2, tolerance=(0.9, 1.05),
                     progress=None, log=None, **kwargs):
    """Run AutoRemesher, re-running with a corrected target while the quad count
    lands outside `tolerance` x target. Its density is set from the target but it
    consistently comes out 25-57% under (measured on 10 meshes), and the shortfall
    varies by shape, so one fixed correction factor is not enough. The count is
    close to linear in the requested target, so each pass rescales by the miss.
    Keeps the pass closest to the target. Returns (V, sides, idx, info)."""
    request = max(10, int(target_quads))
    best, history = None, []
    total = passes + 1
    for p in range(total):
        def sub(frac, status, _p=p):
            if progress is not None:
                label = f"Quads: {status}" if status else "Quad remeshing"
                if _p:
                    label = f"{label} (budget pass {_p + 1})"
                progress((_p + frac) / total, label)

        Vq, sides, idx = run_cli(V, F, request, progress=sub, **kwargs)
        got = int(len(sides))
        ratio = got / max(target_quads, 1)
        history.append({"requested": request, "polygons": got})
        if log:
            log(f"[quad] pass {p + 1}: requested {request} -> {got} polygons ({ratio:.2f}x target)")
        if best is None or abs(math.log(max(ratio, 1e-6))) < abs(math.log(max(best[3], 1e-6))):
            best = (Vq, sides, idx, ratio)
        if tolerance[0] <= ratio <= tolerance[1] or got == 0:
            break
        request = max(10, int(round(request * target_quads / max(got, 1))))
    Vq, sides, idx, ratio = best
    return Vq, sides, idx, {"passes": len(history), "history": history, "budget_ratio": round(ratio, 3)}
