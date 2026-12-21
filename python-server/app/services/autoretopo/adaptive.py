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

Two refinements, measured against a hand-made-quality low poly of asset 311
from another tool (same mesh, same 9.8k-triangle budget, Hausdorff 0.80%):

* error-driven passes (remesh_to_budget): after a pass, the distance between
  result and original is measured both ways and each edge is scaled by
  sqrt(median error / local error), so the error evens out -- the feet and
  cloth folds get faces back. 311: Hausdorff 1.94% -> 1.1%.
* anisotropy (anisotropy_tensor): each target triangle keeps its area but is
  up to 4x longer along the flatter principal direction, sqrt(k1 / k2), the
  ratio that gives equal error both ways. A dress or an arm then costs far
  fewer faces, edges line up with creases (a pocket line, a coat panel, an
  eyelid) instead of crossing them, and the budget goes to the detail.
  311: Hausdorff 1.1% -> 0.81%, chamfer 0.49% -> 0.45%; the eyes read again.
  Stretched triangles score low on "well-shaped": that is by design.
"""
from __future__ import annotations

import numpy as np
import trimesh
from scipy.sparse import coo_matrix
from scipy.spatial import cKDTree

from ..autouv import _native

CURVATURE_EXPONENT = 0.3
ERROR_WEIGHT_EXPONENT = 0.5   # error passes equalise error x density^this
# Anisotropy: a target triangle keeps the area L^2 but is r times longer along
# the flatter principal direction than across the bent one, r = sqrt(k1 / k2)
# (equal error both ways), with curvatures below ANISO_FLAT / L counting as
# flat so noise stays isotropic, and r capped at ANISO_MAX.
ANISOTROPY = True
ANISO_FLAT = 0.1
ANISO_MAX = 4.0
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


def curvature_tensor(proxy: trimesh.Trimesh, normal_rounds: int = 2, tensor_rounds: int = 2):
    """Principal curvatures per proxy vertex: (k1, k2, e1, n) with |k1| >= |k2|
    and e1 the direction of k1 (the one the surface bends along most). The
    shape operator is fitted to the change of (smoothed) normals along the
    edges, then smoothed as a 3x3 tensor so directions do not flicker."""
    V = np.asarray(proxy.vertices, float)
    F = np.asarray(proxy.faces, np.int64)
    n_v = len(V)
    E = _edges(F)
    A = coo_matrix((np.ones(2 * len(E)), (np.r_[E[:, 0], E[:, 1]], np.r_[E[:, 1], E[:, 0]])),
                   shape=(n_v, n_v)).tocsr()
    deg = np.maximum(np.asarray(A.sum(1)).ravel(), 1)
    n = np.asarray(proxy.vertex_normals, float).copy()
    for _ in range(normal_rounds):
        n = n + A @ n
        n /= np.linalg.norm(n, axis=1, keepdims=True) + 1e-16
    # tangent frame per vertex
    ref = np.where(np.abs(n[:, :1]) < 0.9, [[1.0, 0, 0]], [[0, 1.0, 0]])
    t1 = np.cross(n, ref)
    t1 /= np.linalg.norm(t1, axis=1, keepdims=True) + 1e-16
    t2 = np.cross(n, t1)
    src = np.r_[E[:, 0], E[:, 1]]
    dst = np.r_[E[:, 1], E[:, 0]]
    dp = V[dst] - V[src]
    dn = n[dst] - n[src]
    x1, x2 = np.einsum("ij,ij->i", dp, t1[src]), np.einsum("ij,ij->i", dp, t2[src])
    y1, y2 = np.einsum("ij,ij->i", dn, t1[src]), np.einsum("ij,ij->i", dn, t2[src])
    acc = np.zeros((n_v, 7))
    for k, val in enumerate((x1 * x1, x1 * x2, x2 * x2, y1 * x1, y1 * x2, y2 * x1, y2 * x2)):
        np.add.at(acc[:, k], src, val)
    axx, axy, ayy, b11, b12, b21, b22 = acc.T
    det = axx * ayy - axy * axy
    det = np.where(np.abs(det) > 1e-30, det, 1e-30)
    # S = B A^-1 (2x2), symmetrised
    s11 = (b11 * ayy - b12 * axy) / det
    s12 = (-b11 * axy + b12 * axx) / det
    s21 = (b21 * ayy - b22 * axy) / det
    s22 = (-b21 * axy + b22 * axx) / det
    s12 = 0.5 * (s12 + s21)
    # to world (3x3), smooth, back to the frame
    T = (s11[:, None, None] * np.einsum("ni,nj->nij", t1, t1)
         + s12[:, None, None] * (np.einsum("ni,nj->nij", t1, t2) + np.einsum("ni,nj->nij", t2, t1))
         + s22[:, None, None] * np.einsum("ni,nj->nij", t2, t2))
    for _ in range(tensor_rounds):
        T = 0.5 * T + 0.5 * (A @ T.reshape(n_v, 9)).reshape(n_v, 3, 3) / deg[:, None, None]
    S2 = np.empty((n_v, 2, 2))
    S2[:, 0, 0] = np.einsum("ni,nij,nj->n", t1, T, t1)
    S2[:, 1, 1] = np.einsum("ni,nij,nj->n", t2, T, t2)
    S2[:, 0, 1] = S2[:, 1, 0] = np.einsum("ni,nij,nj->n", t1, T, t2)
    w, vec = np.linalg.eigh(S2)
    big = np.abs(w[:, 1]) >= np.abs(w[:, 0])
    k1 = np.where(big, w[:, 1], w[:, 0])
    k2 = np.where(big, w[:, 0], w[:, 1])
    v1 = np.where(big[:, None], vec[:, :, 1], vec[:, :, 0])
    e1 = v1[:, :1] * t1 + v1[:, 1:] * t2
    e1 /= np.linalg.norm(e1, axis=1, keepdims=True) + 1e-16
    return k1, k2, e1, n


def anisotropy_tensor(curv, L_abs):
    """(n, 6) tensors A = r e1 e1^T + e2 e2^T / r + n n^T (xx yy zz xy xz yz):
    with the metric A / L^2 a target triangle keeps the area of an L-sided one
    but is r times longer along e2 (the flatter direction) than along e1."""
    k1, k2, e1, n = curv
    c = ANISO_FLAT / np.maximum(L_abs, 1e-12)
    r = np.clip(np.sqrt((np.abs(k1) + c) / (np.abs(k2) + c)), 1.0, ANISO_MAX)
    e2 = np.cross(n, e1)
    M = (r[:, None, None] * np.einsum("ni,nj->nij", e1, e1)
         + (1.0 / r)[:, None, None] * np.einsum("ni,nj->nij", e2, e2)
         + np.einsum("ni,nj->nij", n, n))
    return np.stack([M[:, 0, 0], M[:, 1, 1], M[:, 2, 2], M[:, 0, 1], M[:, 0, 2], M[:, 1, 2]], axis=1)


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
    """Relative target edge length per proxy vertex, the info dict, and the
    importance density (extremity boost x part weights) per proxy vertex.
    ``part_weight`` is a density multiplier per proxy vertex, or None."""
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
    return L, info, density


def predicted_faces(proxy: trimesh.Trimesh, L: np.ndarray) -> float:
    Lf = L[np.asarray(proxy.faces)].mean(1)
    return float((proxy.area_faces / (np.sqrt(3) / 4 * np.maximum(Lf, 1e-12) ** 2)).sum())


def _proxy_graph(proxy: trimesh.Trimesh):
    V = np.asarray(proxy.vertices, float)
    E = _edges(np.asarray(proxy.faces, np.int64))
    n = len(V)
    A = coo_matrix((np.ones(2 * len(E)), (np.r_[E[:, 0], E[:, 1]], np.r_[E[:, 1], E[:, 0]])),
                   shape=(n, n)).tocsr()
    return A, E, float(np.median(np.linalg.norm(V[E[:, 0]] - V[E[:, 1]], axis=1)))


def _spread(A, x, rounds):
    """Local max over ``rounds`` rings, then the same number of mean rounds:
    an error measured at scattered points becomes a smooth field."""
    deg = np.maximum(np.asarray(A.sum(1)).ravel(), 1)
    rows = np.repeat(np.arange(A.shape[0]), np.diff(A.indptr))
    for _ in range(rounds):
        m = x.copy()
        np.maximum.at(m, rows, x[A.indices])
        x = m
    for _ in range(rounds):
        x = 0.5 * x + 0.5 * (A @ x) / deg
    return x


def local_error(proxy, graph, V, F, ref_V, ref_F, radius):
    """Approximation error of the result (V, F) around each proxy vertex, both
    ways: proxy (original surface) -> result catches lost surface (a foot, a
    hem), result -> original catches spikes. Spread over ``radius``."""
    A, _, proxy_edge = graph
    P = np.asarray(proxy.vertices, float)
    e = _native.closest_distance(P, V, F)
    d_out = _native.closest_distance(V, ref_V, ref_F)
    _, near = cKDTree(P).query(V, workers=-1)
    np.maximum.at(e, near, d_out)
    rounds = int(np.clip(round(radius / max(proxy_edge, 1e-12)), 1, 12))
    return _spread(A, e, rounds)


def remesh_to_budget(start_V, start_F, ref_V, ref_F, proxy: trimesh.Trimesh, shape: np.ndarray,
                     target_faces: int, iters: int = 8, passes: int = 4, tolerance: float = 0.03,
                     density=None, error_passes: int = 2, log=None):
    """Follow the field (shape x a global scale) from the same start every pass.

    The first ``error_passes`` passes after the first also reshape the field
    from the measured error: each edge length is scaled by
    sqrt(median error / local error) (error ~ curvature x length^2), clamped
    to [0.5, 2] per pass, so the error evens out across the model the way a
    hand-made low poly's does -- feet and cloth folds get faces back, flat
    areas give them up. The error is weighted by ``density`` (the extremity
    boost), so hands and head keep their extra share. Every pass also corrects
    the global scale toward ``target_faces``; the result is the last pass
    within ``tolerance`` (else the closest)."""
    P = np.asarray(proxy.vertices, float)
    _, nearest = cKDTree(P).query(np.asarray(ref_V), workers=-1)
    graph = _proxy_graph(proxy) if error_passes > 0 else None
    weight = np.ones(len(P)) if density is None else np.asarray(density, float) ** ERROR_WEIGHT_EXPONENT
    curv = curvature_tensor(proxy) if ANISOTROPY else None
    s = np.sqrt(predicted_faces(proxy, shape) / max(1, target_faces))
    best = None
    refined = 0
    for p in range(max(1, passes) + max(0, error_passes)):
        AR = None if curv is None else anisotropy_tensor(curv, shape * s)[nearest]
        out = _native.remesh(start_V, start_F, ref_V, ref_F, shape[nearest] * s, iters=iters,
                             max_faces=int(target_faces * 8), AR=AR)
        if out is None:
            return None
        V, F, _ = out
        n = len(F)
        if n == 0:
            break
        if p == 0 and n > 4 * target_faces:
            # Many tiny loose pieces, each stuck at a few faces: the budget is
            # out of reach (353: 1,649 pieces, 7.7x over). Say so now rather
            # than after five more passes; the caller falls back.
            if log:
                log(f"    smart remesh pass 0: {n} faces, {n / target_faces:.1f}x the budget; giving up")
            return None
        err = abs(n / float(target_faces) - 1.0)
        # how many faces this field really gives per predicted face
        k = n / max(predicted_faces(proxy, shape * s), 1.0)
        if refined < error_passes:
            e = local_error(proxy, graph, V, F, ref_V, ref_F, float(np.median(shape)) * s) * weight
            floor = 0.05 * float(np.median(e)) + 1e-12
            factor = np.clip(np.sqrt(np.median(e) / np.maximum(e, floor)), 0.5, 2.0)
            shape = shape * factor
            shape = np.minimum(shape, MAX_SIZE_RATIO * float(np.median(shape)))
            s_pred = np.sqrt(k * predicted_faces(proxy, shape) / max(1, target_faces))
            shape = _gradation(shape * s_pred, graph[1], P) / s_pred
            refined += 1
            if log:
                log(f"    smart remesh pass {p}: {n} faces, error p50 {np.median(e):.5f} "
                    f"p99 {np.percentile(e, 99):.5f}; field reshaped")
        else:
            if log:
                log(f"    smart remesh pass {p}: scale {s:.5f} -> {n} faces")
            if best is None or err <= best[0] or err < tolerance:
                best = (err, V, F)
            if err < tolerance:
                break
        s = np.sqrt(k * predicted_faces(proxy, shape) / max(1, target_faces))
    if best is None:
        return None
    return best[1], best[2]
