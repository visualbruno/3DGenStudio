// The AI's eyes on its model: flat-shaded orthographic views, tiled into one
// PNG. Reuses the animation previews' CPU rasteriser (animation/render.js) -
// no GPU, no browser - so it works from every provider and in a headless
// backend.
//
// Orthographic on purpose: the views line up with the Front / Back / Left /
// Right references, and proportions read the same in every tile.
import { renderTile, composeGrid, PALETTE } from '../animation/render.js';
import { VIEW_BASES } from './geom.js';

const DIM = [0.42, 0.44, 0.48];
const HELPER = [0.95, 0.3, 0.85];

/** All drawable triangles: one entry per primitive with a colour. */
function gatherDraw(compiled, { mode = 'color', highlight = null, extras = [] } = {}) {
  const items = [];
  compiled.parts.forEach((part, index) => {
    let colour = mode === 'parts' ? PALETTE[index % PALETTE.length] : part.color;
    if (highlight && highlight.length && !highlight.includes(part.id)) colour = DIM;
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

/**
 * Render the model in several views as one PNG grid.
 * mode 'color' = the parts' own colours; 'parts' = a distinct colour each,
 * with the part names printed on them.
 */
export function renderModel(compiled, { views = ['front', 'left', 'top', 'three_quarter'], size = 320, mode = 'color', labels = null, highlight = null, extras = [] } = {}) {
  const items = gatherDraw(compiled, { mode, highlight, extras });
  if (!items.length) return null;
  const merged = mergeItems(items);
  const showLabels = labels ?? (mode === 'parts' && compiled.parts.length <= 24);
  const labelList = showLabels
    ? compiled.parts.map((part, index) => {
      const b = part.bounds;
      return { p: b.min.map((v, i) => (v + b.max[i]) / 2), text: part.name.slice(0, 18), colour: [255, 255, 255], scale: 2, index };
    })
    : null;
  const tiles = views.filter(v => VIEW_BASES[v]).map(view => renderView(merged, view, { size, labels: labelList }));
  const grid = composeGrid(tiles, tiles.length <= 2 ? tiles.length : 2);
  return { png: grid.png, width: grid.width, height: grid.height };
}

export { mergeItems, gatherDraw };
