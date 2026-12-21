"""Stage 2 - clean topology via field-adaptive isotropic remeshing.

Isotropic explicit remeshing (split/collapse/flip/smooth + reproject) turns the
dense marching-cubes shell into evenly-spaced, near-equilateral triangles. With
`adaptive=True` the target edge length is modulated by local curvature, so spikes,
claws and the head get more resolution while flat areas (belly, flanks) stay light
- the hallmark of good low-poly topology.

Because adaptive density makes the final face count hard to predict from a single
edge-length, we run a short calibration loop: estimate L from the area budget, then
rescale L by sqrt(actual/target) and remesh again. Two passes land within a few
percent of the requested budget on typical meshes.

Quad-dominant output is a separate remesh, not a post-process of this one: see
quadremesh.py (AutoRemesher). Pairing these triangles into quads - what the quads
option did until 2026-12-10 - left about half the vertices irregular.
"""
from __future__ import annotations
import numpy as np
import trimesh
import pymeshlab as ml


def _edge_len_for_faces(V, F, target_faces):
    area = float(trimesh.Trimesh(V, F, process=False).area)
    return float(np.sqrt(4.0 * area / (max(1, target_faces) * np.sqrt(3.0))))


UNDERSHOOT_TOLERANCE = 0.10   # accept a pass up to 10% UNDER the face budget


def isotropic_remesh(V, F, target_faces, adaptive=True, iters=5,
                     feature_deg=30.0, calibrate_passes=2, verbose=False,
                     smoothflag=True, reproject=True, checksurfdist=False,
                     maxsurfdist_pct=1.0, stop_on_overshoot=False,
                     undershoot_tolerance=UNDERSHOOT_TOLERANCE):
    """Remesh to ~target_faces. Each calibration pass remeshes the *same source*
    with a corrected edge length (n ~ 1/L^2), and we keep the pass closest to the
    budget so adaptive density can't make us drift. The edge length is internal:
    it is derived from target_faces and the surface area, and a calibration pass
    changes NOTHING else (same iterations, feature angle, smoothing, source).

    `undershoot_tolerance`: a pass landing at most this fraction UNDER the budget
    is accepted. Decimation cannot add faces, so an undershoot is the one case a
    calibration pass is still needed for - but a full re-remesh to close a small
    gap is expensive: a 1M-face target landed at 911k and the second pass (L
    0.00442 -> 0.00422, 1,009k faces) took 42 s of an 80 s stage, for identical
    fidelity (measured 2026-11-24; user-approved trade: "about 1M" over exact).

    For hard-surface models, set a low `feature_deg` (crease edges below this angle
    are kept sharp), `smoothflag=False` (don't round structural edges) and
    `reproject=True` with `checksurfdist=True` (stay glued to the original surface).

    `stop_on_overshoot`: stop calibrating as soon as a pass lands ABOVE the budget
    and let the caller's decimate_to_target take it the rest of the way. Measured
    2026-11-24 on the watertight shell (bush, tree, camp, warrior, houses; adaptive,
    feature_deg 30): the first pass always overshot (1.2x-10x), because crease edges
    above feature_deg are locked against collapse and set a density floor that
    ignores the target length - doubling L moved bush 102k -> 100k faces. So the
    recalibration pass re-ran the whole remesh on the dense shell (~half the stage)
    for nothing, AND made the result worse: its coarser output gave the decimator
    less detail to keep (warrior chamfer 0.98% -> 0.80%, tree 1.11 -> 0.98, every
    mesh equal or better, well-shaped triangles 72-87% -> 83-95%). Undershoot still
    recalibrates - decimation cannot add faces.
    """
    L = _edge_len_for_faces(V, F, target_faces)
    Vsrc, Fsrc = np.asarray(V, float), np.asarray(F, np.int64)
    best = None
    for p in range(1 + max(0, calibrate_passes)):
        ms = ml.MeshSet()
        ms.add_mesh(ml.Mesh(Vsrc, Fsrc))
        ms.meshing_isotropic_explicit_remeshing(
            iterations=int(iters), adaptive=bool(adaptive),
            targetlen=ml.PureValue(L), featuredeg=float(feature_deg),
            smoothflag=bool(smoothflag), reprojectflag=bool(reproject),
            checksurfdist=bool(checksurfdist),
            maxsurfdist=ml.PercentageValue(float(maxsurfdist_pct)))
        mm = ms.current_mesh()
        Vc, Fc = np.asarray(mm.vertex_matrix()), np.asarray(mm.face_matrix())
        n = len(Fc)
        if verbose:
            print(f"    remesh pass {p}: L={L:.5f} -> {n} faces")
        if n == 0:
            break
        err = abs(n - target_faces) / float(target_faces)
        if best is None or err < best[0]:
            best = (err, Vc, Fc)
        if err < 0.05 or p == calibrate_passes:
            break
        if n < target_faces and err <= undershoot_tolerance:
            if verbose:
                print(f"    remesh: {err:.1%} under budget, within tolerance (no recalibration)")
            break
        if stop_on_overshoot and n > target_faces:
            if verbose:
                print("    remesh: over budget, decimation finishes the job (no recalibration)")
            break
        L *= np.sqrt(n / float(target_faces))   # bigger edges -> fewer faces
    _, Vb, Fb = best
    return np.ascontiguousarray(Vb), np.ascontiguousarray(Fb.astype(np.int64))


# pymeshlab's quadric decimation keeps the LAST value of every parameter a call
# leaves out (static state inside MeshLab), not the documented default: after
# one weighted call (decimate_weighted), every later decimation in the same
# process weighted by garbage vertex quality -- classic Auto Retopo on asset 313
# went from Hausdorff 1.0% to 4.5% until the service restarted. Every call goes
# through quadric_collapse, which spells out all of them.
_QUADRIC_DEFAULTS = dict(targetperc=0.0, qualitythr=0.3, preserveboundary=False, boundaryweight=1.0,
                         preservenormal=False, preservetopology=False, optimalplacement=True,
                         planarquadric=False, planarweight=0.001, qualityweight=False, autoclean=True,
                         selected=False)


def quadric_collapse(ms, target_faces, **overrides):
    """meshing_decimation_quadric_edge_collapse on the current mesh of ``ms``
    with every parameter explicit (pymeshlab's defaults unless overridden)."""
    unknown = set(overrides) - set(_QUADRIC_DEFAULTS)
    if unknown:
        raise TypeError(f"quadric_collapse: unknown parameters {sorted(unknown)}")
    ms.meshing_decimation_quadric_edge_collapse(targetfacenum=int(target_faces),
                                                **{**_QUADRIC_DEFAULTS, **overrides})


def _split_nonmanifold_ms(ms):
    """Split -- never remove -- the non-manifold edges and vertices of the
    current mesh of a pymeshlab MeshSet. Only the vertex-splitting variants are
    attempted; we never fall through to the face-removing default."""
    for fn, variants in (
        ("meshing_repair_non_manifold_edges", ({"method": "Split Vertices"}, {"method": 1})),
        ("meshing_repair_non_manifold_vertices", ({},)),
    ):
        filt = getattr(ms, fn, None)
        if filt is None:
            continue
        for kwargs in variants:
            try:
                filt(**kwargs)
                break
            except Exception:
                continue


def split_nonmanifold(V, F):
    """(V, F) with every non-manifold edge and vertex split apart: two sheets
    that touch along an edge (quadric decimation makes a few) become two
    sheets that merely touch, so no face has to be dropped -- and no hole
    opened -- by a remesher that needs a manifold. Unchanged if already
    manifold."""
    V = np.asarray(V, float)
    F0 = np.array(F, np.int64)
    # Coincident triangles first: two copies of one triangle back to back (a
    # "fin" left where a thin part collapsed to nothing) enclose nothing, so
    # both go; a same-winding duplicate loses its extra copy.
    _, inv_k, cnt_k = np.unique(np.sort(F0, axis=1), axis=0, return_inverse=True, return_counts=True)
    if (cnt_k > 1).any():
        inv_k = inv_k.ravel()
        keep = np.ones(len(F0), bool)
        for k in np.flatnonzero(cnt_k > 1):
            fs = np.flatnonzero(inv_k == k)
            ref = F0[fs[0]]
            same = [f for f in fs if any(np.array_equal(np.roll(F0[f], s), ref) for s in range(3))]
            opp = [f for f in fs if f not in same]
            keep[fs] = False
            pairs = min(len(same), len(opp))      # back-to-back pairs cancel
            left = same[pairs:] or opp[pairs:]    # whatever is left: one copy
            if left:
                keep[left[0]] = True
        F0 = F0[keep]
    F0 = np.ascontiguousarray(F0)  # analysed: never modified
    F = F0.copy()                # written
    e = np.sort(np.concatenate([F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]]), axis=1)
    _, inv, counts = np.unique(e, axis=0, return_inverse=True, return_counts=True)
    bad = np.flatnonzero(counts > 2)
    if len(bad) == 0:
        return V, F0
    # (pymeshlab's "Split Vertices" left 1 of 2 such edges on asset 311's shell)
    nf = len(F)
    face_of = np.tile(np.arange(nf), 3)
    by_edge = {}
    for slot in np.flatnonzero(np.isin(inv.ravel(), bad)):
        by_edge.setdefault(int(inv.ravel()[slot]), []).append(int(face_of[slot]))
    links = set()     # face pairs joined through a non-manifold edge: one sheet each
    cut = set()       # (edge key, face) on a non-manifold edge
    verts = set()
    for k, faces in by_edge.items():
        a, b = (int(x) for x in np.sort(e[np.flatnonzero(inv.ravel() == k)[0]]))
        verts.update((a, b))
        fwd = [f for f in faces if any(F0[f][i] == a and F0[f][(i + 1) % 3] == b for i in range(3))]
        rev = [f for f in faces if f not in fwd]
        for f, g in zip(fwd, rev):
            links.add((min(f, g), max(f, g)))
        for f in faces:
            cut.add((a, b, f))
    vf = {}
    for f in range(nf):
        for v in F0[f]:
            if int(v) in verts:
                vf.setdefault(int(v), []).append(f)
    newV = [V]
    nxt = len(V)
    for v, faces in vf.items():
        parent = {f: f for f in faces}

        def find(x):
            while parent[x] != x:
                parent[x] = parent[parent[x]]
                x = parent[x]
            return x
        for i, f in enumerate(faces):
            for g in faces[i + 1:]:
                shared = set(map(int, F0[f])) & set(map(int, F0[g]))
                if len(shared) != 2:
                    continue
                a, b = sorted(shared)
                if (a, b, f) in cut or (a, b, g) in cut:
                    if (min(f, g), max(f, g)) not in links:
                        continue
                parent[find(f)] = find(g)
        groups = {}
        for f in faces:
            groups.setdefault(find(f), []).append(f)
        for gi, group in enumerate(groups.values()):
            if gi == 0:
                continue
            newV.append(V[v][None])
            for f in group:
                F[f][F0[f] == v] = nxt
            nxt += 1
    return np.vstack(newV), F


def pre_decimate(V, F, target_faces, verbose=False):
    """Fast, robust coarse decimation to make a huge input tractable for remeshing.

    A cheap quadric pass (no quality weighting / planar quadric) collapses a
    multi-hundred-k mesh to a working resolution in seconds, without the spikes that
    aggressive options produce on non-manifold triangle soup. Used as a front-end for
    large meshes; the real feature-aware work happens afterwards on the smaller mesh.
    """
    ms = ml.MeshSet()
    ms.add_mesh(ml.Mesh(np.asarray(V, float), np.asarray(F, np.int64)))
    quadric_collapse(ms, target_faces, qualitythr=0.3, preservenormal=True, optimalplacement=True,
                     autoclean=True)
    mm = ms.current_mesh()
    if verbose:
        print(f"    pre-decimate -> {mm.face_number()} faces")
    return np.ascontiguousarray(mm.vertex_matrix()), \
        np.ascontiguousarray(mm.face_matrix().astype(np.int64))


def decimate_to_target(V, F, target_faces, preserve_boundary=True):
    """Quadric edge-collapse decimation to an exact face budget.

    Adaptive remeshing nails edge flow but lands a little above the budget (it keeps
    a curvature-driven density floor on features). A single quality-quadric pass
    brings the count down to the exact target while preserving the silhouette; the
    subsequent projection/relax stage re-regularises the triangles.
    """
    ms = ml.MeshSet()
    ms.add_mesh(ml.Mesh(np.asarray(V, float), np.asarray(F, np.int64)))
    quadric_collapse(ms, target_faces,
                     qualitythr=0.5, preserveboundary=bool(preserve_boundary),
                     preservenormal=True, preservetopology=True, optimalplacement=True,
                     planarquadric=True, autoclean=True)
    # Topology preservation can get stuck far above the budget on fragmented
    # multi-component meshes (no more legal collapses). Retry without it; the
    # finalize stage cleans up any local non-manifoldness this introduces.
    if ms.current_mesh().face_number() > target_faces * 1.2:
        quadric_collapse(ms, target_faces,
                         qualitythr=0.5, preserveboundary=bool(preserve_boundary),
                         preservenormal=True, preservetopology=False, optimalplacement=True,
                         planarquadric=True, autoclean=True)
    mm = ms.current_mesh()
    return np.ascontiguousarray(mm.vertex_matrix()), \
        np.ascontiguousarray(mm.face_matrix().astype(np.int64))


def decimate_weighted(V, F, target_faces, weight, preserve_boundary=True):
    """Quadric edge-collapse to ``target_faces`` with a per-vertex importance
    ``weight`` that multiplies the collapse error (pymeshlab "Weighted
    Simplification"): weighted areas -- hands, a face -- keep more triangles.

    Quadric decimation is what makes a low poly look hand-made: each vertex
    goes where it best fits the surface around it (often slightly off it),
    flat panels become a few large triangles, and edges stay on sharp creases
    because collapsing across one costs a lot. Measured at the same budget
    against a remesher that puts every vertex ON the surface: asset 311 (a
    girl) chamfer 0.459 -> 0.406%, Hausdorff 1.21 -> 0.73%, normal error 11.5
    -> 8.2 degrees; a tractor (352) gets crisp boxes and round wheels."""
    q = np.asarray(weight, np.float64).reshape(-1)
    if len(q) != len(V):
        raise ValueError("decimate_weighted: one weight per vertex")
    ms = ml.MeshSet()
    ms.add_mesh(ml.Mesh(np.asarray(V, float), np.asarray(F, np.int64), v_scalar_array=q))
    common = dict(qualitythr=0.5, preserveboundary=bool(preserve_boundary),
                  preservenormal=True, optimalplacement=True, planarquadric=True, autoclean=True,
                  qualityweight=True)
    quadric_collapse(ms, target_faces, preservetopology=True, **common)
    if ms.current_mesh().face_number() > target_faces * 1.2:
        # topology preservation can get stuck on fragmented meshes (as in
        # decimate_to_target)
        quadric_collapse(ms, target_faces, preservetopology=False, **common)
    mm = ms.current_mesh()
    return np.ascontiguousarray(mm.vertex_matrix()), \
        np.ascontiguousarray(mm.face_matrix().astype(np.int64))


def decimate_part_budgets(V, F, target_faces, face_part, part_weight, vertex_weight=None,
                          preserve_boundary=True, min_part_faces=8):
    """Quadric decimation to ``target_faces`` with a face budget per part:
    each part gets its natural share (what plain weighted decimation gives it)
    times ``part_weight[label]`` (default 1), rescaled so the total stays on
    budget. ``face_part`` is a part label per face of (V, F).

    pymeshlab's weighted decimation cannot do this: it normalises the weights
    to their range, so a 2x and a 16x weight give the same result (measured
    on asset 353). Instead: decimate to a level where every part holds at
    least its budget, then decimate each part on its own (selected faces only:
    the target is then the selection's face count) down to it. Face labels
    ride along as face quality, which decimation keeps.

    Returns (V, F, {label: faces})."""
    face_part = np.asarray(face_part, np.int64).reshape(-1)
    if len(face_part) != len(F):
        raise ValueError("decimate_part_budgets: one part label per face")
    weights = {int(k): float(v) for k, v in (part_weight or {}).items()}
    common = dict(qualitythr=0.5, preserveboundary=bool(preserve_boundary), preservenormal=True,
                  optimalplacement=True, planarquadric=True, autoclean=True,
                  qualityweight=vertex_weight is not None)

    def decimated(target):
        kw = {"f_scalar_array": face_part.astype(np.float64)}
        if vertex_weight is not None:
            kw["v_scalar_array"] = np.asarray(vertex_weight, np.float64).reshape(-1)
        ms = ml.MeshSet()
        ms.add_mesh(ml.Mesh(np.asarray(V, float), np.asarray(F, np.int64), **kw))
        if target < len(F):
            quadric_collapse(ms, target, preservetopology=True, **common)
            if ms.current_mesh().face_number() > target * 1.2:
                quadric_collapse(ms, target, preservetopology=False, **common)
        return ms

    def labels_of(ms):
        return np.rint(ms.current_mesh().face_scalar_array()).astype(np.int64)

    parts = np.unique(face_part)
    ms = decimated(int(target_faces))
    natural = {int(p): int(n) for p, n in zip(*np.unique(labels_of(ms), return_counts=True))}
    raw = {int(p): natural.get(int(p), 0) * weights.get(int(p), 1.0) for p in parts}
    scale = float(target_faces) / max(sum(raw.values()), 1.0)
    budget = {p: (max(min_part_faces, int(round(r * scale))) if natural.get(p, 0) else 0) for p, r in raw.items()}
    # a level where every part holds at least its budget
    ratio = max((budget[p] / natural[p] for p in budget if natural.get(p, 0)), default=1.0)
    if ratio > 1.02:
        ms = decimated(min(len(F), int(np.ceil(target_faces * ratio * 1.05))))
    have = labels_of(ms)
    excess = {p: int((have == p).sum()) - budget[p] for p in budget}
    for p in sorted(budget, key=lambda q: -excess[q]):
        if int((labels_of(ms) == p).sum()) <= budget[p]:
            continue
        ms.compute_selection_by_condition_per_face(condselect=f"fq == {int(p)}")
        # Topology is always preserved here: the no-topology retry the global
        # passes use opened holes along part borders (tractor 352: 35 open
        # edges, Hausdorff 4.4%). A part that cannot shrink further stays a
        # little over its budget instead.
        quadric_collapse(ms, max(1, budget[p]), preservetopology=True, selected=True, **common)
        ms.set_selection_none()
    mm = ms.current_mesh()
    final = {int(p): int(n) for p, n in zip(*np.unique(labels_of(ms), return_counts=True))}
    return np.ascontiguousarray(mm.vertex_matrix()), \
        np.ascontiguousarray(mm.face_matrix().astype(np.int64)), final


def decimate_meshopt(V, F, target_faces, vertex_region=None, region_weight=None, options=0):
    """meshoptimizer simplification (autouv._native.simplify) to about
    ``target_faces``, with a face budget per region: each region (a label per
    VERTEX, e.g. a saved part) gets its natural share x region_weight[label],
    rescaled to the total. Same scheme as decimate_part_budgets, with
    meshoptimizer's vertex lock in place of pymeshlab's selection: lock every
    vertex outside one region and only that region loses faces.

    meshoptimizer keeps a subset of the vertices -- none moves -- which on
    hard-surface meshes gives flat panels a few long triangles and keeps box
    edges in place (the "Hard surface" style). Returns (V, F, {label: faces})
    with unused vertices dropped, or None without the native library."""
    from ..autouv import _native
    V = np.asarray(V, float)
    F = np.asarray(F, np.int64)
    out = _native.simplify(V, F, target_faces, options=options)
    if out is None:
        return None
    kept = out[0]
    per_region = None
    weights = {int(k): float(v) for k, v in (region_weight or {}).items()}
    if vertex_region is not None and any(w != 1.0 for w in weights.values()):
        R = np.asarray(vertex_region, np.int64).reshape(-1)

        def face_region(Fk):
            r = R[Fk]
            return np.where(r[:, 1] == r[:, 2], r[:, 1], r[:, 0])   # majority of the corners

        def counts(Fk):
            return {int(p): int(n) for p, n in zip(*np.unique(face_region(Fk), return_counts=True))}

        natural = counts(kept)
        raw = {p: n * weights.get(p, 1.0) for p, n in natural.items()}
        scale = float(target_faces) / max(sum(raw.values()), 1.0)
        budget = {p: max(8, int(round(r * scale))) for p, r in raw.items()}
        ratio = max(budget[p] / natural[p] for p in budget)
        if ratio > 1.02:
            kept = _native.simplify(V, F, min(len(F), int(np.ceil(target_faces * ratio * 1.05))), options=options)[0]
        have = counts(kept)
        for p in sorted(budget, key=lambda q: -(have.get(q, 0) - budget[q])):
            n_p = counts(kept).get(p, 0)
            if n_p <= budget[p]:
                continue
            kept = _native.simplify(V, kept, len(kept) - (n_p - budget[p]), options=options, lock=(R != p))[0]
        per_region = counts(kept)
    used = np.unique(kept)
    remap = np.full(len(V), -1, np.int64)
    remap[used] = np.arange(len(used))
    return np.ascontiguousarray(V[used]), np.ascontiguousarray(remap[kept]), per_region


def orient_patches(V, F, reference):
    """Face orientation for the smart density styles, in place of trimesh's
    fix_normals: split (V, F) into patches whose triangles are consistently
    wound with each other, and flip each patch whose area-weighted vote
    against the nearby normals of ``reference`` (the original mesh) says it
    faces inward. Returns F.

    fix_normals makes the winding globally consistent, but where simplification
    folded two touching sheets together (welded parts) no consistent winding
    exists, and it flips whole regions inside out: tractor 352 at 10k, Hard
    surface, came out with 1,516 triangles facing against the original (the
    hood side, the cab) -- with the patch vote, 6 triangles flipped back and
    nothing else touched. A patch's majority is robust where a single
    triangle's normal is not (long thin triangles, thin parts)."""
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components
    from scipy.spatial import cKDTree
    V = np.asarray(V, float)
    F = np.array(F, np.int64)
    nf = len(F)
    if nf == 0:
        return F
    d = np.concatenate([F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]])
    fid = np.tile(np.arange(nf), 3)
    key = np.sort(d, axis=1)
    order = np.lexsort((key[:, 1], key[:, 0]))
    key, d, fid = key[order], d[order], fid[order]
    eq = np.all(key[1:] == key[:-1], axis=1)
    # edges shared by exactly two faces
    pair = eq & ~np.r_[eq[1:], False] & ~np.r_[False, eq[:-1]]
    i = np.flatnonzero(pair)
    consistent = d[i, 0] == d[i + 1, 1]   # the neighbour runs the shared edge the other way
    a, b = fid[i][consistent], fid[i + 1][consistent]
    n, label = connected_components(coo_matrix((np.ones(len(a)), (a, b)), shape=(nf, nf)), directed=False)
    ref_V = np.asarray(reference.vertices, float)
    ref_F = np.asarray(reference.faces, np.int64)
    ref_n = np.cross(ref_V[ref_F[:, 1]] - ref_V[ref_F[:, 0]], ref_V[ref_F[:, 2]] - ref_V[ref_F[:, 0]])
    ref_n /= np.linalg.norm(ref_n, axis=1, keepdims=True) + 1e-30
    _, j = cKDTree(ref_V[ref_F].mean(axis=1)).query(V[F].mean(axis=1), workers=-1)
    fn = np.cross(V[F[:, 1]] - V[F[:, 0]], V[F[:, 2]] - V[F[:, 0]])   # |fn| = 2 x area
    vote = np.bincount(label, weights=np.einsum("ij,ij->i", fn, ref_n[j]), minlength=n)
    flip = (vote < 0)[label]
    F[flip] = F[flip][:, ::-1]
    return F


def close_surface(V, F, verbose=False):
    """Close a simplified surface into a watertight mesh, or return it as
    closed as it gets. Used by the simplify-then-close watertight route.

    finalize_watertight alone leaves non-manifold edges (a simplified tractor
    kept all 43). What closes it, measured on that tractor: the Repair tool's
    surgical pass (remove the faces on non-manifold edges, close holes), then
    finalize_watertight -- and when a pinched hole still closes into one
    non-manifold edge (it does, every round), drop the ring of faces around
    that edge and close again: 10 faces of 10,000 lost, watertight."""
    import trimesh as _tm
    from ..repair import run_repair
    from ...schemas import RepairOptions

    if _tm.Trimesh(np.asarray(V, float), np.asarray(F, np.int64), process=False).is_watertight:
        return np.asarray(V, float), np.asarray(F, np.int64)

    def nonmanifold(F):
        e = np.sort(np.concatenate([F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]]), axis=1)
        u, k = np.unique(e, axis=0, return_counts=True)
        return u[k > 2]

    out = run_repair(_tm.Trimesh(np.asarray(V, float), np.asarray(F, np.int64), process=False),
                     RepairOptions(method="remove", close_holes=True, max_hole_size=1000, weld=True,
                                   preserve_uv=False))[0]
    V, F = finalize_watertight(np.asarray(out.vertices), np.asarray(out.faces), verbose=verbose)
    for rings in (1, 2):
        bad = nonmanifold(F)
        if len(bad) == 0:
            break
        verts = np.unique(bad)
        for _ in range(rings - 1):
            verts = np.unique(F[np.isin(F, verts).any(axis=1)])
        V2, F2 = finalize_watertight(V, F[~np.isin(F, verts).any(axis=1)], verbose=verbose)
        if _tm.Trimesh(V2, F2, process=False).is_watertight or rings == 2:
            V, F = V2, F2
            break
    return V, F


def finalize_watertight(V, F, close_holes=1000, verbose=False):
    """Clean up after decimation + projection while preserving connectivity.

    The marching-cubes shell is watertight by construction, but two later stages can
    poke small holes in it: decimate_to_target drops `preservetopology` on stubborn
    fragmented meshes (which can leave a non-manifold edge/vertex), and projection can
    fold a tight concave crease (between fingers, say) into a local self-intersection.
    We seal those without shredding the shell:

      1. drop zero-area faces, weld coincident verts, remove orphans;
      2. if already closed -> done;
      3. *split* (never delete) non-manifold edges/vertices so every hole boundary
         becomes a clean manifold loop close_holes can identify. Splitting duplicates
         a vertex but keeps all faces, so - unlike face-removing non-manifold repair -
         it never cuts the thin bridges that hold a multi-part figure (warrior + weapon
         + shield) together as one shell;
      4. close holes by *adding* faces, escalating from refusing self-intersections to
         tolerating them (the crease case above only closes on the tolerant pass);
      5. trimesh fill_holes as a final fallback for anything pymeshlab left open.
    """
    import trimesh as _tm

    def _wrap(v, f):
        m = _tm.Trimesh(np.asarray(v, float), np.asarray(f, np.int64), process=False)
        m.update_faces(m.nondegenerate_faces())
        m.merge_vertices()
        m.remove_unreferenced_vertices()
        return m

    def _boundary_edges(m):
        try:
            _, counts = np.unique(m.edges_sorted, axis=0, return_counts=True)
            return int((counts == 1).sum())
        except Exception:
            return -1

    def _out(m):
        return np.ascontiguousarray(m.vertices), np.ascontiguousarray(m.faces.astype(np.int64))

    m = _wrap(V, F)
    if m.is_watertight:
        return _out(m)
    if verbose:
        print(f"    [finalize] {_boundary_edges(m)} boundary edges before sealing")

    ms = ml.MeshSet()
    ms.add_mesh(ml.Mesh(np.asarray(m.vertices, float), np.asarray(m.faces, np.int64)))

    # Split (do NOT remove) non-manifold elements so hole boundaries are clean loops.
    _split_nonmanifold_ms(ms)

    for selfintersection in (False, True):
        try:
            ms.meshing_close_holes(maxholesize=int(close_holes),
                                   selfintersection=selfintersection)
        except Exception:
            pass

    mm = ms.current_mesh()
    m = _wrap(mm.vertex_matrix(), mm.face_matrix())
    if not m.is_watertight:
        try:
            m.fill_holes()
            m.remove_unreferenced_vertices()
        except Exception:
            pass
    if verbose:
        remaining = _boundary_edges(m)
        print(f"    [finalize] watertight={m.is_watertight}"
              + ("" if m.is_watertight else f", {remaining} boundary edges remain"))
    return _out(m)


def clean_slivers(V, F, min_quality=0.02):
    """Drop degenerate / extreme-sliver faces and unreferenced vertices."""
    import trimesh as _tm
    m = _tm.Trimesh(np.asarray(V, float), np.asarray(F, np.int64), process=False)
    tri = m.triangles
    e0 = np.linalg.norm(tri[:, 1] - tri[:, 0], axis=1)
    e1 = np.linalg.norm(tri[:, 2] - tri[:, 1], axis=1)
    e2 = np.linalg.norm(tri[:, 0] - tri[:, 2], axis=1)
    longest = np.maximum.reduce([e0, e1, e2]) + 1e-12
    quality = (2.0 * m.area_faces) / (longest * longest)   # ~ height/base, 0 == degenerate
    keep = quality > min_quality
    m.update_faces(keep)
    m.remove_unreferenced_vertices()
    return np.ascontiguousarray(m.vertices), np.ascontiguousarray(m.faces.astype(np.int64))
