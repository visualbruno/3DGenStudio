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


def untangle(uv, lf, iters=60, rings=1):
    """Unfold the flipped triangles of a layout by local Tutte-style smoothing.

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
        return None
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
    return best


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
