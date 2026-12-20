"""Give seams back: re-join neighbouring islands after they have been flattened.

Every stage before this one errs on the side of cutting. Segmentation stops a
chart when its normal cone fills, the merge pass refuses any union that folds,
and charts that still fold are split again. Each of those is right locally, but
together they leave more islands than the surface needs: two charts split
because one *candidate* union folded may well flatten cleanly once the
neighbourhood has settled.

So once every island has its layout, adjacent pairs are offered back, longest
shared border first (a long border is the most seam removed per join). The
union is re-flattened and kept only when it is as good as the pair it replaces:

* no flips and no self-overlap;
* shear (area-weighted 95th percentile of sigma_max / sigma_min) under a
  ceiling -- ``limit``, or the worse of the two islands x ``give`` when they
  were already above it. Very small or sliver-thin islands get the lenient
  ceiling, since a seam around a crumb costs more than a little shear;
* texel-density drift (share of the island more than 25% off its median
  scale) no worse than ``drift_limit`` or than the pair already had. This
  gate is ours, not the add-on's: shear is blind to it, and without it whole
  heads re-joined into conformal islands with 70% of the surface off-scale;
* its bounding box no larger than ``box_slack`` x the two boxes it replaces,
  so a join cannot trade a seam for a sprawling L that wastes the atlas.

A global guard watches the share of the whole surface sheared past 1.5x: a
round that pushes it above ``cap`` (or above where it started, if it started
higher) is undone and the pass stops.
"""
from __future__ import annotations

import time

import numpy as np

from . import metrics as _metrics
from . import parallel as _parallel
from .postprocess import align_island


def _density_drift(a3, a2):
    """Share of an island's area whose texel density is off its median by >25%."""
    ok = a3 > 1e-18
    if not ok.any():
        return 1.0
    s = np.sqrt(a2[ok] / a3[ok])
    w = a3[ok]
    o = np.argsort(s)
    med = s[o][min(np.searchsorted(np.cumsum(w[o]) / w.sum(), 0.5), len(s) - 1)]
    if med <= 0:
        return 1.0
    off = (s < 0.8 * med) | (s > 1.25 * med)
    return float(w[off].sum() / w.sum())


def up_coherence(verts, uv, uniq, lf, axis):
    """How much an island's faces agree on which way is world-up (0..1).

    |sum a*g| / sum a*|g| over faces, where g is the gradient of world height
    in UV space. 1 means every face rises the same way, so one rotation can
    point the island up the texture; walls facing four ways in one island
    cancel out. None when the island hardly rises at all (a floor).
    """
    q = uv[lf]
    p = verts[uniq][lf]
    d1 = q[:, 1] - q[:, 0]
    d2 = q[:, 2] - q[:, 0]
    det = d1[:, 0] * d2[:, 1] - d1[:, 1] * d2[:, 0]
    ok = np.abs(det) > 1e-18
    h = p[:, :, axis]
    dh1, dh2 = h[:, 1] - h[:, 0], h[:, 2] - h[:, 0]
    dd = np.where(ok, det, 1.0)
    g = np.column_stack([(dh1 * d2[:, 1] - dh2 * d1[:, 1]) / dd,
                         (d1[:, 0] * dh2 - d2[:, 0] * dh1) / dd]) * ok[:, None]
    a = 0.5 * np.linalg.norm(np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0]), axis=1)
    mag = (a * np.linalg.norm(g, axis=1)).sum()
    e3 = np.linalg.norm(p[:, [1, 2, 0]] - p, axis=2).sum()
    e2 = np.linalg.norm(q[:, [1, 2, 0]] - q, axis=2).sum()
    if mag <= 1e-18 or mag / max(a.sum(), 1e-18) * (e2 / max(e3, 1e-18)) < 0.1:
        return None
    return float(np.linalg.norm((a[:, None] * g).sum(axis=0)) / mag)


def _island_stats(verts, uv, uniq, lf):
    """(shear p95, 3D area, bbox area at uniform density, is_sliver, density drift)."""
    lv = verts[uniq]
    p95 = _metrics.stretch_p95(lv, lf, uv)
    _, a3 = _metrics.triangle_frames(lv, lf)
    area3 = float(a3.sum())
    a2 = np.abs(_metrics.signed_uv_area(uv, lf))
    ua = float(a2.sum())
    drift = _density_drift(a3, a2)
    if ua <= 1e-18 or area3 <= 1e-18:
        return p95, area3, 0.0, True, drift
    aligned = align_island(uv * np.sqrt(area3 / ua))
    ext = aligned.max(axis=0) - aligned.min(axis=0)
    c = uv - uv.mean(axis=0)
    ev = np.linalg.eigvalsh(c.T @ c)
    sliver = bool(ev[1] <= 0 or np.sqrt(max(ev[0], 0.0) / ev[1]) <= 0.15)
    return p95, area3, float(ext[0] * ext[1]), sliver, drift


def rejoin_islands(mesh, work, flatten, flatten_fast=None, up_axis=None, keep_rows=None,
                   limit=1.45, give=1.02, floor=1.45,
                   tiny=0.0015, box_slack=1.15, cap=0.09, drift_limit=0.10, rounds=8,
                   max_tries=None, budget=120.0,
                   progress=None):
    """Re-join adjacent islands of ``work`` where the union flattens as well.

    ``work`` is a list of ``(fids, (uv, uniq, lf, info))`` -- one entry per
    island, as produced by the per-chart flattening. ``flatten(fids)`` must
    return the same ``(uv, uniq, lf, info)`` tuple for a face set.
    ``flatten_fast`` (same contract, cheaper -- LSCM alone) screens every
    candidate first; most joins are refused, so the full flatten then runs
    only on the few that pass. Returns ``(work, stats)``.

    ``up_axis`` (world axis index) refuses joins that leave an island with no
    consistent "up" (see :func:`up_coherence`) -- needed when islands will be
    turned so that axis points up the texture.

    ``keep_rows`` (bool per ``mesh.adjacency`` row) marks edges that must stay
    seams -- a symmetry mid-line; pairs bordering on one are never joined.

    ``max_tries`` bounds the work deterministically (default 6 x islands +
    100). ``budget`` (seconds) is only a safety stop: a time limit that binds
    makes the result depend on how busy the machine is.
    """
    verts = mesh.vertices
    adj = mesh.adjacency
    ev = mesh.adjacency_edges
    elen = np.linalg.norm(verts[ev[:, 1]] - verts[ev[:, 0]], axis=1)
    total_area = float(mesh.face_areas.sum()) or 1.0
    t0 = time.time()
    work = list(work)
    stats = {"joined": 0, "tried": 0, "rounds": 0, "reverted_rounds": 0}

    island = [_island_stats(verts, r[0], r[1], r[2]) for _, r in work]
    if max_tries is None:
        max_tries = 6 * len(work) + 100
    # A refused pair stays refused while neither island changes, and most of
    # every round's candidates are pairs an earlier round already refused.
    refused = set()

    def ikey(fids):
        return hash(fids.tobytes())

    def global_bad():
        num = 0.0
        for (_, r), st in zip(work, island):
            lv = verts[r[1]]
            num += _metrics.bad_share(lv, r[2], r[0]) * st[1]
        return num / total_area

    start_bad = global_bad()
    line = max(cap, start_bad)
    stats["shear_share_before"] = start_bad

    for rnd in range(rounds):
        if time.time() - t0 > budget or stats["tried"] >= max_tries:
            break
        face_isl = np.full(mesh.n_faces, -1, dtype=np.int64)
        for i, (fids, _) in enumerate(work):
            face_isl[fids] = i
        ia, ib = face_isl[adj[:, 0]], face_isl[adj[:, 1]]
        cross = (ia != ib) & (ia >= 0) & (ib >= 0)
        if not cross.any():
            break
        lo, hi = np.minimum(ia[cross], ib[cross]), np.maximum(ia[cross], ib[cross])
        n = len(work)
        key, inv = np.unique(lo * n + hi, return_inverse=True)
        inv = np.asarray(inv).ravel()
        border = np.bincount(inv, weights=elen[cross])
        locked = np.zeros(len(key), dtype=bool)
        if keep_rows is not None:
            locked = np.bincount(inv, weights=keep_rows[cross].astype(np.float64),
                                 minlength=len(key)) > 0
        order = np.argsort(-border)

        snapshot = (list(work), list(island))
        used = set()
        new_work = []
        new_island = []
        joined_round = 0

        def evaluate(k):
            """Decide one candidate pair: ("refused", None, None) or
            ("joined", union, (res, su)). A pure function of the two islands,
            which no join can change within a round -- so candidates can be
            decided ahead, on threads, and applied in order."""
            a, b = int(key[k] // n), int(key[k] % n)
            fa_, ra = work[a]
            fb_, rb = work[b]
            sa, sb = island[a], island[b]
            union = np.sort(np.concatenate([fa_, fb_]))
            small = (min(sa[1], sb[1]) < tiny * total_area) or sa[3] or sb[3]
            crumb = min(sa[1], sb[1]) < tiny * total_area
            was = max(sa[0], sb[0])
            if small:
                ceiling = max(limit, was * give)
            else:
                ceiling = max(min(limit, max(was * give, floor)), was)

            def judge(res):
                """(island stats, None) if the union is acceptable, else (None, reason)."""
                uv, uniq, lf, info = res
                if info["flips"] > ra[3]["flips"] + rb[3]["flips"]:
                    return None, "flips"
                if info["overlap"] > max(0.002, ra[3]["overlap"], rb[3]["overlap"]):
                    return None, "overlap"
                if info.get("components", 1) != 1:
                    return None, "torn"
                su = _island_stats(verts, uv, uniq, lf)
                if su[0] > ceiling:
                    return None, "shear"
                # Shear alone cannot see a conformal island whose texel
                # density drifts: a whole head flattens with almost no shear
                # and half its surface at the wrong scale.
                # "No worse than the pair" is judged by AREA (the pair's
                # area-weighted drift), not by the worse island's share: with
                # the share, a big clean island joined to a small stretched
                # one could inherit the small one's drift over the whole
                # union. That is how a gun's base became one island with 77%
                # of its 13%-of-the-model surface off-density.
                pair = (sa[4] * sa[1] + sb[4] * sb[1]) / max(sa[1] + sb[1], 1e-18)
                if su[4] > max(drift_limit, pair * give + 0.01):
                    return None, "drift"
                # Only true crumbs skip the box test; a sliver joined onto a
                # panel is exactly how an atlas fills up with L-shapes.
                if not crumb and su[2] > box_slack * (sa[2] + sb[2]):
                    return None, "box"
                if up_axis is not None:
                    cu = up_coherence(verts, uv, uniq, lf, up_axis)
                    parts = [up_coherence(verts, r[0], r[1], r[2], up_axis) for r in (ra, rb)]
                    parts = [c for c in parts if c is not None]
                    if cu is not None and parts and cu < 0.85 and cu < min(parts) - 0.05:
                        return None, "up"
                return su, None

            # Screen with LSCM alone. It is the least-shear flattening there
            # is, so a union it cannot get under the shear ceiling is refused
            # outright, as is one that tears or sprawls. Folds and texel-density
            # drift are another matter: those are what the planar and ARAP
            # candidates of the full search are for, so they get it.
            if flatten_fast is not None:
                fres = flatten_fast(union)
                _, why = judge(fres)
                if why in ("shear", "torn", "box"):
                    return "refused", None, None
            res = flatten(union)
            su, why = judge(res)
            if su is None:
                return "refused", None, None
            return "joined", union, (res, su)

        # Walk the candidates in order. Each step decides the next few still
        # eligible ones at once (on threads when the native kernels are
        # loaded), then applies them strictly in order: a pair whose island
        # an earlier pair of the batch has just taken is skipped, exactly as
        # the one-at-a-time loop would. So the joins do not depend on threads.
        batch_size = 2 * _parallel.workers() if _parallel.enabled() else 1
        pos, stop = 0, False
        while pos < len(order) and not stop:
            batch = []
            while pos < len(order) and len(batch) < batch_size:
                k = order[pos]
                pos += 1
                a, b = int(key[k] // n), int(key[k] % n)
                if a in used or b in used or locked[k]:
                    continue
                if (ikey(work[a][0]), ikey(work[b][0])) in refused:
                    continue
                batch.append(k)
            decided = _parallel.pmap(evaluate, batch, pool="candidates")
            for k, (verdict, union, payload) in zip(batch, decided):
                if time.time() - t0 > budget or stats["tried"] >= max_tries:
                    stop = True
                    break
                a, b = int(key[k] // n), int(key[k] % n)
                if a in used or b in used:
                    continue
                stats["tried"] += 1
                if verdict == "refused":
                    refused.add((ikey(work[a][0]), ikey(work[b][0])))
                    continue
                res, su = payload
                used.update((a, b))
                new_work.append((union, res))
                new_island.append(su)
                joined_round += 1
        if joined_round == 0:
            break
        keep = [i for i in range(len(work)) if i not in used]
        work = [work[i] for i in keep] + new_work
        island = [island[i] for i in keep] + new_island
        bad = global_bad()
        stats["rounds"] += 1
        if bad > line:
            work, island = snapshot
            stats["reverted_rounds"] += 1
            break
        stats["joined"] += joined_round
        if progress is not None:
            progress((rnd + 1) / rounds)
    stats["shear_share_after"] = global_bad()
    return work, stats
