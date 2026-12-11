"""Render a packed UV atlas to a PNG, in the style of the reference images:
coloured islands with a thin wireframe, on a square canvas with the [0,1] border.
"""
from __future__ import annotations

import numpy as np
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.collections import PolyCollection, LineCollection


def _chart_colors(n):
    rng = np.random.default_rng(7)
    cols = []
    for i in range(n):
        h = (i * 0.61803398875) % 1.0
        s = 0.45 + 0.2 * rng.random()
        v = 0.80 + 0.15 * rng.random()
        cols.append(_hsv(h, s, v))
    return cols


def _hsv(h, s, v):
    import colorsys
    return colorsys.hsv_to_rgb(h, s, v)


def render_uv(result, path, size=860, show_stats=True, fit=False):
    """`fit` widens the view past [0,1] when UVs leave it (an existing, tiled
    atlas); Auto UV output always sits inside, so it keeps the fixed frame."""
    uv = result.uv
    faces = result.faces
    fc = result.face_chart
    n_charts = int(fc.max()) + 1
    colors = _chart_colors(n_charts)

    fig = plt.figure(figsize=(size / 100, size / 100), dpi=100)
    ax = fig.add_axes([0, 0, 1, 1])
    lo, hi = np.zeros(2), np.ones(2)
    if fit and len(uv):
        lo = np.minimum(lo, uv.min(axis=0))
        hi = np.maximum(hi, uv.max(axis=0))
    span = float((hi - lo).max())
    pad = 0.02 * span
    mid = 0.5 * (lo + hi)
    ax.set_xlim(mid[0] - 0.5 * span - pad, mid[0] + 0.5 * span + pad)
    ax.set_ylim(mid[1] - 0.5 * span - pad, mid[1] + 0.5 * span + pad)
    ax.set_aspect("equal")
    ax.axis("off")
    ax.set_facecolor("#3b3b3b")
    fig.patch.set_facecolor("#3b3b3b")

    # filled triangles coloured per chart
    tri = uv[faces]                                   # (F,3,2)
    poly = PolyCollection(tri, facecolors=[colors[c] for c in fc],
                          edgecolors="none", alpha=0.85, linewidths=0)
    ax.add_collection(poly)

    # wireframe
    segs = tri[:, [0, 1, 1, 2, 2, 0]].reshape(-1, 2, 2)
    lc =LineCollection(segs, colors="#101010", linewidths=0.35, alpha=0.7)
    ax.add_collection(lc)

    # unit-square border
    ax.add_collection(LineCollection(
        [[(0, 0), (1, 0)], [(1, 0), (1, 1)], [(1, 1), (0, 1)], [(0, 1), (0, 0)]],
        colors="#888888", linewidths=1.0))

    if show_stats:
        s = result.stats
        # coverage = texture the triangles really cover; fill_ratio counts
        # island bounding boxes and reads far higher. A tiling atlas (UV
        # report on an existing mesh) has neither coverage nor overlap.
        tiled = s.get("tiled", False)
        cov = "tiles" if tiled else f"{s.get('uv_coverage', s.get('fill_ratio', 0.0)):.1%}"
        ovl = "n/a" if tiled else f"{s.get('overlap_share', 0.0):.1%}"
        txt = (f"charts: {s['n_charts']}   faces: {s['n_faces']}\n"
               f"coverage: {cov}   "
               f"flips: {s['flipped_triangles']}   "
               f"overlap: {ovl}\n"
               f"angle dist: {s['mean_angle_distortion']:.3f}   "
               f"area dist: {s['mean_area_distortion']:.3f}")
        # data coords keep Auto UV's frame pixel-identical; a widened view pins
        # the box to the same corner of the axes instead
        at = dict(x=0.034, y=0.966, transform=ax.transAxes) if fit else dict(x=0.015, y=0.985)
        ax.text(s=txt, **at, va="top", ha="left", fontsize=9,
                family="monospace", color="#f0f0f0",
                bbox=dict(boxstyle="round,pad=0.4", fc="#000000aa", ec="none"))

    fig.savefig(path, facecolor=fig.get_facecolor())
    plt.close(fig)
    return path
