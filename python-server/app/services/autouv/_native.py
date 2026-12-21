"""Optional C++ kernels for Auto UV (python-server/native/autouv).

The library is loaded with ctypes the first time a kernel is asked for. When
it is missing (not built on this machine), stale (another ABI version) or
switched off with ``AUTOUV_NATIVE=0``, every wrapper returns None and the
callers run their Python implementation -- the reference the C++ mirrors. So
Auto UV always works; the library only makes it faster.

ctypes releases the GIL for the duration of each call, so these kernels can
also run on several threads at once.

Lookup order: ``AUTOUV_NATIVE_LIB`` (a full path), then
``python-server/bin/<platform>/``. The result is cached for the life of the
process: a library built while the service runs is picked up on restart.
"""
from __future__ import annotations

import ctypes
import os
import platform
import sys

import numpy as np

ABI_VERSION = 11          # must match kAbiVersion in native/autouv/src/kernels.hpp

_SERVER_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
_LIB_NAME = {"win32": "autouv_native.dll", "darwin": "libautouv_native.dylib"}.get(
    sys.platform, "libautouv_native.so")

_lib = None
_tried = False
_status = "not loaded yet"

_c_double_p = ctypes.POINTER(ctypes.c_double)
_c_i64 = ctypes.c_int64
_vp = ctypes.c_void_p

METHOD_CODES = {"auto": 0, "lscm": 1, "arap": 2, "planar": 3}
METHOD_NAMES = {1: "lscm", 2: "arap", 3: "planar"}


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


def library_path() -> str | None:
    env = os.environ.get("AUTOUV_NATIVE_LIB")
    if env:
        return env if os.path.isfile(env) else None
    path = os.path.join(_SERVER_ROOT, "bin", platform_tag(), _LIB_NAME)
    return path if os.path.isfile(path) else None


def _declare(lib):
    lib.autouv_abi_version.restype = ctypes.c_int
    lib.autouv_abi_version.argtypes = []
    lib.autouv_flatten.restype = ctypes.c_int
    lib.autouv_flatten.argtypes = [_vp, _c_i64, _vp, _c_i64, ctypes.c_int, ctypes.c_int,
                                   _vp, _vp, ctypes.POINTER(ctypes.c_int)]
    for name in ("autouv_lscm", "autouv_planar"):
        fn = getattr(lib, name)
        fn.restype = ctypes.c_int
        fn.argtypes = [_vp, _c_i64, _vp, _c_i64, _vp]
    lib.autouv_arap.restype = ctypes.c_int
    lib.autouv_arap.argtypes = [_vp, _c_i64, _vp, _c_i64, _vp, ctypes.c_int, _vp]
    lib.autouv_distortion.restype = ctypes.c_int
    lib.autouv_distortion.argtypes = [_vp, _c_i64, _vp, _c_i64, _vp, _vp]
    lib.autouv_island_overlap.restype = ctypes.c_double
    lib.autouv_island_overlap.argtypes = [_vp, _c_i64, _vp, _c_i64, ctypes.c_int]
    lib.autouv_uv_overlap.restype = ctypes.c_double
    lib.autouv_uv_overlap.argtypes = [_vp, _c_i64, _vp, _c_i64, ctypes.c_int, _vp]
    lib.autouv_boundary_crosses.restype = ctypes.c_int
    lib.autouv_boundary_crosses.argtypes = [_vp, _c_i64, _vp, _c_i64]
    lib.autouv_remesh_run.restype = _vp
    lib.autouv_remesh_run.argtypes = [_vp, _c_i64, _vp, _c_i64, _vp, _c_i64, _vp, _c_i64, _vp,
                                      ctypes.c_int, _c_i64, ctypes.c_double, _vp]
    lib.autouv_remesh_sizes.restype = None
    lib.autouv_remesh_sizes.argtypes = [_vp, ctypes.POINTER(_c_i64), ctypes.POINTER(_c_i64),
                                        ctypes.POINTER(_c_i64)]
    lib.autouv_remesh_fetch.restype = None
    lib.autouv_remesh_fetch.argtypes = [_vp, _vp, _vp]
    lib.autouv_remesh_free.restype = None
    lib.autouv_remesh_free.argtypes = [_vp]
    lib.autouv_simplify.restype = ctypes.c_int
    lib.autouv_simplify.argtypes = [_vp, _c_i64, _vp, _c_i64, _c_i64, ctypes.c_float, ctypes.c_uint, _vp, _vp,
                                    ctypes.POINTER(_c_i64), ctypes.POINTER(ctypes.c_float)]
    lib.autouv_closest_dist.restype = ctypes.c_int
    lib.autouv_closest_dist.argtypes = [_vp, _c_i64, _vp, _c_i64, _vp, _c_i64, _vp]
    lib.autouv_unfold.restype = _c_i64
    lib.autouv_unfold.argtypes = [_vp, _c_i64, _vp, _c_i64, ctypes.c_int]
    lib.autouv_skyline.restype = ctypes.c_int
    lib.autouv_skyline.argtypes = [_vp, _vp, ctypes.c_int, ctypes.c_double, ctypes.c_int, _vp, _vp]
    lib.autouv_place.restype = ctypes.c_int
    lib.autouv_place.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_int, _vp, _vp, _vp, _vp]
    lib.autouv_segment.restype = _c_i64
    lib.autouv_segment.argtypes = [_vp, _vp, _c_i64, _vp, _vp, _c_i64, _vp, ctypes.c_double,
                                   ctypes.c_double, _c_i64, ctypes.c_double, ctypes.c_double, _vp]
    lib.autouv_parameterize_chart.restype = ctypes.c_int
    lib.autouv_parameterize_chart.argtypes = [
        _vp, _c_i64, _vp, _c_i64, _vp, _c_i64, ctypes.c_int, ctypes.c_int, _vp,
        ctypes.c_int, ctypes.c_int, _vp, _c_i64,
        _vp, _vp, _vp, _vp, _vp, ctypes.POINTER(ctypes.c_int), ctypes.c_char_p]


def lib():
    """The loaded library, or None (see the module docstring)."""
    global _lib, _tried, _status
    if os.environ.get("AUTOUV_NATIVE", "1").strip().lower() in ("0", "false", "off", "no"):
        return None
    if _tried:
        return _lib
    _tried = True
    path = library_path()
    if path is None:
        _status = "not built"
        return None
    try:
        candidate = ctypes.CDLL(path)
        _declare(candidate)
        abi = candidate.autouv_abi_version()
    except (OSError, AttributeError) as exc:
        _status = f"failed to load: {exc}"
        return None
    if abi != ABI_VERSION:
        _status = f"ABI {abi} (expected {ABI_VERSION}): rebuild native/autouv"
        return None
    _lib = candidate
    _status = f"loaded {path}"
    return _lib


def status() -> str:
    lib()
    return _status


def available() -> bool:
    return lib() is not None


# ------------------------------------------------------------------ helpers
def _f64(a, cols):
    a = np.ascontiguousarray(a, dtype=np.float64)
    return a.reshape(-1, cols) if a.ndim != 2 else a


def _i64(a):
    return np.ascontiguousarray(a, dtype=np.int64).reshape(-1, 3)


def _ptr(a):
    return a.ctypes.data


# ------------------------------------------------------------------ kernels
def flatten(local_verts, local_faces, method="auto", arap_iters=4):
    """param._flatten -> (name, uv, angle_d, area_d, flips, overlap), or None."""
    L = lib()
    if L is None or method not in METHOD_CODES:
        return None
    v, f = _f64(local_verts, 3), _i64(local_faces)
    uv = np.empty((len(v), 2), dtype=np.float64)
    stats = np.empty(4, dtype=np.float64)
    code = ctypes.c_int(0)
    rc = L.autouv_flatten(_ptr(v), len(v), _ptr(f), len(f), METHOD_CODES[method], int(arap_iters),
                          _ptr(uv), _ptr(stats), ctypes.byref(code))
    if rc != 0:
        return None
    return (METHOD_NAMES[code.value], uv, float(stats[0]), float(stats[1]), int(stats[2]),
            float(stats[3]))


def _single(name, local_verts, local_faces, *extra):
    L = lib()
    if L is None:
        return None
    v, f = _f64(local_verts, 3), _i64(local_faces)
    uv = np.empty((len(v), 2), dtype=np.float64)
    args = [_ptr(v), len(v), _ptr(f), len(f)]
    if extra:
        seed = _f64(extra[0], 2)
        args += [_ptr(seed), int(extra[1])]
    rc = getattr(L, name)(*args, _ptr(uv))
    return (uv, rc == 0)


def lscm(local_verts, local_faces):
    """param.lscm -> (uv, ok), or None without the library."""
    return _single("autouv_lscm", local_verts, local_faces)


def planar(local_verts, local_faces):
    r = _single("autouv_planar", local_verts, local_faces)
    return None if r is None else r[0]


def arap(local_verts, local_faces, uv_init, iters=4):
    return _single("autouv_arap", local_verts, local_faces, uv_init, iters)


def distortion(local_verts, local_faces, uv):
    L = lib()
    if L is None:
        return None
    v, f, q = _f64(local_verts, 3), _i64(local_faces), _f64(uv, 2)
    out = np.empty(2, dtype=np.float64)
    L.autouv_distortion(_ptr(v), len(v), _ptr(f), len(f), _ptr(q), _ptr(out))
    return float(out[0]), float(out[1])


def island_overlap(uv, faces, resolution=64):
    """metrics.island_overlap, or None without the library."""
    L = lib()
    if L is None:
        return None
    q, f = _f64(uv, 2), _i64(faces)
    return float(L.autouv_island_overlap(_ptr(q), len(q), _ptr(f), len(f), int(resolution)))


def uv_overlap(uv, faces, resolution=1024):
    """metrics.uv_overlap without hits -> (face_mask, share), or None."""
    L = lib()
    if L is None:
        return None
    q, f = _f64(uv, 2), _i64(faces)
    mask = np.zeros(len(f), dtype=np.uint8)
    share = L.autouv_uv_overlap(_ptr(q), len(q), _ptr(f), len(f), int(resolution), _ptr(mask))
    return mask.astype(bool), float(share)


def parameterize_chart(vertices, faces, face_ids, method="auto", arap_iters=4,
                       vertex_weight=None, make_disk=True, fast=False, cut_pairs=None):
    """param.parameterize_chart -> (local_uv, uniq, local_faces, info), or None."""
    L = lib()
    if L is None or method not in METHOD_CODES:
        return None
    V, F = _f64(vertices, 3), _i64(faces)
    ids = np.ascontiguousarray(face_ids, dtype=np.int64).reshape(-1)
    n = len(ids)
    w = None if vertex_weight is None else np.ascontiguousarray(vertex_weight, dtype=np.float64)
    cp = None
    if cut_pairs is not None and len(cut_pairs):
        cp = np.ascontiguousarray(cut_pairs, dtype=np.int64).reshape(-1, 2)
    cap = 3 * n
    uv = np.empty((cap, 2), dtype=np.float64)
    uniq = np.empty(cap, dtype=np.int64)
    lf = np.empty((n, 3), dtype=np.int64)
    nv = np.zeros(1, dtype=np.int64)
    info = np.empty(7, dtype=np.float64)
    code = ctypes.c_int(0)
    kind = ctypes.create_string_buffer(64)
    rc = L.autouv_parameterize_chart(
        _ptr(V), len(V), _ptr(F), len(F), _ptr(ids), n, METHOD_CODES[method], int(arap_iters),
        None if w is None else _ptr(w), int(bool(make_disk)), int(bool(fast)),
        None if cp is None else _ptr(cp), 0 if cp is None else len(cp),
        _ptr(uv), _ptr(uniq), _ptr(lf), _ptr(nv), _ptr(info), ctypes.byref(code), kind)
    if rc != 0:
        return None
    k = int(nv[0])
    out = {"method": METHOD_NAMES[code.value], "angle_d": float(info[0]), "area_d": float(info[1]),
           "flips": int(info[2]), "overlap": float(info[3]), "cut": kind.value.decode("ascii"),
           "cut_edges": int(info[4]), "components": int(info[5])}
    if info[6] >= 0:
        out["slit_edges"] = int(info[6])
    return uv[:k].copy(), uniq[:k].copy(), lf, out


def segment(normals, areas, adjacency, adjacency_angle, parts, max_cone_deg, sharp_weight,
            min_faces, min_area_frac, fold_cap_deg):
    """segment.segment from the mesh's cached arrays -> labels (F,), or None."""
    L = lib()
    if L is None:
        return None
    n = _f64(normals, 3)
    a = np.ascontiguousarray(areas, dtype=np.float64)
    adj = np.ascontiguousarray(adjacency, dtype=np.int64).reshape(-1, 2)
    ang = np.ascontiguousarray(adjacency_angle, dtype=np.float64)
    p = None if parts is None else np.ascontiguousarray(parts, dtype=np.int64)
    out = np.empty(len(n), dtype=np.int64)
    L.autouv_segment(_ptr(n), _ptr(a), len(n), _ptr(adj), _ptr(ang), len(adj),
                     None if p is None else _ptr(p), float(max_cone_deg), float(sharp_weight),
                     int(min_faces), float(min_area_frac), float(fold_cap_deg), _ptr(out))
    return out


# meshopt_Simplify* option bits (third_party/meshoptimizer/meshoptimizer.h)
SIMPLIFY_LOCK_BORDER = 1 << 0
SIMPLIFY_PRUNE = 1 << 3
SIMPLIFY_REGULARIZE_LIGHT = 1 << 6


def simplify(V, F, target_faces, target_error=1.0, options=0, lock=None):
    """meshoptimizer's simplifier (native/autouv/src/simplify.cpp): keep a
    subset of the vertices of (V, F) -- none moves -- down to about
    ``target_faces`` triangles. ``lock`` (one bool per vertex) pins vertices.
    Returns (F_kept as indices into V, relative error), or None without the
    library."""
    L = lib()
    if L is None:
        return None
    v = np.ascontiguousarray(V, dtype=np.float32).reshape(-1, 3)
    f = np.ascontiguousarray(F, dtype=np.uint32).reshape(-1, 3)
    out = np.empty_like(f)
    lk = None if lock is None else np.ascontiguousarray(np.asarray(lock, bool), dtype=np.uint8)
    if lk is not None and len(lk) != len(v):
        raise ValueError("simplify: one lock flag per vertex")
    n, err = _c_i64(0), ctypes.c_float(0.0)
    if L.autouv_simplify(_ptr(v), len(v), _ptr(f), len(f), int(target_faces), float(target_error), int(options),
                         None if lk is None else _ptr(lk), _ptr(out), ctypes.byref(n), ctypes.byref(err)) != 0:
        raise ValueError("autouv_simplify: bad mesh")
    return out[:n.value].astype(np.int64), float(err.value)


def closest_distance(P, V, F):
    """Unsigned distance from each point of P to the triangle mesh (V, F), or
    None without the library."""
    L = lib()
    if L is None:
        return None
    p, v, f = _f64(P, 3), _f64(V, 3), _i64(F)
    out = np.empty(len(p), dtype=np.float64)
    if len(p) == 0:
        return out
    if L.autouv_closest_dist(_ptr(p), len(p), _ptr(v), len(v), _ptr(f), len(f), _ptr(out)) != 0:
        raise ValueError("autouv_closest_dist: bad mesh")
    return out


def remesh(V0, F0, VR, FR, LR, iters=8, max_faces=0, smooth=0.5, AR=None):
    """Adaptive remesh (native/autouv/src/remesh.cpp): start from (V0, F0),
    follow the target edge length LR given per reference vertex, project onto
    (VR, FR). ``AR`` (nvr x 6: xx yy zz xy xz yz) makes it anisotropic, with
    the metric A / L^2. Returns (V, F, dropped_faces), or None without the
    library."""
    L = lib()
    if L is None:
        return None
    v0, f0, vr, fr = _f64(V0, 3), _i64(F0), _f64(VR, 3), _i64(FR)
    lr = np.ascontiguousarray(LR, dtype=np.float64)
    ar = None if AR is None else np.ascontiguousarray(AR, dtype=np.float64).reshape(-1, 6)
    if ar is not None and len(ar) != len(vr):
        raise ValueError("remesh: AR needs one row per reference vertex")
    h = L.autouv_remesh_run(_ptr(v0), len(v0), _ptr(f0), len(f0), _ptr(vr), len(vr), _ptr(fr), len(fr),
                            _ptr(lr), int(iters), int(max_faces), float(smooth),
                            None if ar is None else _ptr(ar))
    if not h:
        return None
    try:
        nv, nf, dropped = _c_i64(0), _c_i64(0), _c_i64(0)
        L.autouv_remesh_sizes(h, ctypes.byref(nv), ctypes.byref(nf), ctypes.byref(dropped))
        V = np.empty((nv.value, 3), dtype=np.float64)
        F = np.empty((nf.value, 3), dtype=np.int64)
        L.autouv_remesh_fetch(h, _ptr(V), _ptr(F))
    finally:
        L.autouv_remesh_free(h)
    return V, F, int(dropped.value)


def unfold(uv, faces, max_passes=30):
    """pelt.unfold -> (uv, flips_left), or None without the library."""
    L = lib()
    if L is None:
        return None
    q = np.array(uv, dtype=np.float64, order="C").reshape(-1, 2)   # a copy, edited in place
    f = _i64(faces)
    left = L.autouv_unfold(_ptr(q), len(q), _ptr(f), len(f), int(max_passes))
    return q, int(left)


def skyline(sizes, order, bin_w, rotate=True):
    """pack._skyline_pack -> (placements, used_w, used_h), or None."""
    L = lib()
    if L is None:
        return None
    wh = np.ascontiguousarray(sizes, dtype=np.float64).reshape(-1, 2)
    od = np.ascontiguousarray(order, dtype=np.int32)
    out = np.empty((len(wh), 3), dtype=np.float64)
    used = np.empty(2, dtype=np.float64)
    L.autouv_skyline(_ptr(wh), _ptr(od), len(wh), float(bin_w), int(bool(rotate)), _ptr(out), _ptr(used))
    placements = {i: (float(out[i, 0]), float(out[i, 1]), bool(out[i, 2])) for i in range(len(wh))}
    return placements, float(used[0]), float(used[1])


def place(masks_per_island, n, pad):
    """pack._attempt on an n x n grid: ``masks_per_island`` lists each island's
    candidate bitmaps (h, w bool), in placement order. Returns (turn, y, x) per
    island, or None when one does not fit (or without the library)."""
    L = lib()
    if L is None:
        return None
    counts = np.array([len(ms) for ms in masks_per_island], dtype=np.int32)
    flat = [m for ms in masks_per_island for m in ms]
    dims = np.array([m.shape for m in flat], dtype=np.int32).reshape(-1, 2)
    bits = np.concatenate([np.ascontiguousarray(m, dtype=np.bool_).reshape(-1) for m in flat]).view(np.uint8)
    out = np.empty((len(counts), 3), dtype=np.int32)
    rc = L.autouv_place(int(n), int(pad), len(counts), _ptr(counts), _ptr(dims), _ptr(bits), _ptr(out))
    return [tuple(int(v) for v in row) for row in out] if rc == 1 else None


def boundary_crosses(uv, faces):
    L = lib()
    if L is None:
        return None
    q, f = _f64(uv, 2), _i64(faces)
    return bool(L.autouv_boundary_crosses(_ptr(q), len(q), _ptr(f), len(f)))
