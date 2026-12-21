"""Smoke test for a freshly built autouv_native library: flatten a curved patch.

    python smoke_test.py [path/to/library]

Standard library only (ctypes), so it runs on a CI runner or a fresh checkout
before any venv exists. With no argument it looks in python-server/bin/<platform>/,
the folder app/services/autouv/_native.py reads. Exit code 0 = the library
loads, reports the ABI _native.py expects, and flattens a curved grid into a
flip-free, low-distortion layout with every kernel family (flatten, chart
pipeline, segmentation, packing).
"""
from __future__ import annotations

import ctypes
import math
import os
import platform
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SERVER = os.path.abspath(os.path.join(HERE, "..", ".."))


def platform_tag() -> str:
    system = {"win32": "win", "darwin": "mac"}.get(sys.platform, "linux")
    machine = platform.machine().lower()
    arch = "arm64" if machine in ("arm64", "aarch64") else "x64" if machine in ("amd64", "x86_64", "x64") else machine
    return f"{system}-{arch}"


def library_name() -> str:
    return {"win32": "autouv_native.dll", "darwin": "libautouv_native.dylib"}.get(sys.platform, "libautouv_native.so")


def expected_abi() -> int:
    with open(os.path.join(SERVER, "app", "services", "autouv", "_native.py"), encoding="utf-8") as f:
        return int(re.search(r"^ABI_VERSION = (\d+)", f.read(), re.M).group(1))


def grid(n=24):
    """A curved n x n patch (a quarter cylinder), as flat lists."""
    verts, faces = [], []
    for i in range(n + 1):
        for j in range(n + 1):
            a = 0.5 * math.pi * i / n
            verts += [math.cos(a), math.sin(a), j / n]
    for i in range(n):
        for j in range(n):
            v = i * (n + 1) + j
            faces += [v, v + n + 1, v + 1, v + 1, v + n + 1, v + n + 2]
    return verts, faces


def fail(msg):
    print(f"FAIL: {msg}")
    sys.exit(1)


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(SERVER, "bin", platform_tag(), library_name())
    if not os.path.isfile(path):
        fail(f"library not found: {path}")
    lib = ctypes.CDLL(path)
    lib.autouv_abi_version.restype = ctypes.c_int
    abi, want = lib.autouv_abi_version(), expected_abi()
    if abi != want:
        fail(f"ABI {abi}, _native.py expects {want}")

    verts, faces = grid()
    nv, nf = len(verts) // 3, len(faces) // 3
    V = (ctypes.c_double * len(verts))(*verts)
    F = (ctypes.c_int64 * len(faces))(*faces)
    i64, vp = ctypes.c_int64, ctypes.c_void_p

    # whole best-of flattening
    uv = (ctypes.c_double * (2 * nv))()
    stats = (ctypes.c_double * 4)()
    method = ctypes.c_int(0)
    lib.autouv_flatten.restype = ctypes.c_int
    lib.autouv_flatten.argtypes = [vp, i64, vp, i64, ctypes.c_int, ctypes.c_int, vp, vp, ctypes.POINTER(ctypes.c_int)]
    if lib.autouv_flatten(V, nv, F, nf, 0, 4, uv, stats, ctypes.byref(method)) != 0:
        fail("autouv_flatten returned an error")
    angle_d, area_d, flips, overlap = stats[0], stats[1], stats[2], stats[3]
    if flips != 0 or overlap > 0.0 or not (1.0 <= angle_d < 1.05) or area_d > 0.05:
        fail(f"poor layout: angle {angle_d:.4f} area {area_d:.4f} flips {flips} overlap {overlap}")

    # the chart pipeline on every face of the patch
    ids = (ctypes.c_int64 * nf)(*range(nf))
    cap = 3 * nf
    out_uv = (ctypes.c_double * (2 * cap))()
    out_uniq = (ctypes.c_int64 * cap)()
    out_lf = (ctypes.c_int64 * (3 * nf))()
    out_nv = (ctypes.c_int64 * 1)()
    info = (ctypes.c_double * 7)()
    kind = ctypes.create_string_buffer(64)
    lib.autouv_parameterize_chart.restype = ctypes.c_int
    lib.autouv_parameterize_chart.argtypes = [vp, i64, vp, i64, vp, i64, ctypes.c_int, ctypes.c_int, vp,
                                              ctypes.c_int, ctypes.c_int, vp, i64, vp, vp, vp, vp, vp,
                                              ctypes.POINTER(ctypes.c_int), ctypes.c_char_p]
    rc = lib.autouv_parameterize_chart(V, nv, F, nf, ids, nf, 0, 4, None, 1, 0, None, 0,
                                       out_uv, out_uniq, out_lf, out_nv, info, ctypes.byref(method), kind)
    if rc != 0 or out_nv[0] != nv or info[2] != 0 or kind.value != b"disk":
        fail(f"autouv_parameterize_chart: rc {rc}, {out_nv[0]} verts, flips {info[2]}, cut {kind.value!r}")

    # segmentation of the same patch (normals, areas, adjacency) -> one chart
    normals, areas, adj, ang = [], [], [], []
    for t in range(nf):
        a, b, c = faces[3 * t:3 * t + 3]
        p = [verts[3 * a + k] for k in range(3)]
        e1 = [verts[3 * b + k] - p[k] for k in range(3)]
        e2 = [verts[3 * c + k] - p[k] for k in range(3)]
        cr = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]]
        ln = math.sqrt(sum(x * x for x in cr))
        normals += [x / ln for x in cr]
        areas.append(0.5 * ln)
    edges = {}
    for t in range(nf):
        for k in range(3):
            a, b = faces[3 * t + k], faces[3 * t + (k + 1) % 3]
            edges.setdefault((min(a, b), max(a, b)), []).append(t)
    for ts in edges.values():
        if len(ts) == 2:
            adj += ts
            d = sum(normals[3 * ts[0] + k] * normals[3 * ts[1] + k] for k in range(3))
            ang.append(math.acos(max(-1.0, min(1.0, d))))
    N = (ctypes.c_double * len(normals))(*normals)
    A = (ctypes.c_double * nf)(*areas)
    ADJ = (ctypes.c_int64 * len(adj))(*adj)
    ANG = (ctypes.c_double * len(ang))(*ang)
    labels = (ctypes.c_int64 * nf)()
    lib.autouv_segment.restype = ctypes.c_int64
    lib.autouv_segment.argtypes = [vp, vp, i64, vp, vp, i64, vp, ctypes.c_double, ctypes.c_double, i64,
                                   ctypes.c_double, ctypes.c_double, vp]
    charts = lib.autouv_segment(N, A, nf, ADJ, ANG, len(ang), None, 120.0, 0.35, 20, 0.004, 88.0, labels)
    if charts != 1:
        fail(f"autouv_segment: {charts} charts for a 90-degree patch under a 120-degree cone")

    # box packing: two boxes side by side
    wh = (ctypes.c_double * 4)(0.5, 1.0, 0.5, 1.0)
    order = (ctypes.c_int * 2)(0, 1)
    out = (ctypes.c_double * 6)()
    used = (ctypes.c_double * 2)()
    lib.autouv_skyline.argtypes = [vp, vp, ctypes.c_int, ctypes.c_double, ctypes.c_int, vp, vp]
    lib.autouv_skyline(wh, order, 2, 1.0, 1, out, used)
    if abs(used[0] - 1.0) > 1e-9 or abs(used[1] - 1.0) > 1e-9:
        fail(f"autouv_skyline: used {used[0]} x {used[1]}, expected 1 x 1")

    # adaptive remesh of the patch onto itself with a uniform target edge
    vp = ctypes.c_void_p
    lib.autouv_remesh_run.restype = vp
    lib.autouv_remesh_run.argtypes = [vp, i64, vp, i64, vp, i64, vp, i64, vp, ctypes.c_int, i64, ctypes.c_double, vp]
    lib.autouv_remesh_sizes.argtypes = [vp, ctypes.POINTER(i64), ctypes.POINTER(i64), ctypes.POINTER(i64)]
    lib.autouv_remesh_free.argtypes = [vp]
    Lr = (ctypes.c_double * nv)(*([0.08] * nv))
    h = lib.autouv_remesh_run(V, nv, F, nf, V, nv, F, nf, Lr, 6, 0, 0.5, None)
    if not h:
        fail("autouv_remesh_run returned nothing")
    rv, rf, rd = i64(0), i64(0), i64(0)
    lib.autouv_remesh_sizes(h, ctypes.byref(rv), ctypes.byref(rf), ctypes.byref(rd))
    lib.autouv_remesh_free(h)
    # the patch is ~1.57 x 1 with edges of ~0.08: a few hundred triangles
    if not (150 <= rf.value <= 1500):
        fail(f"autouv_remesh_run: {rf.value} faces for a uniform 0.08 target on the patch")

    # distance from two points to the patch: one on it, one 0.25 outside it
    # (radially: the patch is a quarter of a unit cylinder around z)
    lib.autouv_closest_dist.restype = ctypes.c_int
    lib.autouv_closest_dist.argtypes = [vp, i64, vp, i64, vp, i64, vp]
    q = (ctypes.c_double * 6)(V[0], V[1], V[2], 1.25 * V[0], 1.25 * V[1], V[2])
    dist = (ctypes.c_double * 2)()
    if lib.autouv_closest_dist(q, 2, V, nv, F, nf, dist) != 0 or dist[0] > 1e-9 or not (0.0 < dist[1] <= 0.25 + 1e-9):
        fail(f"autouv_closest_dist: {dist[0]}, {dist[1]}")

    # meshoptimizer simplification of the patch (Auto Retopo "Hard surface")
    lib.autouv_simplify.restype = ctypes.c_int
    lib.autouv_simplify.argtypes = [vp, i64, vp, i64, i64, ctypes.c_float, ctypes.c_uint, vp, vp,
                                    ctypes.POINTER(i64), ctypes.POINTER(ctypes.c_float)]
    Vf = (ctypes.c_float * (3 * nv))(*[float(x) for x in V])
    Fu = (ctypes.c_uint * (3 * nf))(*[int(x) for x in F])
    outF = (ctypes.c_uint * (3 * nf))()
    sf, se = i64(0), ctypes.c_float(0.0)
    if lib.autouv_simplify(Vf, nv, Fu, nf, 100, ctypes.c_float(1.0), 0, None, outF, ctypes.byref(sf), ctypes.byref(se)) != 0:
        fail("autouv_simplify returned an error")
    if not (20 <= sf.value <= 110):
        fail(f"autouv_simplify: {sf.value} faces for a 100-face target on the patch")

    print(f"OK: {path} (ABI {abi}); grid layout angle {angle_d:.4f}, area {area_d:.4f}; remesh {rf.value} faces; "
          f"distance {dist[1]:.4f}; simplify {sf.value} faces")


if __name__ == "__main__":
    main()
