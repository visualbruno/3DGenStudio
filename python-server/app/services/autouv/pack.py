"""Atlas packing.

Two packers:

* :func:`pack_shapes` (the default) packs the islands by their real outline.
  Each island is rasterised to a bitmap, and islands are placed largest first
  at the lowest, left-most spot where the bitmap clears everything already
  placed (an FFT correlation finds every clear spot at once), trying four
  90-degree turns. A binary search finds the largest scale at which every
  island still fits. Islands nest into each other's notches, so on the
  irregular islands of AI meshes the texture they really cover goes from ~50%
  to ~60-65%, and every island gets ~10-15% more texels per unit.
* :func:`pack_boxes`, a *skyline* (bottom-left) bin packer of the islands'
  padded bounding boxes. Fast, and the fallback for very many islands. Its
  boxes cover 80-90% of the square, but the triangles inside them only ~50%.

Both keep one texel density for every island (the one set in
:mod:`postprocess`), except ``fill_space``, which lets the smaller islands
take more texels than the biggest ones where that fills the gaps.

Padding is expressed in texels for a target resolution -- this is what prevents
mip/bilinear bleed between islands at low texture resolutions.
"""
from __future__ import annotations

import bisect

import numpy as np
from scipy import fft as _fft
from scipy.ndimage import binary_erosion, maximum_filter

from . import _native


def _skyline_pack(boxes, bin_w, rotate=True):
    """Place [w, h] boxes (already padded). Returns placements, used_w, used_h.

    placements[i] = (x, y, rotated). Skyline = segments [x, top_y, width]
    left to right, adjacent tops always differing.

    Each box goes where its top lands lowest (leftmost on ties) among every
    start segment and both turns. All starts are scored at once with numpy: a
    span starting at segment s covers s..j, j the first segment where the
    running width reaches the box width (to 1e-12), and rests on their highest
    top (a sparse-table range maximum). A truck's 1,600 islands x 10 bin
    widths were ~24 million scalar Python calls here.
    """
    order = sorted(range(len(boxes)), key=lambda b: (-boxes[b][2], -boxes[b][1]))
    # C++ port of exactly this function (native/autouv/src/pack.cpp)
    native = _native.skyline([(b[1], b[2]) for b in boxes], order, bin_w, rotate)
    if native is not None:
        return native
    sx = [0.0]          # segment starts, tops, widths (parallel lists)
    sy = [0.0]
    sw = [bin_w]
    placements = {}

    def add_at(x, y, w, h):
        """Insert a box of width w at x and raise the skyline to y + h."""
        new_top = y + h
        x_end = x + w
        m = len(sx)
        # overlapped segments are one contiguous run a..b
        a = bisect.bisect_right(sx, x) - 1
        while a > 0 and sx[a] + sw[a] > x + 1e-12:
            a -= 1
        while a < m and sx[a] + sw[a] <= x + 1e-12:
            a += 1
        b = a
        while b + 1 < m and sx[b + 1] < x_end - 1e-12:
            b += 1
        mid_x, mid_y, mid_w = [], [], []
        if sx[a] < x - 1e-12:                            # left remainder
            mid_x.append(sx[a]); mid_y.append(sy[a]); mid_w.append(x - sx[a])
        mid_x.append(x); mid_y.append(new_top); mid_w.append(w)
        b_end = sx[b] + sw[b]
        if b_end > x_end + 1e-12:                         # right remainder
            mid_x.append(x_end); mid_y.append(sy[b]); mid_w.append(b_end - x_end)
        # merge equal tops; only the new piece and its neighbours can match
        lo, hi = max(a - 1, 0), min(b + 2, m)
        wx = sx[lo:a] + mid_x + sx[b + 1:hi]
        wy = sy[lo:a] + mid_y + sy[b + 1:hi]
        ww = sw[lo:a] + mid_w + sw[b + 1:hi]
        mx, my, mw = [wx[0]], [wy[0]], [ww[0]]
        for i in range(1, len(wx)):
            if abs(wy[i] - my[-1]) < 1e-12:
                mw[-1] += ww[i]
            else:
                mx.append(wx[i]); my.append(wy[i]); mw.append(ww[i])
        sx[lo:hi] = mx
        sy[lo:hi] = my
        sw[lo:hi] = mw

    used_w = used_h = 0.0
    for bi in order:
        _, w, h, _ = boxes[bi]
        xs = np.array(sx)
        ys = np.array(sy)
        cum = np.concatenate([[0.0], np.cumsum(sw)])
        m = len(xs)
        starts = np.arange(m)
        # sparse table: table[k][i] = max(ys[i : i + 2**k])
        table = [ys]
        while (1 << len(table)) <= m:
            prev, half = table[-1], 1 << (len(table) - 1)
            table.append(np.maximum(prev[:-half], prev[half:]))
        best = None  # (top_y, x, rotated, w, h, y)
        for rot, (cw, ch) in enumerate(((w, h), (h, w)) if rotate else ((w, h),)):
            k = np.searchsorted(cum, cum[:-1] + cw - 1e-12, side="left")
            ok = (xs + cw <= bin_w + 1e-9) & (k <= m)
            if not ok.any():
                continue
            s0 = starts[ok]
            j = k[ok] - 1                                 # last covered segment
            n_cov = j - s0 + 1
            # a zero-width box (a degenerate island) covers no segment and,
            # as in the scalar countdown, rests at height 0
            y = np.zeros(len(s0))
            lvl = np.zeros(len(s0), dtype=np.int64)
            pos = n_cov > 0
            lvl[pos] = np.floor(np.log2(n_cov[pos])).astype(np.int64)
            for q in np.unique(lvl[pos]):
                sel = pos & (lvl == q)
                t = table[q]
                y[sel] = np.maximum(t[s0[sel]], t[j[sel] - (1 << q) + 1])
            top = y + ch
            i = int(np.argmin(top))                       # first = leftmost
            key = (float(top[i]), float(xs[s0[i]]))
            if best is None or key < (best[0], best[1]):
                best = (key[0], key[1], rot, cw, ch, float(y[i]))
        if best is None:                              # forced overflow (rare)
            x, y0 = 0.0, max(sy, default=0.0)
            cw, ch, rot = w, h, 0
            add_at(x, y0, cw, ch)
        else:
            _, x, rot, cw, ch, y0 = best
            add_at(x, y0, cw, ch)
        placements[bi] = (x, y0, bool(rot))
        used_w = max(used_w, x + cw)
        used_h = max(used_h, y0 + ch)
    return placements, used_w, used_h


# Bin widths tried, as multiples of the square-root-of-area guess. One width is
# a gamble: with a handful of large islands the skyline can leave a whole
# column empty at one width and fill it at the next.
_WIDTHS = (0.70, 0.78, 0.86, 0.93, 1.0, 1.08, 1.17, 1.27, 1.4, 1.6)


def _best_layout(sizes, pad, rotate=True):
    """Pack padded boxes at several bin widths; keep the one that scales largest."""
    boxes = [[i, w + pad, h + pad, None] for i, (w, h) in enumerate(sizes)]
    total = sum(b[1] * b[2] for b in boxes)
    widest = max(b[1] for b in boxes)
    guess = np.sqrt(total / 0.85)
    best = None
    for k in _WIDTHS:
        bin_w = max(guess * k, widest)
        placements, used_w, used_h = _skyline_pack(boxes, bin_w, rotate)
        side = max(used_w, used_h, 1e-12)
        if best is None or side < best[0]:
            best = (side, placements)
    return best


def pack_boxes(islands, resolution=1024, padding_texels=4, rotate=True):
    """Pack a list of (V,2) islands into ``[0,1]^2``.

    Returns ``(packed_islands, fill_ratio)`` where ``fill_ratio`` is the share of
    the unit square covered by island bounding boxes.

    Padding is asked for in *texels of the final atlas*, but the islands are in
    model units until the very last rescale, so it has to be converted with a
    scale that is only known once packing is done. The old code added it in
    texel-fraction units straight onto model-unit boxes, which made the real
    gap depend on the model's size: 0.7 texels instead of 4 on a typical
    asset, touching islands on a large one, 48 texels on a tiny one. The scale
    is estimated, the layout made, and the estimate refined -- the gap then
    lands within a few percent of the request.

    ``rotate=False`` keeps every island's orientation (needed when islands
    were turned so world-up points up the texture).
    """
    mins, sizes = [], []
    for uv in islands:
        mn = uv.min(axis=0)
        ext = uv.max(axis=0) - mn
        mins.append(mn)
        sizes.append((float(ext[0]), float(ext[1])))

    pad_uv = padding_texels / float(resolution)    # wanted gap, final UV units
    side, placements = _best_layout(sizes, 0.0, rotate)
    pad = 0.0
    for _ in range(3):
        scale = 1.0 / side
        pad = pad_uv / scale                       # the same gap in island units
        side, placements = _best_layout(sizes, pad, rotate)
        # the padded layout is bigger, so the real scale is smaller: refine
    scale = 1.0 / side

    packed = [None] * len(islands)
    used = 0.0
    for bi, uv in enumerate(islands):
        w, h = sizes[bi]
        ox, oy, rot = placements[bi]
        uv = uv - mins[bi]
        if rot:                                    # rotate 90 degrees
            uv = np.column_stack((uv[:, 1], w - uv[:, 0]))
        uv = uv * scale
        uv[:, 0] += (ox + pad * 0.5) * scale
        uv[:, 1] += (oy + pad * 0.5) * scale
        packed[bi] = uv
        used += (w * scale) * (h * scale)

    return packed, float(used)


# ---- shape packing ---------------------------------------------------------------------

# Search grid (px). The layout is searched on this grid whatever the atlas
# resolution: on the car (15869) 512 packed as tightly as 1024 at a quarter of
# the cost, 256 lost 1-2 points of coverage.
_SEARCH = 512
# Past this many islands the box packer is used. In Python the shape search
# costs an FFT per island and turn, so it stops at 400; the C++ placement
# (autouv._native) packs a fragmented 100k-face truck's 1,648 islands in ~5 s
# for 54% coverage instead of the boxes' 38%, so with it the limit is higher.
_MAX_SHAPE_ISLANDS = 400
_MAX_SHAPE_ISLANDS_NATIVE = 3000
# fill_space is skipped past this many islands: every grown island is a binary
# search of whole packings (the truck: 29 s for half a point of coverage).
_MAX_FILL_ISLANDS = 400


def _max_shape_islands():
    return _MAX_SHAPE_ISLANDS_NATIVE if _native.available() else _MAX_SHAPE_ISLANDS
# fill_space: an island may get at most this many times the uniform scale.
_FILL_CAP = 2.0
# fill_space: at most this many of the biggest islands are frozen in turn (one
# binary search each) while the rest grow -- only islands holding at least
# _FILL_SHARE of the area: freezing a small one buys nothing measurable.
_FILL_LEVELS = 4
_FILL_SHARE = 0.05
# fill_space, second pass: islands holding at least this share of the area
# (at most _GROW_ISLANDS of them, the biggest) then grow one at a time.
_GROW_SHARE = 0.01
_GROW_ISLANDS = 6


def _rot90(uv, k):
    """Turn (V,2) points k quarter turns counter-clockwise (exact; never a mirror)."""
    for _ in range(k % 4):
        uv = np.column_stack((-uv[:, 1], uv[:, 0]))
    return uv


def _raster(p, edges):
    """Conservative bitmap of an island: rows = v, cols = u, pixel j covers [j, j+1).

    The inside is filled by the nonzero winding rule over the boundary edges
    (scanline crossings at pixel centres, then a running sum along each row),
    so holes stay open and folded or mirrored islands still fill. The boundary
    itself is stamped every half pixel, so slivers thinner than a pixel and
    the pixels an edge only grazes are covered too.
    """
    w = int(np.floor(p[:, 0].max())) + 1
    h = int(np.floor(p[:, 1].max())) + 1
    m = np.zeros((h, w), bool)
    a, b = p[edges[:, 0]], p[edges[:, 1]]
    d = b - a

    n = np.ceil(np.hypot(d[:, 0], d[:, 1]) / 0.5).astype(np.int64) + 1
    seg = np.repeat(np.arange(len(edges)), n)
    first = np.repeat(np.cumsum(n) - n, n)
    t = (np.arange(n.sum()) - first) / np.repeat(np.maximum(n - 1, 1), n)
    pts = a[seg] + d[seg] * t[:, None]
    m[np.clip(pts[:, 1].astype(np.int64), 0, h - 1),
      np.clip(pts[:, 0].astype(np.int64), 0, w - 1)] = True

    # rows r whose centre r + 0.5 lies in [min y, max y) of the edge
    y_lo = np.minimum(a[:, 1], b[:, 1])
    y_hi = np.maximum(a[:, 1], b[:, 1])
    r0 = np.ceil(y_lo - 0.5).astype(np.int64)
    cnt = np.maximum(np.ceil(y_hi - 0.5).astype(np.int64) - r0, 0)
    if cnt.sum():
        e = np.repeat(np.arange(len(edges)), cnt)
        rows = np.repeat(r0, cnt) + (np.arange(cnt.sum()) - np.repeat(np.cumsum(cnt) - cnt, cnt))
        yc = rows + 0.5
        x = a[e, 0] + (yc - a[e, 1]) * d[e, 0] / d[e, 1]
        cols = np.clip(np.ceil(x - 0.5).astype(np.int64), 0, w)
        winding = np.zeros((h, w + 1), np.int32)
        np.add.at(winding, (np.clip(rows, 0, h - 1), cols), np.where(d[e, 1] > 0, 1, -1))
        m |= np.cumsum(winding, axis=1)[:, :w] != 0
    return m


class _Shape:
    """One island ready to be rasterised at any scale and quarter turn."""

    def __init__(self, uv, faces):
        uv = np.asarray(uv, dtype=np.float64)
        faces = np.asarray(faces, dtype=np.int64).reshape(-1, 3)
        e = np.concatenate((faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]))
        key = np.minimum(e[:, 0], e[:, 1]) * (len(uv) + 1) + np.maximum(e[:, 0], e[:, 1])
        _, inv, cnt = np.unique(key, return_inverse=True, return_counts=True)
        edges = e[cnt[inv.reshape(-1)] == 1]
        # no boundary (a closed piece): every edge, the interior ones cancel out
        self.edges = edges if len(edges) else e
        c = uv - uv.mean(axis=0)
        self.turns = [_rot90(c, k) for k in range(4)]
        # A long island (a staff's shaft, a spear, a belt) also gets the two
        # diagonals. At one texel density, an island that already spans the
        # atlas caps the scale of EVERY island; laid corner to corner it is
        # allowed ~1.2x more length. Placement prefers the lowest top edge, so a
        # diagonal is only chosen once the straight turns no longer fit.
        ext = np.ptp(c, axis=0)
        self.long = bool(ext.min() > 0 and ext.max() / ext.min() >= _DIAG_ASPECT)
        self.diagonal = False          # switched on by pack_shapes when it can help
        if self.long:
            r = np.sqrt(0.5)
            for rot in (np.array([[r, -r], [r, r]]), np.array([[r, r], [-r, r]])):
                self.turns.append(c @ rot.T)
        e1 = uv[faces[:, 1]] - uv[faces[:, 0]]
        e2 = uv[faces[:, 2]] - uv[faces[:, 0]]
        self.area = float(np.abs(e1[:, 0] * e2[:, 1] - e1[:, 1] * e2[:, 0]).sum() / 2)

    def mask(self, k, scale):
        p = self.turns[k]
        p = (p - p.min(axis=0)) * scale
        return p, _raster(p, self.edges)


# islands at least this elongated (bounding box, as laid out) may go diagonal
_DIAG_ASPECT = 3.0
# ...and only when its straight length already spans this share of the atlas
_DIAG_SPAN = 0.8

# An island whose outline has at most this many grid pixels is tested by
# shifting the occupancy under each outline pixel (~20 us each) instead of an
# FFT correlation (~3 transforms of the whole grid).
_DIRECT_PIXELS = 300


def _first_free(free):
    """Lowest row, then left-most column, of a True cell; None if none."""
    rows = np.flatnonzero(free.any(axis=1))
    if not len(rows):
        return None
    y = int(rows[0])
    return y, int(np.argmax(free[y]))


def _attempt(shapes, scales, order, turns, n, pad):
    """Place every island (bottom-left) on an n x n grid, or None if one does not fit.

    Returns per-island grid coordinates. ``pad`` grid pixels are kept clear
    around each placed island (a square dilation, so the gap holds diagonally).

    A position is free when the island's bitmap misses the occupancy there.
    Small islands test only their outline pixels: islands are placed biggest
    first, so nothing already placed can sit wholly inside a later island
    without crossing its outline -- and the chosen spot is checked with the
    whole bitmap anyway, falling back to the FFT if that ever fails.
    """
    if _native.available():
        # C++ (native/autouv/src/pack.cpp) places the whole attempt: the
        # bitmaps depend only on the scale, so they are all made first, and
        # the same first-free-spot rule runs on bit-packed rows -- exact, so
        # the layout is the one this function would build.
        per_island = []
        for i in order:
            ks = list(turns) + ([4, 5] if shapes[i].diagonal else [])
            masks = [shapes[i].mask(k, scales[i]) for k in ks]
            masks = [(p, m) for p, m in masks if m.shape[0] <= n and m.shape[1] <= n]
            if not masks:
                return None
            per_island.append(masks)
        spots = _native.place([[m for _, m in masks] for masks in per_island], n, pad)
        if spots is None:
            return None
        placed = [None] * len(shapes)
        for i, masks, (t, y, x) in zip(order, per_island, spots):
            placed[i] = masks[t][0] + (x, y)
        return placed
    occ = np.zeros((n, n), dtype=bool)
    placed = [None] * len(shapes)
    for i in order:
        best = None
        ks = list(turns) + ([4, 5] if shapes[i].diagonal else [])
        masks = [shapes[i].mask(k, scales[i]) for k in ks]
        masks = [(p, m) for p, m in masks if m.shape[0] <= n and m.shape[1] <= n]
        if not masks:
            return None
        occ_f = {}                      # occupancy transform per FFT size
        for p, m in masks:
            h, w = m.shape
            spot = None
            edge = m & ~binary_erosion(m)
            if edge.sum() <= _DIRECT_PIXELS:
                blocked = np.zeros((n - h + 1, n - w + 1), dtype=bool)
                for dy, dx in np.argwhere(edge):
                    blocked |= occ[dy:dy + n - h + 1, dx:dx + n - w + 1]
                spot = _first_free(~blocked)
                if spot is not None and (occ[spot[0]:spot[0] + h, spot[1]:spot[1] + w] & m).any():
                    spot = "fft"
            if spot is None and edge.sum() <= _DIRECT_PIXELS:
                continue
            if spot is None or spot == "fft":
                # correlation of the occupancy with the bitmap; the occupancy
                # transform is shared by turns of the same size. float64:
                # float32 FFT noise on big islands can reach the 0.5 cut.
                size = (_fft.next_fast_len(n + h - 1, real=True), _fft.next_fast_len(n + w - 1, real=True))
                if size not in occ_f:
                    occ_f[size] = _fft.rfft2(occ.astype(np.float64), s=size, workers=-1)
                m_f = _fft.rfft2(m[::-1, ::-1].astype(np.float64), s=size, workers=-1)
                hits = _fft.irfft2(occ_f[size] * m_f, s=size, workers=-1)[h - 1:n, w - 1:n]
                spot = _first_free(hits < 0.5)
                if spot is None:
                    continue
            y, x = spot
            key = (y + h, x)
            if best is None or key < best[0]:
                best = (key, y, x, p, m)
        if best is None:
            return None
        _, y, x, p, m = best
        grown = maximum_filter(np.pad(m, pad), size=2 * pad + 1) if pad else m
        y0, x0 = y - pad, x - pad
        ys, xs = max(y0, 0), max(x0, 0)
        ye, xe = min(y0 + grown.shape[0], n), min(x0 + grown.shape[1], n)
        occ[ys:ye, xs:xe] |= grown[ys - y0:ye - y0, xs - x0:xe - x0]
        placed[i] = p + (x, y)
    return placed


def _order(shapes, weights):
    areas = np.array([sh.area for sh in shapes]) * np.asarray(weights) ** 2
    return list(np.argsort(-areas, kind="stable"))


def _search_scale(shapes, weights, turns, n, pad, lo_hint, tol=1.01):
    """Largest common scale (grid px per island unit) at which everything fits.

    Every probe is a whole packing, so the bracket is kept tight: it starts
    at the box packer's scale (fits, nearly always) and 1.3x that (shape
    packing measured 1.05-1.2x), widening only if the top fits too. The
    probe at the bottom is made only if nothing above it fits.
    """
    weights = np.asarray(weights, dtype=np.float64)
    order = _order(shapes, weights)
    total = sum(sh.area * w * w for sh, w in zip(shapes, weights))
    bound = n / np.sqrt(max(total, 1e-30))     # 100% coverage: never reached
    lo = min(lo_hint, bound * 0.99) if lo_hint else bound * 0.5
    best = None                                # placement at lo, once known
    hi = min(lo * 1.3, bound)
    r = _attempt(shapes, hi * weights, order, turns, n, pad)
    while r is not None:
        lo, best = hi, r
        if hi >= bound * 0.999:
            return lo, best
        hi = min(hi * 1.3, bound)
        r = _attempt(shapes, hi * weights, order, turns, n, pad)
    while hi / lo > tol:
        mid = np.sqrt(lo * hi)
        r = _attempt(shapes, mid * weights, order, turns, n, pad)
        if r is None:
            hi = mid
        else:
            lo, best = mid, r
    tries = 0
    while best is None:
        best = _attempt(shapes, lo * weights, order, turns, n, pad)
        if best is None:
            lo *= 0.9
            tries += 1
            if tries > 40:
                return None
    return lo, best


def _fill_space(shapes, s0, placed, turns, n, pad):
    """Let smaller islands take more texels while everything still fits.

    The biggest island is frozen at the uniform scale and all the others grow
    together as far as they fit; then the next biggest is frozen at what it
    reached and the rest grow on, and so on. Last, the mid-sized islands try
    to grow one at a time. Returns (weights, placement).
    """
    count = len(shapes)
    weights = np.ones(count)
    frozen = np.zeros(count, bool)
    grow = 1.0
    areas = np.array([sh.area for sh in shapes])
    order = _order(shapes, weights)
    leads = [i for i in order[:count - 1] if areas[i] >= _FILL_SHARE * areas.sum()]
    for lead in (leads or order[:1])[:_FILL_LEVELS]:
        frozen[lead] = True
        lo, hi = grow, _FILL_CAP
        while hi / lo > 1.03:
            mid = np.sqrt(lo * hi)
            trial = np.where(frozen, weights, mid)
            r = _attempt(shapes, s0 * trial, _order(shapes, trial), turns, n, pad)
            if r is None:
                hi = mid
            else:
                lo, placed = mid, r
        weights = np.where(frozen, weights, lo)
        grow = lo
    # Then each island on its own, smallest first: a notch next to one island
    # rarely suits the others (the car's wheels grew 1.04-1.38x, each its own).
    growers = [i for i in order if areas[i] >= _GROW_SHARE * areas.sum()][:_GROW_ISLANDS]
    for step in (1.15, 1.05):
        for i in growers[::-1]:
            while weights[i] * step <= _FILL_CAP:
                trial = weights.copy()
                trial[i] *= step
                r = _attempt(shapes, s0 * trial, _order(shapes, trial), turns, n, pad)
                if r is None:
                    break
                weights, placed = trial, r
    return weights, placed


def pack_shapes(islands, faces, resolution=1024, padding_texels=4, rotate=True,
                fill_space=False, lo_hint=None, diagonal=False):
    """Pack islands by their outline. Returns (packed, scales, n_diagonal) or None.

    ``scales[i]`` is island i's final UV units per island unit (all equal
    unless ``fill_space``). ``lo_hint`` is a scale, in the same units, known to
    fit roughly (the box packer's): it starts the search. ``diagonal`` lets a
    long island that spans the atlas lie at 45 degrees (``n_diagonal`` says how
    many did); off, every island stays axis-aligned.
    """
    n = int(min(_SEARCH, resolution))
    cell = resolution / float(n)                       # texels per grid pixel
    # +1: the bitmaps are conservative but the grid snaps positions to cells
    pad = int(np.ceil(padding_texels / cell)) + 1 if padding_texels > 0 else 0
    shapes = [_Shape(uv, f) for uv, f in zip(islands, faces)]
    turns = (0, 1, 2, 3) if rotate else (0,)
    found = _search_scale(shapes, np.ones(len(shapes)), turns, n, pad,
                          lo_hint * n if lo_hint else None)
    if found is None:
        return None
    # Diagonals only where they can pay: a long island whose straight length
    # already spans most of the atlas caps every island's scale. Offered to
    # every island they cost coverage (a greedy early diagonal crowds the rest
    # out: anime girl 53.3% -> 51.6%), so pack straight first and keep the
    # diagonal layout only if it scales higher.
    if diagonal and len(turns) > 1:
        s0 = found[0]
        spans = [sh for sh in shapes
                 if sh.long and np.ptp(sh.turns[0], axis=0).max() * s0 >= _DIAG_SPAN * n]
        if spans:
            for sh in spans:
                sh.diagonal = True
            tilted = _search_scale(shapes, np.ones(len(shapes)), turns, n, pad, s0)
            if tilted is not None and tilted[0] > s0 * 1.02:
                found = tilted
            else:
                for sh in spans:
                    sh.diagonal = False
    s0, placed = found
    weights = np.ones(len(shapes))
    if fill_space and 1 < len(shapes) <= _MAX_FILL_ISLANDS:
        weights, placed = _fill_space(shapes, s0, placed, turns, n, pad)

    # Fit the layout to the square, leaving half a gap at the borders.
    margin = 0.5 * padding_texels / float(resolution)
    allp = np.concatenate(placed)
    lo = allp.min(axis=0)
    f = (1.0 - 2.0 * margin) / max(float((allp.max(axis=0) - lo).max()), 1e-12)
    packed = [(p - lo) * f + margin for p in placed]
    return packed, s0 * weights * f, sum(sh.diagonal for sh in shapes)


_GAIN_TOL = 2e-3          # see pack(): rounding, not a real loss


def _box_fill(packed):
    # boxes of diagonal islands overlap the others, so the sum can pass 1
    return min(1.0, float(sum(np.prod(uv.max(axis=0) - uv.min(axis=0)) for uv in packed)))


def pack(islands, faces=None, resolution=1024, padding_texels=4, rotate=True,
         shapes=True, fill_space=False, diagonal=False):
    """Pack a list of (V,2) islands into ``[0,1]^2``.

    ``faces`` (one (F,3) array of local vertex ids per island) enables the
    shape packer; without them, with ``shapes=False`` or with more than
    ``_max_shape_islands()`` islands, the box packer runs.

    Returns ``(packed_islands, fill_ratio, info)``: ``fill_ratio`` is the share
    of the square covered by island bounding boxes (the triangles cover less:
    see ``metrics.uv_coverage``); ``info`` says which packer ran and how much
    texel scale the shape packer won over boxes (``scale_gain``; with
    ``fill_space`` the smallest and biggest per-island gain) and how many
    islands ``diagonal`` laid at 45 degrees.
    """
    boxed, box_fill = pack_boxes(islands, resolution, padding_texels, rotate)
    info = {"method": "boxes", "scale_gain": 1.0, "scale_gain_max": 1.0, "diagonal_islands": 0}
    if not islands or not shapes or faces is None or len(islands) > _max_shape_islands():
        return boxed, box_fill, info

    # the box packer's scale (UV units per island unit), from the biggest island
    big = int(np.argmax([np.ptp(uv, axis=0).max() for uv in islands]))
    box_scale = float(np.ptp(boxed[big], axis=0).max() / max(np.ptp(islands[big], axis=0).max(), 1e-30))
    result = pack_shapes(islands, faces, resolution, padding_texels, rotate,
                         fill_space=fill_space, lo_hint=box_scale, diagonal=diagonal)
    if result is None:
        return boxed, box_fill, info
    packed, scales, n_diag = result
    gain = scales / box_scale
    if gain.min() < 1.0 - _GAIN_TOL:
        # never ship worse than boxes. The tolerance matters: when one island
        # spans the whole atlas (a staff's shaft) neither packer can scale past
        # it, the shape search settles on exactly the box scale, and the final
        # fit-to-square lands a hair below it -- a strict test then threw the
        # whole layout away, fill_space growth included (a staff: every other
        # island 1.6x bigger, discarded; coverage stayed at 32%).
        return boxed, box_fill, info
    info = {"method": "shapes", "scale_gain": float(gain.min()), "scale_gain_max": float(gain.max()),
            "diagonal_islands": int(n_diag)}
    return packed, _box_fill(packed), info
