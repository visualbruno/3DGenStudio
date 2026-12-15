// The AI's eyes on its model: flat-shaded orthographic views, tiled into one
// PNG. Reuses the animation previews' CPU rasteriser (animation/render.js) -
// no GPU, no browser - so it works from every provider and in a headless
// backend.
//
// Orthographic on purpose: the views line up with the Front / Back / Left /
// Right references, and proportions read the same in every tile.
import { renderTile, composeGrid, drawText, PALETTE } from '../animation/render.js';
import { VIEW_BASES } from './geom.js';
import { labelTile, prepareLit, renderLitView } from './render.js';

const DIM = [0.42, 0.44, 0.48];
const HELPER = [0.95, 0.3, 0.85];

/** The colour a part is drawn in: its own, a palette colour (parts mode) or dimmed. */
function partColour(part, index, mode, highlight) {
  if (highlight && highlight.length && !highlight.includes(part.id) && !highlight.includes(part.source)) return DIM;
  return mode === 'parts' ? PALETTE[index % PALETTE.length] : part.color;
}

/** All drawable triangles: one entry per primitive with a colour. */
function gatherDraw(compiled, { mode = 'color', highlight = null, extras = [] } = {}) {
  const items = [];
  compiled.parts.forEach((part, index) => {
    const colour = partColour(part, index, mode, highlight);
    for (const prim of part.primitives) items.push({ prim, colour, part });
  });
  for (const extra of extras) for (const prim of extra.primitives) items.push({ prim, colour: HELPER, part: null, helper: extra.id });
  return items;
}

function mergeItems(items) {
  let nv = 0, ni = 0;
  for (const it of items) { nv += it.prim.positions.length; ni += it.prim.indices.length; }
  const positions = new Float32Array(nv);
  const colours = new Float32Array(nv);
  const indices = new Uint32Array(ni);
  let vo = 0, io = 0;
  for (const it of items) {
    positions.set(it.prim.positions, vo);
    for (let i = 0; i < it.prim.positions.length; i += 3) colours.set(it.colour, vo + i);
    const base = vo / 3;
    for (let i = 0; i < it.prim.indices.length; i += 1) indices[io + i] = it.prim.indices[i] + base;
    vo += it.prim.positions.length;
    io += it.prim.indices.length;
  }
  return { positions, colours, indices };
}

/** Screen-space framing of points in a view: { cx, cy, half } (with a margin). */
export function frameFor(basis, positions, margin = 1.08) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i] * basis.right[0] + positions[i + 1] * basis.right[1] + positions[i + 2] * basis.right[2];
    const y = positions[i] * basis.up[0] + positions[i + 1] * basis.up[1] + positions[i + 2] * basis.up[2];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  if (!Number.isFinite(minX)) return { cx: 0, cy: 0, half: 1, width: 0, height: 0 };
  return { cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, half: Math.max(maxX - minX, maxY - minY) * 0.5 * margin || 1, width: maxX - minX, height: maxY - minY };
}

const fmt = v => (Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2));

/** Render one view of the merged geometry. */
export function renderView(merged, view, { size = 320, frame = null, labels = null, title = null } = {}) {
  const basis = VIEW_BASES[view];
  const f = frame || frameFor(basis, merged.positions);
  const triangles = merged.indices.length / 3;
  return renderTile({
    positions: merged.positions,
    indices: merged.indices,
    vertexColours: merged.colours,
    basis,
    extent: { cx: f.cx, cy: f.cy, half: f.half },
    size,
    groundPoint: [0, 0, 0],
    showGround: true,
    decimate: triangles > 400000 ? Math.ceil(triangles / 400000) : 1,
    labels,
    label: title ?? `${view.replace(/_/g, ' ')} ${fmt(f.width)} x ${fmt(f.height)} m`
  });
}

/** The rectangle a world box covers in a view: { x0, x1, y0, y1 } along right / up. */
export function viewRect(basis, box) {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (let c = 0; c < 8; c += 1) {
    const p = [c & 1 ? box.max[0] : box.min[0], c & 2 ? box.max[1] : box.min[1], c & 4 ? box.max[2] : box.min[2]];
    const x = p[0] * basis.right[0] + p[1] * basis.right[1] + p[2] * basis.right[2];
    const y = p[0] * basis.up[0] + p[1] * basis.up[1] + p[2] * basis.up[2];
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  return { x0, x1, y0, y1 };
}

/** A square view rectangle around a world box, with a margin. */
export function focusFrame(basis, box, minHalf = 0) {
  const r = viewRect(basis, box);
  const half = Math.max(((Math.max(r.x1 - r.x0, r.y1 - r.y0)) / 2) * 1.18, minHalf, 1e-4);
  return { cx: (r.x0 + r.x1) / 2, cy: (r.y0 + r.y1) / 2, half };
}

// The world axis (and its sign) along a standard view's screen axis, or null.
function screenAxis(v) {
  const i = v.findIndex(x => Math.abs(Math.abs(x) - 1) < 1e-9);
  return i < 0 ? null : { axis: i, sign: Math.sign(v[i]), name: 'xyz'[i] };
}

function niceStep(span) {
  const raw = span / 10;
  const p = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 5, 10]) if (m * p >= raw) return m * p;
  return 10 * p;
}

/**
 * World-coordinate grid lines with labels on a tile showing view rectangle
 * `frame`: the horizontal and vertical world values the AI reads positions
 * from (sculpt strokes take them as they are). No grid in an oblique view.
 * Returns { horizontal, vertical, step, text } or null; text says it in words.
 */
export function drawGrid(tile, basis, frame, { labels = true } = {}) {
  const h = screenAxis(basis.right), v = screenAxis(basis.up);
  if (!h || !v) return null;
  const S = tile.width;
  const per = (2 * frame.half) / S;
  const step = niceStep(2 * frame.half);
  const decimals = step >= 1 ? 0 : Math.min(4, Math.ceil(-Math.log10(step) - 1e-9));
  const fmt = val => {
    const t = (Math.abs(val) < step * 1e-6 ? 0 : val).toFixed(decimals);
    return t === '-0' ? '0' : t;
  };
  const blend = (i, c, a) => {
    tile.img[i * 4] = tile.img[i * 4] * (1 - a) + c[0] * a;
    tile.img[i * 4 + 1] = tile.img[i * 4 + 1] * (1 - a) + c[1] * a;
    tile.img[i * 4 + 2] = tile.img[i * 4 + 2] * (1 - a) + c[2] * a;
  };
  const lineC = [150, 200, 255];
  const marks = [];
  // Vertical lines: constant horizontal world value w = sign * viewX.
  const x0 = frame.cx - frame.half, x1 = frame.cx + frame.half;
  const wLo = Math.min(h.sign * x0, h.sign * x1), wHi = Math.max(h.sign * x0, h.sign * x1);
  for (let w = Math.ceil(wLo / step) * step; w <= wHi + 1e-12; w += step) {
    const px = Math.round((h.sign * w - x0) / per - 0.5);
    if (px < 0 || px >= S) continue;
    const major = Math.abs(w) < step * 1e-6;
    for (let y = 0; y < S; y += 1) blend(y * S + px, lineC, major ? 0.55 : 0.28);
    marks.push({ kind: 'h', px, text: fmt(w) });
  }
  const y0 = frame.cy - frame.half, y1 = frame.cy + frame.half;
  const vLo = Math.min(v.sign * y0, v.sign * y1), vHi = Math.max(v.sign * y0, v.sign * y1);
  for (let w = Math.ceil(vLo / step) * step; w <= vHi + 1e-12; w += step) {
    const py = Math.round(S / 2 - (v.sign * w - frame.cy) / per - 0.5);
    if (py < 0 || py >= S) continue;
    const major = Math.abs(w) < step * 1e-6;
    for (let x = 0; x < S; x += 1) blend(py * S + x, lineC, major ? 0.55 : 0.28);
    marks.push({ kind: 'v', py, text: fmt(w) });
  }
  if (labels) {
    const plate = (x0p, y0p, w, hgt) => {
      for (let y = Math.max(0, y0p); y < Math.min(S, y0p + hgt); y += 1) {
        for (let x = Math.max(0, x0p); x < Math.min(S, x0p + w); x += 1) blend(y * S + x, [10, 12, 16], 0.8);
      }
    };
    let lastRight = -Infinity, lastRow = -Infinity;
    for (const m of marks) {
      const w = m.text.length * 8 - 2;
      if (m.kind === 'h') {
        const x = Math.max(1, Math.min(S - w - 1, m.px - Math.round(w / 2)));
        if (x < lastRight + 6) continue; // labels must not run together
        lastRight = x + w;
        plate(x - 1, S - 13, w + 2, 12);
        drawText(tile.img, S, S, m.text, x, S - 12, 2, [190, 225, 255]);
      } else if (m.py > 22 && m.py < S - 24 && Math.abs(m.py - lastRow) >= 16) {
        lastRow = m.py;
        plate(1, m.py - 6, w + 2, 12);
        drawText(tile.img, S, S, m.text, 2, m.py - 5, 2, [190, 225, 255]);
      }
    }
    const legend = `${h.name},${v.name}`;
    plate(S - legend.length * 8 - 4, S - 27, legend.length * 8 + 3, 12);
    drawText(tile.img, S, S, legend, S - legend.length * 8 - 2, S - 26, 2, [255, 215, 40]);
  }
  const r3 = val => Math.round(val * 1000) / 1000;
  const text = `${h.name} across ${r3(wLo)}..${r3(wHi)}, ${v.name} up ${r3(vLo)}..${r3(vHi)} (m), grid lines every ${step} m`;
  return { horizontal: h.name, vertical: v.name, step, text };
}

// Part names on a lit tile (the flat renderer draws its own).
function drawPartLabels(tile, labelList, basis, frame) {
  const S = tile.width;
  const scale = S / (2 * frame.half);
  for (const item of labelList) {
    const x = S / 2 + (item.p[0] * basis.right[0] + item.p[1] * basis.right[1] + item.p[2] * basis.right[2] - frame.cx) * scale;
    const y = S / 2 - (item.p[0] * basis.up[0] + item.p[1] * basis.up[1] + item.p[2] * basis.up[2] - frame.cy) * scale;
    const w = item.text.length * 8 - 2;
    const x0 = Math.round(x - w / 2), y0 = Math.round(y - 5);
    for (let yy = y0 - 2; yy < y0 + 12; yy += 1) {
      for (let xx = x0 - 2; xx < x0 + w + 2; xx += 1) {
        if (xx < 0 || yy < 0 || xx >= S || yy >= S) continue;
        const o = (yy * S + xx) * 4;
        tile.img[o] = 12; tile.img[o + 1] = 12; tile.img[o + 2] = 16;
      }
    }
    drawText(tile.img, S, S, item.text, x0, y0, 2, item.colour);
  }
}

/**
 * Render the model in several views as one PNG grid.
 * mode 'color' = the parts' own colours; 'parts' = a distinct colour each,
 * with the part names printed on them. focus = a world box to zoom onto;
 * grid = world-coordinate lines with labels on the straight views.
 * shading 'flat' (default: reads shapes) or 'lit' (render.js: sun, shadows,
 * the model's look; helper shapes are not drawn).
 */
export function renderModel(compiled, { views = ['front', 'left', 'top', 'three_quarter'], size = 320, mode = 'color', labels = null, highlight = null, extras = [], focus = null, grid = false, shading = 'flat' } = {}) {
  const items = gatherDraw(compiled, { mode, highlight, extras });
  if (!items.length) return null;
  const merged = mergeItems(items);
  const lit = shading === 'lit'
    ? prepareLit(compiled, { colours: (part, index) => (mode === 'parts' || highlight?.length ? partColour(part, index, mode, highlight) : null) })
    : null;
  const showLabels = labels ?? (mode === 'parts' && compiled.parts.length <= 24);
  const labelList = showLabels
    ? compiled.parts.map((part, index) => {
      const b = part.bounds;
      return { p: b.min.map((v, i) => (v + b.max[i]) / 2), text: part.name.slice(0, 18), colour: [255, 255, 255], scale: 2, index };
    })
    : null;
  const tiles = views.filter(v => VIEW_BASES[v]).map((view) => {
    const basis = VIEW_BASES[view];
    let frame = focus ? focusFrame(basis, focus) : null;
    if (!frame && (grid || lit)) frame = frameFor(basis, merged.positions);
    const title = focus ? `${view.replace(/_/g, ' ')} zoom ${fmt(frame.half * 2)} m` : null;
    let tile;
    if (lit) {
      tile = renderLitView(lit, view, frame, size);
      if (labelList) drawPartLabels(tile, labelList, basis, frame);
      labelTile(tile, title ?? `${view.replace(/_/g, ' ')} ${fmt(frame.width)} x ${fmt(frame.height)} m`);
    } else {
      tile = renderView(merged, view, { size, labels: labelList, frame, title });
    }
    if (grid) drawGrid(tile, basis, frame);
    return tile;
  });
  const sheet = composeGrid(tiles, tiles.length <= 2 ? tiles.length : 2);
  return { png: sheet.png, width: sheet.width, height: sheet.height };
}

export { mergeItems, gatherDraw };
