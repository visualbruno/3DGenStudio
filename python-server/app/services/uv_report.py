"""Report on a mesh's EXISTING UV atlas — the same picture and numbers Auto UV
shows for its own result, so the two can be compared side by side.

Nothing is unwrapped or changed: the mesh's TEXCOORD_0 is read as it is,
islands are found from it, and autouv's renderer and quality metrics are reused
unchanged (render.render_uv, metrics.layout_quality, param.distortion), so a
number here means exactly what the same number means after an Auto UV run.
"""
from __future__ import annotations

import os
import tempfile
from types import SimpleNamespace

import numpy as np
import trimesh
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components

from ..config import WORK_DIR
from .autouv import weld as _weld
from .autouv.metrics import layout_quality, signed_uv_area
from .autouv.param import count_flips, distortion
from .autouv.render import render_uv


def _mesh_uv(mesh: trimesh.Trimesh):
    uv = getattr(mesh.visual, "uv", None)
    if uv is None:
        return None
    uv = np.asarray(uv, dtype=np.float64)
    if uv.ndim != 2 or uv.shape != (len(mesh.vertices), 2) or not np.isfinite(uv).all():
        return None
    return uv


def _weld_ids(values: np.ndarray, scale: float) -> np.ndarray:
    """One id per row; rows equal within `scale` share it."""
    q = np.round(values / scale).astype(np.int64)
    _, ids = np.unique(q, axis=0, return_inverse=True)
    return ids.reshape(-1)


def _islands(faces: np.ndarray, pos_id: np.ndarray, uv_id: np.ndarray) -> np.ndarray:
    """UV island of every face: faces joined across an edge whose two ends have
    the same position AND the same UV on both sides (what a UV editor calls an
    island). Vertex indices alone are not enough — glTF also splits vertices on
    normal seams, which are not UV seams."""
    corner = np.stack([pos_id[faces], uv_id[faces]], axis=-1)            # (F,3,2)
    _, key = np.unique(corner.reshape(-1, 2), axis=0, return_inverse=True)
    key = key.reshape(-1, 3)
    a = key[:, [0, 1, 2]].reshape(-1)
    b = key[:, [1, 2, 0]].reshape(-1)
    edge = np.stack([np.minimum(a, b), np.maximum(a, b)], axis=1)
    owner = np.repeat(np.arange(len(faces)), 3)
    _, eid = np.unique(edge, axis=0, return_inverse=True)
    eid = eid.reshape(-1)
    # faces sharing an edge id are joined: link each face to its edge node
    n_f = len(faces)
    n_e = int(eid.max()) + 1 if len(eid) else 0
    g = coo_matrix((np.ones(len(eid)), (owner, n_f + eid)), shape=(n_f + n_e, n_f + n_e))
    _, labels = connected_components(g, directed=False)
    face_lab = labels[:n_f]
    _, compact = np.unique(face_lab, return_inverse=True)
    return compact.reshape(-1)


def _bbox_fill(uv: np.ndarray, faces: np.ndarray, face_chart: np.ndarray, n: int) -> float:
    """Share of the [0,1] square the island bounding boxes cover (Auto UV's
    `fill_ratio`; kept so both reports carry the same keys)."""
    tri = uv[faces]
    lo = np.full((n, 2), np.inf)
    hi = np.full((n, 2), -np.inf)
    np.minimum.at(lo, face_chart, tri.min(axis=1))
    np.maximum.at(hi, face_chart, tri.max(axis=1))
    return float(np.prod(np.clip(hi - lo, 0, None), axis=1).sum())


def run_uv_report(mesh: trimesh.Trimesh) -> tuple[dict, bytes | None]:
    """(stats, preview PNG). stats["has_uv"] is False when there is nothing to show."""
    uv = _mesh_uv(mesh)
    faces = np.asarray(mesh.faces, dtype=np.int64)
    verts = np.asarray(mesh.vertices, dtype=np.float64)
    if uv is None or not len(faces):
        return {"has_uv": False, "n_faces": int(len(faces))}, None

    # Measured the way Auto UV measures its own result, so the two read the
    # same on an Auto UV atlas:
    # * positions welded like Auto UV welds them (0.1 x median edge): a
    #   hairline crack the unwrap closed is not an island border here either
    #   (vertex positions alone split islands that share their UVs);
    # * DEGENERATE SLIVERS (two corners welded together: zero area) stay out
    #   of islands and metrics -- Auto UV puts them back after measuring;
    # * STACKED COPIES (a triangle repeating another one with the opposite
    #   winding -- both sides of a thin sheet, common in AI meshes) share their
    #   twin's UVs mirrored: that is not a flip, so they stay out of the flip
    #   count, the overlap and the distortion.
    pos_id = np.asarray(_weld.proximity_weld(verts, faces, tol_frac=0.1)[2]["label"], dtype=np.int64)
    uv_id = _weld_ids(uv, 1e-6)
    wf = pos_id[faces]
    sliver = (wf[:, 0] == wf[:, 1]) | (wf[:, 1] == wf[:, 2]) | (wf[:, 0] == wf[:, 2])
    solid = np.nonzero(~sliver)[0]
    if not len(solid):
        return {"has_uv": False, "n_faces": int(len(faces))}, None
    chart_of_solid = _islands(faces[solid], pos_id, uv_id)
    n_charts = int(chart_of_solid.max()) + 1
    face_chart = np.zeros(len(faces), dtype=np.int64)
    face_chart[solid] = chart_of_solid
    if sliver.any():
        # a sliver is drawn in the colour of an island at one of its corners
        chart_at = np.zeros(int(pos_id.max()) + 1, dtype=np.int64)
        chart_at[wf[solid].reshape(-1)] = np.repeat(chart_of_solid, 3)
        face_chart[sliver] = chart_at[wf[sliver, 0]]
    sa = signed_uv_area(uv, faces)
    key = np.sort(wf, axis=1)
    _, kinv, kcnt = np.unique(key, axis=0, return_inverse=True, return_counts=True)
    repeated = (kcnt[np.asarray(kinv).ravel()] > 1) & ~sliver
    copy = np.zeros(len(faces), dtype=bool)
    kept = np.zeros(len(faces), dtype=bool)

    # positions welded, so the seam metrics see a UV seam (not a normal split)
    src_positions = np.zeros((int(pos_id.max()) + 1, 3))
    src_positions[pos_id] = verts

    flips = 0
    angle_ds, area_ds, weights = [], [], []
    order = np.argsort(chart_of_solid, kind="stable")
    bounds = np.searchsorted(chart_of_solid[order], np.arange(n_charts + 1))
    for c in range(n_charts):
        fids = solid[order[bounds[c]:bounds[c + 1]]]
        # the island's orientation, from its triangles that repeat nothing
        base = fids[~repeated[fids]]
        ref = sa[base] if len(base) else sa[fids]
        sign = 1.0 if (ref > 0).sum() >= (ref < 0).sum() else -1.0
        mirrored = repeated[fids] & (sign * sa[fids] < 0)
        copy[fids[mirrored]] = True
        fids = fids[~mirrored]
        kept[fids] = True
        f = faces[fids]
        flips += count_flips(f, uv)                     # minority orientation per island
        a, d = distortion(verts, f, uv)
        e = verts[f]
        w = 0.5 * np.linalg.norm(np.cross(e[:, 1] - e[:, 0], e[:, 2] - e[:, 0]), axis=1).sum()
        angle_ds.append(a)
        area_ds.append(d)
        weights.append(w)
    weights = np.asarray(weights)
    if weights.sum() <= 0:
        weights = np.ones_like(weights)

    lo, hi = uv.min(axis=0), uv.max(axis=0)
    outside = (uv[faces].reshape(-1, 2) < -1e-4) | (uv[faces].reshape(-1, 2) > 1 + 1e-4)
    stats = {
        "has_uv": True,
        "source": "existing",
        "n_faces": int(len(faces)),
        "n_charts": n_charts,
        "fill_ratio": _bbox_fill(uv, faces, face_chart, n_charts),
        "flipped_triangles": int(flips),
        "mean_angle_distortion": float(np.average(angle_ds, weights=weights)),
        "mean_area_distortion": float(np.average(area_ds, weights=weights)),
        # tiling / UDIM-style atlases: the preview widens to show them
        "uv_bounds": [float(lo[0]), float(lo[1]), float(hi[0]), float(hi[1])],
        "faces_outside_unit": int(outside.reshape(-1, 3, 2).any(axis=(1, 2)).sum()),
        "stacked_copies": int(copy.sum()),
        "degenerate_slivers": int(sliver.sum()),
    }
    stats.update(layout_quality(verts, faces[kept], uv, pos_id, src_positions))
    # A tiling atlas (UVs well past [0,1]) repeats the texture on purpose:
    # summed UV area reads as "1600% coverage" and the overlap raster clamps
    # into the square, so neither number means anything there. Drop them
    # rather than show nonsense; a stray texel past the edge does not count.
    if stats["faces_outside_unit"] > 0.01 * len(faces):
        stats["tiled"] = True
        for k in ("uv_coverage", "overlap_share", "overlap_faces"):
            stats.pop(k, None)
    return stats, _render(uv, faces, face_chart, stats)


def _render(uv, faces, face_chart, stats) -> bytes | None:
    path = None
    try:
        fd, path = tempfile.mkstemp(suffix=".png", dir=str(WORK_DIR))
        os.close(fd)
        result = SimpleNamespace(uv=uv, faces=faces, face_chart=face_chart, stats=stats)
        render_uv(result, path, size=512, fit=True)
        with open(path, "rb") as f:
            return f.read()
    except Exception:  # noqa: BLE001 — the preview is best-effort, the stats still stand
        return None
    finally:
        if path and os.path.exists(path):
            try:
                os.remove(path)
            except OSError:
                pass
