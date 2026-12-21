"""Smart density: adaptive face sizes for Auto Retopo.

A sizing field (target edge length per point of the surface) decides where the
face budget goes, and the C++ remesher (autouv/_native.remesh, from
native/autouv/src/remesh.cpp) follows it: split / collapse / flip / tangential
smoothing / projection, the Botsch-Kobbelt loop with Dunyach et al.'s adaptive
edge targets.

The field is the product of three things, then graded and scaled to the budget:

* curvature at the scale of the result (mild: kappa^-0.3, on a ~40k proxy with
  smoothed normals). Measured on AI meshes (asset 311, a girl in a dress), a
  stronger or finer curvature term hands the budget to cloth wrinkles, not to
  hands or faces -- every variant tried gave the hands FEWER faces than a
  uniform mesh does.
* an extremity boost from the shape skeleton: tube-like branches that end in a
  tip (sheetness < 2: hands, head, a tail, a paw) get up to 1 + beta x the
  density near their tip, thinner tips more. On 311 this alone moved the hands
  from ~390 to ~1,100 faces and the head from ~1,300 to ~1,800 of 10,000, with
  separate, rounded fingers instead of fused or spiky ones.
* optional per-part weights (Smart Segmentation parts saved with the mesh):
  density x weight on each part, for what no geometry can tell -- "this part is
  the face".

The largest triangles are capped (3 x the median target) so flat areas do not
turn into slivers, and the gradation limit keeps neighbouring sizes within 40%
per edge length.
"""
from __future__ import annotations

import numpy as np
import trimesh
from scipy.sparse import coo_matrix
from scipy.spatial import cKDTree

from ..autouv import _native

CURVATURE_EXPONENT = 0.3
MAX_SIZE_RATIO = 3.0          # largest target edge / median target edge
GRADATION = 0.4               # |grad L| limit
BOOST_BETA = 4.0              # density x (1 + beta) at an extremity tip
BOOST_LAMBDA = 5.0            # boost decays over lambda x the tip radius
BOOST_GAMMA = 0.5             # thinner tips get (r_max / r_tip)^gamma more
BOOST_SHEET_MAX = 2.0         # skeleton branches above this are sheets, not limbs
PROXY_FACES = 40000


def available() -> bool:
    return _native.available()


def _edges(F):
    e = np.sort(np.concatenate([F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]]), axis=1)
    return np.unique(e, axis=0)


def _curvature(V, F, normals, rounds=2):
    """|kappa_max| per vertex from (smoothed) normal variation along edges."""
    E = _edges(F)
    A = coo_matrix((np.ones(2 * len(E)), (np.r_[E[:, 0], E[:, 1]], np.r_[E[:, 1], E[:, 0]])),
                   shape=(len(V), len(V))).tocsr()
    n = normals.copy()
    for _ in range(rounds):
        n = n + A @ n
        n /= np.linalg.norm(n, axis=1, keepdims=True) + 1e-16
    d = V[E[:, 1]] - V[E[:, 0]]
    k_e = np.abs(np.einsum("ij,ij->i", n[E[:, 1]] - n[E[:, 0]], d)) / np.maximum(np.einsum("ij,ij->i", d, d), 1e-20)
    k = np.zeros(len(V))
    np.maximum.at(k, E[:, 0], k_e)
    np.maximum.at(k, E[:, 1], k_e)
    deg = np.asarray(A.sum(1)).ravel()
    k = 0.5 * k + 0.5 * (A @ k) / np.maximum(deg, 1)
    return k, E


def _gradation(L, E, V, g=GRADATION, rounds=40):
    el = np.linalg.norm(V[E[:, 0]] - V[E[:, 1]], axis=1)
    for _ in range(rounds):
        a = np.minimum(L[E[:, 0]], L[E[:, 1]] + g * el)
        b = np.minimum(L[E[:, 1]], L[E[:, 0]] + g * el)
        L2 = L.copy()
        np.minimum.at(L2, E[:, 0], a)
        np.minimum.at(L2, E[:, 1], b)
        if np.allclose(L2, L):
            break
        L = L2
    return L


def extremity_boost(skeleton: dict, V: np.ndarray):
    """Density multiplier per point near tube-like skeleton tips. Returns
    (multiplier, number of tips used)."""
    nodes = {n["id"]: n for n in skeleton.get("nodes", [])}
    pts, arc, lam, rad, tip_r = [], [], [], [], []
    tips = []
    for e in skeleton.get("edges", []):
        P = np.asarray(e.get("points") or [], float)
        R = np.asarray(e.get("radii") or [], float)
        if len(P) == 0 or len(R) != len(P):
            continue
        a, b = nodes.get(e["a"]), nodes.get(e["b"])
        tip = a if a and a["degree"] == 1 else (b if b and b["degree"] == 1 else None)
        good = tip is not None and float(e.get("sheet", 99.0)) < BOOST_SHEET_MAX
        if good and np.linalg.norm(P[0] - tip["p"]) > np.linalg.norm(P[-1] - tip["p"]):
            P, R = P[::-1], R[::-1]
        s = np.r_[0.0, np.cumsum(np.linalg.norm(np.diff(P, axis=0), axis=1))]
        pts.append(P)
        rad.append(R)
        arc.append(s if good else np.full(len(P), np.inf))
        r_tip = float(tip["r"]) if good else 1.0
        lam.append(np.full(len(P), BOOST_LAMBDA * max(r_tip, 1e-9)))
        tip_r.append(np.full(len(P), max(r_tip, 1e-9)))
        if good:
            tips.append(tip["id"])
    if not tips:
        return np.ones(len(V)), 0
    pts, arc, lam, rad, tip_r = (np.concatenate(x) for x in (pts, arc, lam, rad, tip_r))
    r_max = max(float(nodes[t]["r"]) for t in tips)
    d, i = cKDTree(pts).query(V, workers=-1)
    near = d <= 3.0 * rad[i] + 1e-12
    w = np.where(near & np.isfinite(arc[i]), np.exp(-(arc[i] / lam[i]) ** 2), 0.0)
    return 1.0 + BOOST_BETA * (r_max / tip_r[i]) ** BOOST_GAMMA * w, len(tips)


def sizing_shape(proxy: trimesh.Trimesh, target_faces: int, skeleton: dict | None = None, part_weight=None):
    """Relative target edge length per proxy vertex. ``part_weight`` is a
    density multiplier per proxy vertex (from saved parts), or None."""
    V = np.asarray(proxy.vertices, float)
    F = np.asarray(proxy.faces, np.int64)
    k, E = _curvature(V, F, np.asarray(proxy.vertex_normals, float))
    L = np.maximum(k, 1e-9) ** -CURVATURE_EXPONENT
    L = np.minimum(L / np.median(L), MAX_SIZE_RATIO)
    density = np.ones(len(V))
    info = {"tips": 0}
    if skeleton is not None:
        boost, info["tips"] = extremity_boost(skeleton, V)
        density *= boost
    if part_weight is not None:
        density *= np.maximum(np.asarray(part_weight, float), 1e-3)
    L = L / np.sqrt(density)
    # The gradation limit compares sizes with real edge lengths, so it must run
    # in model units: scale to the budget first. (Run on a unitless field with
    # median 1, it flattened nearly all the adaptivity away.)
    s = np.sqrt(predicted_faces(proxy, L) / max(1, int(target_faces)))
    L = _gradation(L * s, E, V) / s
    return L, info


def predicted_faces(proxy: trimesh.Trimesh, L: np.ndarray) -> float:
    Lf = L[np.asarray(proxy.faces)].mean(1)
    return float((proxy.area_faces / (np.sqrt(3) / 4 * np.maximum(Lf, 1e-12) ** 2)).sum())


def remesh_to_budget(start_V, start_F, ref_V, ref_F, proxy: trimesh.Trimesh, shape: np.ndarray,
                     target_faces: int, iters: int = 8, passes: int = 4, tolerance: float = 0.03, log=None):
    """Follow the field (shape x a global scale) from the same start every pass,
    correcting the scale until the face count is within ``tolerance``."""
    _, nearest = cKDTree(np.asarray(proxy.vertices)).query(np.asarray(ref_V), workers=-1)
    shape_ref = shape[nearest]
    s = np.sqrt(predicted_faces(proxy, shape) / max(1, target_faces))
    best = None
    for p in range(max(1, passes)):
        out = _native.remesh(start_V, start_F, ref_V, ref_F, shape_ref * s, iters=iters,
                             max_faces=int(target_faces * 8))
        if out is None:
            return None
        V, F, _ = out
        n = len(F)
        if log:
            log(f"    smart remesh pass {p}: scale {s:.5f} -> {n} faces")
        err = abs(n / float(target_faces) - 1.0)
        if best is None or err < best[0]:
            best = (err, V, F)
        if err < tolerance or n == 0:
            break
        s *= np.sqrt(n / float(target_faces))
    return best[1], best[2]
