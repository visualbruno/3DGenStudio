"""One island per part: relieve distortion with seams cut INSIDE the island.

The normal-cone pipeline gets low distortion by cutting a surface into many
small charts. When the caller has already decided the islands (the saved Smart
Segmentation in "one island per part" mode) the opposite is wanted: keep each
part whole and buy the distortion down with seams that open the island like a
pelt -- a slit from each extremity to the border, the way an artist unwraps a
boot or a hand -- so the island count stays the part count.

Greedy, as in Seamster / OptCuts-style cutting:

1. flatten the part (with whatever cuts it has so far);
2. find where it is worst: faces whose texel density is far off the island's
   median (a conformal map shrinks every extremity exponentially) and faces
   that came out flipped;
3. from a few such places, cut the cheapest path to the current border
   (edge length x the hidden-seam weight, so cuts run where they show least),
   re-flatten, and keep the best candidate when it lowers
   ``drift + sheared share`` (plus a flip and overlap penalty) by a margin;
4. stop when the island is good enough, no candidate helps, or after
   ``max_cuts`` rounds.

Each round's cut ends where the previous ones (or the part border) are, so the
seams form a tree hanging off the border and the island stays one piece.
"""
from __future__ import annotations

import numpy as np
import scipy.sparse as sp
from scipy.sparse.csgraph import dijkstra

from . import metrics as _metrics
from . import param as _param
from . import parallel as _parallel
from .rejoin import _density_drift


def island_quality(verts, res):
    """(sheared share, off-density share, flips, overlap) of a flattened island."""
    uv, uniq, lf, info = res
    lv = verts[uniq]
    _, a3 = _metrics.triangle_frames(lv, lf)
    a2 = np.abs(_metrics.signed_uv_area(uv, lf))
    return (float(_metrics.bad_share(lv, lf, uv)), float(_density_drift(a3, a2)),
            int(info["flips"]), float(info["overlap"]))


def _objective(q):
    bad, drift, flips, overlap = q
    return drift + bad + 0.002 * flips + 2.0 * overlap


def _face_badness(verts, res):
    """Per local face: area x (|log(scale / median scale)| + log(shear)),
    flipped faces on top."""
    uv, uniq, lf, _ = res
    lv = verts[uniq]
    _, a3 = _metrics.triangle_frames(lv, lf)
    sa = _metrics.signed_uv_area(uv, lf)
    a2 = np.abs(sa)
    s = np.sqrt(a2 / np.maximum(a3, 1e-18))
    o = np.argsort(s)
    c = np.cumsum(a3[o]) / max(a3.sum(), 1e-18)
    med = max(s[o][min(np.searchsorted(c, 0.5), len(s) - 1)], 1e-12)
    shear, _ = _metrics.face_anisotropy(lv, lf, uv)
    shear = np.log(np.clip(np.nan_to_num(shear, nan=1.0, posinf=50.0), 1.0, 50.0))
    bad = (np.abs(np.log(np.maximum(s, 1e-9) / med)) + shear) * a3
    pos = float(a2[sa > 0].sum())
    neg = float(a2[sa < 0].sum())
    flipped = (sa < 0) if pos >= neg else (sa > 0)
    if flipped.any():
        bad = bad + flipped * (bad.max() + a3.max())
    return bad


def _layout_border(res):
    """Source vertex ids on the border of a flattened island (part border + cuts)."""
    _, uniq, lf, _ = res
    le = np.concatenate([lf[:, [0, 1]], lf[:, [1, 2]], lf[:, [2, 0]]])
    ke, cnt = np.unique(np.sort(le, axis=1), axis=0, return_counts=True)
    return np.unique(uniq[ke[cnt == 1].ravel()])


def _flipped(uv, lf):
    sa = _metrics.signed_uv_area(uv, lf)
    return (sa < 0) if (sa > 0).sum() >= (sa < 0).sum() else (sa > 0)


def _unfold_vertex(n, c, v0, r):
    """New position for one vertex of a flipped triangle, or None (see
    :func:`unfold`; the same enumeration as native/autouv/src/unfold.cpp).
    ``n`` (k, 2) unit inward normals of the edges opposite the vertex, ``c``
    their offsets: n_i . v - c_i is the vertex's signed distance to edge i."""
    from itertools import combinations
    k = len(n)
    cur = float((n @ v0 - c).min())
    # 1. best clearance t: maximise t, n_i . v - t >= c_i, v in a box of half-size r
    P = np.r_[np.c_[n, -np.ones(k)], [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]]]
    d = np.r_[c, v0[0] - r, -(v0[0] + r), v0[1] - r, -(v0[1] + r)]
    tri = np.array([t for t in combinations(range(len(P)), 3) if t[0] < k])
    M = P[tri]
    ok = np.abs(np.linalg.det(M)) >= 1e-14
    if not ok.any():
        return None
    sol = np.linalg.solve(M[ok], d[tri[ok]][:, :, None])[:, :, 0]
    feas = np.all(sol @ P.T >= d - 1e-12 * (1.0 + np.abs(d)), axis=1)
    if not feas.any():
        return None
    sol = sol[feas]
    best = sol[int(np.argmax(sol[:, 2]))]
    if best[2] <= cur + 1e-15:
        return None
    if best[2] <= 0:
        return best[:2]
    # 2. smallest L1 move clearing every triangle by half the best margin:
    # corners of the lines n_i . v = c_i + m, x = x0, y = y0
    m = 0.5 * best[2]
    L = np.r_[n, [[1, 0], [0, 1]]]
    e = np.r_[c + m, v0]
    pairs = np.array(list(combinations(range(len(L)), 2)))
    A = L[pairs]
    ok = np.abs(np.linalg.det(A)) >= 1e-14
    pts = np.linalg.solve(A[ok], e[pairs[ok]][:, :, None])[:, :, 0]
    feas = np.all(pts @ n.T >= (c + m) - 1e-12 * (1.0 + np.abs(c + m)), axis=1)
    if not feas.any():
        return best[:2]
    pts = pts[feas]
    return pts[int(np.argmin(np.abs(pts - v0).sum(axis=1)))]


def unfold(uv, lf, max_passes=30):
    """Remove the flipped triangles of a layout by moving only their vertices.

    Pelted islands are mostly clean but keep a few tiny fold-overs (slivers
    ~1/7 of a typical triangle, near-zero UV area, 70% inside the island), and
    one flipped triangle sends a whole part back to the normal charts. Each
    vertex of a flipped triangle goes, in turn, to where its surrounding
    triangles are all correctly oriented: the best clearance any position
    allows (largest smallest distance to the opposite edges), then the
    SMALLEST move that gets half of it -- so the fix stays local. Two tiny
    linear programs per vertex, solved by trying every corner. The C++ kernel
    (native/autouv/src/unfold.cpp) does the same. Returns ``(uv, flips_left)``.
    """
    from . import _native
    native = _native.unfold(uv, lf, max_passes)
    if native is not None:
        return native
    uv = np.asarray(uv, dtype=np.float64).copy()
    sa = _metrics.signed_uv_area(uv, lf)
    s = 1.0 if (sa > 0).sum() >= (sa < 0).sum() else -1.0
    ring = [[] for _ in range(len(uv))]
    for t, f in enumerate(lf):
        for k in range(3):
            ring[f[k]].append(t)
    for _ in range(max_passes):
        bad = np.nonzero(s * _metrics.signed_uv_area(uv, lf) <= 0)[0]
        if len(bad) == 0:
            return uv, 0
        moved = False
        for v in np.unique(lf[bad]):
            f = lf[ring[v]]
            k = np.argmax(f == v, axis=1)
            a = uv[f[np.arange(len(f)), (k + 1) % 3]]
            b = uv[f[np.arange(len(f)), (k + 2) % 3]]
            dvec = b - a
            ln = np.hypot(dvec[:, 0], dvec[:, 1])
            ln[ln == 0] = 1e-30
            n = s * np.c_[-dvec[:, 1], dvec[:, 0]] / ln[:, None]
            c = np.einsum("ij,ij->i", n, a)
            r = max(float(np.ptp(uv[np.unique(f)], axis=0).max()), 1e-12)
            new = _unfold_vertex(n, c, uv[v].copy(), r)
            if new is not None:
                uv[v] = new
                moved = True
        if not moved:
            break
    return uv, int((s * _metrics.signed_uv_area(uv, lf) <= 0).sum())


def untangle(uv, lf, iters=60, rings=1):
    """Unfold the flipped triangles of a layout: :func:`unfold` first, local
    Tutte-style smoothing when that leaves more flips.

    ARAP started from a conformal map keeps the small fold-overs a cut tip or a
    crumpled patch produces. Moving only the vertices around them (plus
    ``rings`` rings) to the average of their neighbours, border vertices held,
    usually unfolds them without touching the rest of the island. Returns the
    new uv, or None when it does not lower the flip count.
    """
    flip = _flipped(uv, lf)
    n0 = int(flip.sum())
    if n0 == 0:
        return None
    uv_u, left = unfold(uv, lf)
    if left == 0:
        return uv_u
    n = len(uv)
    e = np.concatenate([lf[:, [0, 1]], lf[:, [1, 2]], lf[:, [2, 0]]])
    ke, cnt = np.unique(np.sort(e, axis=1), axis=0, return_counts=True)
    border = np.zeros(n, dtype=bool)
    border[ke[cnt == 1].ravel()] = True
    A = sp.coo_matrix((np.ones(2 * len(ke)), (np.r_[ke[:, 0], ke[:, 1]], np.r_[ke[:, 1], ke[:, 0]])),
                      shape=(n, n)).tocsr()
    deg = np.asarray(A.sum(axis=1)).ravel()
    free = np.zeros(n, dtype=bool)
    free[lf[flip].ravel()] = True
    for _ in range(rings):
        free = free | (A @ free.astype(np.float64) > 0)
    free &= ~border
    if not free.any():
        return uv_u if left < n0 else None
    out = uv.copy()
    best, best_n = None, n0
    for it in range(iters):
        avg = (A @ out) / np.maximum(deg, 1)[:, None]
        out[free] = avg[free]
        if it % 10 == 9:
            k = int(_flipped(out, lf).sum())
            if k < best_n:
                best, best_n = out.copy(), k
            if k == 0:
                break
    return uv_u if left < best_n else best


def pelt_island(mesh, fids, flatten, vertex_weight=None, max_cuts=16, candidates=4,
                good_drift=0.10, good_bad=0.05, margin=0.02, res=None):
    """Flatten ``fids`` as ONE island, cutting interior seams while that helps.

    ``flatten(fids, cut_pairs)`` returns ``(uv, uniq, lf, info)``. Returns
    ``(res, cut_pairs, stats)``.
    """
    verts = mesh.vertices
    faces = mesh.faces
    F = faces[fids]
    e = np.unique(np.sort(np.concatenate([F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]]), axis=1),
                  axis=0)
    w = np.linalg.norm(verts[e[:, 0]] - verts[e[:, 1]], axis=1)
    if vertex_weight is not None:
        w = w * 0.5 * (vertex_weight[e[:, 0]] + vertex_weight[e[:, 1]])
    w = np.maximum(w, 1e-12)
    # graph on this island's vertices only
    vids, inv = np.unique(e, return_inverse=True)
    inv = inv.reshape(-1, 2)
    nloc = len(vids)
    G = sp.coo_matrix((np.r_[w, w], (np.r_[inv[:, 0], inv[:, 1]], np.r_[inv[:, 1], inv[:, 0]])),
                      shape=(nloc, nloc)).tocsr()

    area = float(mesh.face_areas[fids].sum())
    spread = 0.08 * np.sqrt(area)          # candidates this far apart (3D)
    min_len = 0.02 * np.sqrt(area)         # a nick that short opens nothing

    if res is None:
        res = flatten(fids, None)
    q = island_quality(verts, res)
    cuts = np.zeros((0, 2), dtype=np.int64)
    stats = {"cuts": 0, "tried": 0, "before": q, "after": q}
    width = candidates
    for _ in range(max_cuts):
        if q[1] <= good_drift and q[0] <= good_bad and q[2] == 0 and q[3] <= _param.OVERLAP_TOL:
            break
        border = _layout_border(res)
        src = np.searchsorted(vids, border)    # every border vertex is an island vertex
        if len(src) == 0:
            break
        dist, pred, _ = dijkstra(G, indices=src, min_only=True, return_predecessors=True)
        uv, uniq, lf, _ = res
        badness = _face_badness(verts, res)
        picked = []
        for f in np.argsort(-badness)[:500]:
            if badness[f] <= 0:
                break
            vs = np.searchsorted(vids, uniq[lf[f]])
            v = int(vs[np.argmax(dist[vs])])
            if not np.isfinite(dist[v]) or dist[v] < min_len:
                continue
            if any(np.linalg.norm(verts[vids[v]] - verts[vids[u]]) < spread for u in picked):
                continue
            picked.append(v)
            if len(picked) >= width:
                break
        best = None
        trials = []
        for v in picked:
            path = [v]
            while pred[path[-1]] >= 0:
                path.append(int(pred[path[-1]]))
            p = vids[np.asarray(path)]
            trials.append(np.vstack([cuts, np.column_stack([p[:-1], p[1:]])]))
        # the candidates are independent: flatten them at once, judge in order
        flats = _parallel.pmap(lambda tr: flatten(fids, tr), trials, pool="candidates")
        for trial, r2 in zip(trials, flats):
            stats["tried"] += 1
            if r2[3].get("components", 1) != 1:
                continue
            q2 = island_quality(verts, r2)
            if best is None or _objective(q2) < best[0]:
                best = (_objective(q2), trial, r2, q2)
        if best is None or best[0] > _objective(q) - margin:
            if width > candidates:
                break
            width = 2 * candidates             # a plateau: look wider once more
            continue
        width = candidates
        _, cuts, res, q = best
        stats["cuts"] += 1
    uv2 = untangle(res[0], res[2])
    if uv2 is not None:
        info2 = dict(res[3])
        info2["flips"] = _param.count_flips(res[2], uv2)
        info2["overlap"] = float(_metrics.island_overlap(uv2, res[2], resolution=256))
        r2 = (uv2, res[1], res[2], info2)
        q2 = island_quality(verts, r2)
        if q2[2] < q[2] and q2[3] <= max(q[3], _param.OVERLAP_TOL) and _objective(q2) <= _objective(q) + 0.01:
            res, q = r2, q2
            stats["untangled"] = True
    stats["after"] = q
    stats["cut_edges"] = int(len(cuts))
    return res, cuts, stats
