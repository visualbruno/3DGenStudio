// Compare the model with its reference images, view by view.
//
// The references are labelled Front / Back / Left / Right, so the camera is
// KNOWN: the model is rendered orthographically from the same side and the
// two silhouettes are compared. Both are cropped to their own bounding box and
// fitted into the same square, so the comparison is about SHAPE and
// PROPORTIONS (the AI picks the real size), and a photo that is not perfectly
// framed still compares fairly.
//
// Output per view: the reference and the model (both with a grid of WORLD
// coordinates, so the AI reads positions off the picture), the model's part
// outlines drawn over the reference (are the eyes, the hands where the
// picture has them?) and an overlay - green where both agree, RED where the
// reference has the object and the model does not (missing: add there), BLUE
// where the model has material the reference does not (extra: remove there) -
// plus numbers and plain-language hints, so a model that cannot see images
// still gets the message.
//
// focus zooms every tile onto a region (the bounds of some ops): the reference
// is cropped from the full-resolution image through the same fit, so a face or
// a hand fills the tile instead of 30 pixels of it.
import { Buffer } from 'node:buffer';
import jpeg from 'jpeg-js';
import { decodePng, downscaleRgba } from '../vfx/png.js';
import { composeGrid, drawText } from '../animation/render.js';
import { VIEW_BASES } from './geom.js';
import { drawGrid, focusFrame, frameFor, gatherDraw, mergeItems, renderView } from './view.js';
import { prepareLit, renderLitView } from './render.js';

const BG = [24, 26, 30];
const MARGIN = 1.08;

/** Decode a PNG or JPEG into { width, height, rgba }, or null (WebP and others). */
export function decodeImage(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf[0] === 0x89 && buf[1] === 0x50) return decodePng(buf);
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    try {
      const img = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 512 });
      return { width: img.width, height: img.height, rgba: img.data };
    } catch {
      return null;
    }
  }
  return null;
}

// ---- masks --------------------------------------------------------------------

function components(mask, w, h, value = 1) {
  const label = new Int32Array(w * h).fill(-1);
  const comps = [];
  const stack = [];
  for (let start = 0; start < w * h; start += 1) {
    if (mask[start] !== value || label[start] !== -1) continue;
    const id = comps.length;
    let size = 0, touchesBorder = false;
    let minX = w, minY = h, maxX = -1, maxY = -1;
    stack.push(start);
    label[start] = id;
    while (stack.length) {
      const p = stack.pop();
      size += 1;
      const x = p % w, y = (p - x) / w;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) touchesBorder = true;
      if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (x > 0 && mask[p - 1] === value && label[p - 1] === -1) { label[p - 1] = id; stack.push(p - 1); }
      if (x < w - 1 && mask[p + 1] === value && label[p + 1] === -1) { label[p + 1] = id; stack.push(p + 1); }
      if (y > 0 && mask[p - w] === value && label[p - w] === -1) { label[p - w] = id; stack.push(p - w); }
      if (y < h - 1 && mask[p + w] === value && label[p + w] === -1) { label[p + w] = id; stack.push(p + w); }
    }
    comps.push({ id, size, touchesBorder, bbox: { minX, minY, maxX, maxY } });
  }
  return { label, comps };
}

/**
 * The object's silhouette in an image: from the alpha channel when the image
 * has a cut-out, else by removing a plain background (the colour of the
 * border), including background seen through holes.
 */
export function imageSilhouette(image) {
  const { width: w, height: h, rgba } = image;
  const n = w * h;
  const mask = new Uint8Array(n);
  let transparent = 0;
  for (let i = 0; i < n; i += 1) if (rgba[i * 4 + 3] < 32) transparent += 1;
  let method;
  if (transparent > n * 0.01) {
    method = 'alpha';
    for (let i = 0; i < n; i += 1) mask[i] = rgba[i * 4 + 3] >= 128 ? 1 : 0;
  } else {
    method = 'background';
    const border = [];
    for (let x = 0; x < w; x += 1) border.push(x, (h - 1) * w + x);
    for (let y = 0; y < h; y += 1) border.push(y * w, y * w + w - 1);
    const median = [0, 1, 2].map((c) => {
      const values = border.map(i => rgba[i * 4 + c]).sort((a, b) => a - b);
      return values[values.length >> 1];
    });
    const dist = i => Math.max(Math.abs(rgba[i * 4] - median[0]), Math.abs(rgba[i * 4 + 1] - median[1]), Math.abs(rgba[i * 4 + 2] - median[2]));
    const borderDist = border.map(dist).sort((a, b) => a - b);
    const threshold = Math.min(90, Math.max(22, borderDist[Math.floor(borderDist.length * 0.9)] + 16));
    const bgLike = new Uint8Array(n);
    for (let i = 0; i < n; i += 1) bgLike[i] = dist(i) < threshold ? 1 : 0;
    const { label, comps } = components(bgLike, w, h, 1);
    const minHole = n * 0.0015;
    const background = new Set(comps.filter(c => c.touchesBorder || c.size >= minHole).map(c => c.id));
    for (let i = 0; i < n; i += 1) mask[i] = bgLike[i] && background.has(label[i]) ? 0 : 1;
  }
  // Drop specks so a stray pixel does not stretch the bounding box.
  const { label, comps } = components(mask, w, h, 1);
  const total = comps.reduce((s, c) => s + c.size, 0);
  const keep = new Set(comps.filter(c => c.size >= Math.max(4, total * 0.003)).map(c => c.id));
  let minX = w, minY = h, maxX = -1, maxY = -1;
  for (let i = 0; i < n; i += 1) {
    if (!mask[i]) continue;
    if (!keep.has(label[i])) { mask[i] = 0; continue; }
    const x = i % w, y = (i - x) / w;
    if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  if (maxX < 0) return { mask, width: w, height: h, bbox: null, method, coverage: 0 };
  return { mask, width: w, height: h, bbox: { minX, minY, maxX, maxY }, method, coverage: total / n };
}

/**
 * Where the reference sits in an S x S tile: its object's bounding box fills
 * the tile along its LONGEST side (with a margin), centred.
 * Returns { cx, cy, scale } (source pixels per tile pixel) and `box`, the
 * object's bounding box in tile pixels.
 */
function referencePlacement(sil, S) {
  const { bbox } = sil;
  const bw = bbox.maxX - bbox.minX + 1, bh = bbox.maxY - bbox.minY + 1;
  const scale = (Math.max(bw, bh) * 0.5 * MARGIN) / (S / 2);
  const cx = (bbox.minX + bbox.maxX + 1) / 2, cy = (bbox.minY + bbox.maxY + 1) / 2;
  const toTile = (x, y) => [(x - cx) / scale + S / 2, (y - cy) / scale + S / 2];
  const [minX, minY] = toTile(bbox.minX, bbox.minY);
  const [maxX, maxY] = toTile(bbox.maxX + 1, bbox.maxY + 1);
  return { cx, cy, scale, box: { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY } };
}

/**
 * Sample the reference into a tile showing the model-view rectangle `tile`
 * ({ cx, cy, half } in metres along the view's right / up): `toSource` maps a
 * view point to pixels of the 512-pixel silhouette image; the colours come
 * from `image` (any resolution) and the mask from `sil` at its own scale.
 */
function referenceTiles(image, sil, small, toSource, tile, S) {
  const mask = new Uint8Array(S * S);
  const img = new Uint8ClampedArray(S * S * 4);
  const kImg = image.width / small.width;
  const kSil = sil.width / small.width;
  const step = (2 * tile.half) / S;
  for (let i = 0; i < S * S; i += 1) { img[i * 4] = BG[0]; img[i * 4 + 1] = BG[1]; img[i * 4 + 2] = BG[2]; img[i * 4 + 3] = 255; }
  for (let y = 0; y < S; y += 1) {
    const vy = tile.cy - (y + 0.5 - S / 2) * step;
    for (let x = 0; x < S; x += 1) {
      const [sx, sy] = toSource(tile.cx + (x + 0.5 - S / 2) * step, vy);
      const i = y * S + x;
      const mx = Math.floor(sx * kSil), my = Math.floor(sy * kSil);
      if (mx >= 0 && my >= 0 && mx < sil.width && my < sil.height) mask[i] = sil.mask[my * sil.width + mx];
      const ix = Math.floor(sx * kImg), iy = Math.floor(sy * kImg);
      if (ix < 0 || iy < 0 || ix >= image.width || iy >= image.height) continue;
      const o = (iy * image.width + ix) * 4;
      const a = image.rgba[o + 3] / 255;
      img[i * 4] = image.rgba[o] * a + BG[0] * (1 - a);
      img[i * 4 + 1] = image.rgba[o + 1] * a + BG[1] * (1 - a);
      img[i * 4 + 2] = image.rgba[o + 2] * a + BG[2] * (1 - a);
    }
  }
  return { mask, tile: { img, width: S, height: S } };
}

/**
 * Frame the model so it compares with the reference at a COMMON SCALE: the
 * reference's longest side and the model's same side get the same length.
 * In a side view the bottoms line up (both stand on the ground), elsewhere the
 * centres. So a model that is too tall shows extra material at the top, one
 * too wide at the sides - which is what the AI has to change - instead of
 * being stretched to fill the tile like the reference.
 */
function modelFrame(basis, positions, view, place, S) {
  const f = frameFor(basis, positions, 1);
  const box = place.box;
  const byHeight = box.height >= box.width;
  const modelLen = byHeight ? f.height : f.width;
  const k = modelLen > 1e-9 ? (byHeight ? box.height : box.width) / modelLen : 1; // tile px per metre
  const refCx = (box.minX + box.maxX) / 2;
  const cx = f.cx - (refCx - S / 2) / k;
  let cy;
  if (['front', 'back', 'left', 'right'].includes(view)) {
    const minY = f.cy - f.height / 2;
    cy = minY + (box.maxY - S / 2) / k;
  } else {
    const refCy = (box.minY + box.maxY) / 2;
    cy = f.cy - (S / 2 - refCy) / k;
  }
  return { cx, cy, half: S / (2 * k), width: f.width, height: f.height };
}

/** Rasterise the model's silhouette in a view with a given framing. */
function modelMask(merged, basis, frame, S) {
  const out = new Uint8Array(S * S);
  const scale = (S / 2) / frame.half;
  const P = merged.positions;
  const proj = new Float32Array((P.length / 3) * 2);
  for (let v = 0; v < P.length / 3; v += 1) {
    const x = P[v * 3] * basis.right[0] + P[v * 3 + 1] * basis.right[1] + P[v * 3 + 2] * basis.right[2];
    const y = P[v * 3] * basis.up[0] + P[v * 3 + 1] * basis.up[1] + P[v * 3 + 2] * basis.up[2];
    proj[v * 2] = (x - frame.cx) * scale + S / 2;
    proj[v * 2 + 1] = S / 2 - (y - frame.cy) * scale;
  }
  const I = merged.indices;
  for (let t = 0; t < I.length; t += 3) {
    const ax = proj[I[t] * 2], ay = proj[I[t] * 2 + 1];
    const bx = proj[I[t + 1] * 2], by = proj[I[t + 1] * 2 + 1];
    const cx = proj[I[t + 2] * 2], cy = proj[I[t + 2] * 2 + 1];
    const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (Math.abs(area) < 1e-12) continue;
    const minX = Math.max(0, Math.floor(Math.min(ax, bx, cx))), maxX = Math.min(S - 1, Math.ceil(Math.max(ax, bx, cx)));
    const minY = Math.max(0, Math.floor(Math.min(ay, by, cy))), maxY = Math.min(S - 1, Math.ceil(Math.max(ay, by, cy)));
    for (let y = minY; y <= maxY; y += 1) {
      const py = y + 0.5;
      for (let x = minX; x <= maxX; x += 1) {
        const px = x + 0.5;
        const w0 = ((bx - px) * (cy - py) - (by - py) * (cx - px)) / area;
        const w1 = ((cx - px) * (ay - py) - (cy - py) * (ax - px)) / area;
        if (w0 >= 0 && w1 >= 0 && w0 + w1 <= 1) out[y * S + x] = 1;
      }
    }
  }
  return out;
}

/**
 * Which part is in front at each pixel (-1 = background): `vertexPart` gives
 * every merged vertex its part index. Depth along the view's toward axis.
 */
function modelIds(merged, vertexPart, basis, frame, S) {
  const ids = new Int32Array(S * S).fill(-1);
  const depth = new Float32Array(S * S).fill(-Infinity);
  const scale = (S / 2) / frame.half;
  const P = merged.positions;
  const n = P.length / 3;
  const proj = new Float32Array(n * 3);
  for (let v = 0; v < n; v += 1) {
    const x = P[v * 3], y = P[v * 3 + 1], z = P[v * 3 + 2];
    proj[v * 3] = (x * basis.right[0] + y * basis.right[1] + z * basis.right[2] - frame.cx) * scale + S / 2;
    proj[v * 3 + 1] = S / 2 - (x * basis.up[0] + y * basis.up[1] + z * basis.up[2] - frame.cy) * scale;
    proj[v * 3 + 2] = x * basis.toward[0] + y * basis.toward[1] + z * basis.toward[2];
  }
  const I = merged.indices;
  for (let t = 0; t < I.length; t += 3) {
    const a = I[t] * 3, b = I[t + 1] * 3, c = I[t + 2] * 3;
    const ax = proj[a], ay = proj[a + 1], bx = proj[b], by = proj[b + 1], cx = proj[c], cy = proj[c + 1];
    const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (Math.abs(area) < 1e-12) continue;
    const minX = Math.max(0, Math.floor(Math.min(ax, bx, cx))), maxX = Math.min(S - 1, Math.ceil(Math.max(ax, bx, cx)));
    const minY = Math.max(0, Math.floor(Math.min(ay, by, cy))), maxY = Math.min(S - 1, Math.ceil(Math.max(ay, by, cy)));
    if (minX > maxX || minY > maxY) continue;
    const id = vertexPart[I[t]];
    for (let y = minY; y <= maxY; y += 1) {
      const py = y + 0.5;
      for (let x = minX; x <= maxX; x += 1) {
        const px = x + 0.5;
        const w0 = ((bx - px) * (cy - py) - (by - py) * (cx - px)) / area;
        const w1 = ((cx - px) * (ay - py) - (cy - py) * (ax - px)) / area;
        const w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const z = w0 * proj[a + 2] + w1 * proj[b + 2] + w2 * proj[c + 2];
        const i = y * S + x;
        if (z <= depth[i]) continue;
        depth[i] = z;
        ids[i] = id;
      }
    }
  }
  return ids;
}

/** The reference, dimmed, with the model's part edges and outline drawn over it. */
function outlineTile(refTile, ids, S) {
  const img = new Uint8ClampedArray(refTile.img.length);
  for (let i = 0; i < S * S; i += 1) {
    img[i * 4] = refTile.img[i * 4] * 0.55; img[i * 4 + 1] = refTile.img[i * 4 + 1] * 0.55; img[i * 4 + 2] = refTile.img[i * 4 + 2] * 0.55; img[i * 4 + 3] = 255;
  }
  for (let y = 0; y < S; y += 1) {
    for (let x = 0; x < S; x += 1) {
      const i = y * S + x;
      const id = ids[i];
      const r = x + 1 < S ? ids[i + 1] : id, d = y + 1 < S ? ids[i + S] : id;
      if (id === r && id === d) continue;
      // The silhouette in yellow, edges between parts in cyan.
      const c = id < 0 || r < 0 || d < 0 ? [255, 215, 40] : [60, 230, 255];
      img[i * 4] = c[0]; img[i * 4 + 1] = c[1]; img[i * 4 + 2] = c[2];
    }
  }
  return { img, width: S, height: S };
}

/** A mask grown by one pixel (3 x 3). */
function dilate(mask, S) {
  const out = new Uint8Array(S * S);
  for (let y = 0; y < S; y += 1) {
    for (let x = 0; x < S; x += 1) {
      if (!mask[y * S + x]) continue;
      for (let dy = -1; dy <= 1; dy += 1) {
        const yy = y + dy;
        if (yy < 0 || yy >= S) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          const xx = x + dx;
          if (xx >= 0 && xx < S) out[yy * S + xx] = 1;
        }
      }
    }
  }
  return out;
}

const CELL_NAMES = [['top-left', 'top', 'top-right'], ['left', 'centre', 'right'], ['bottom-left', 'bottom', 'bottom-right']];

function regions(diff, S, value) {
  const counts = Array.from({ length: 3 }, () => [0, 0, 0]);
  for (let y = 0; y < S; y += 1) for (let x = 0; x < S; x += 1) {
    if (diff[y * S + x] === value) counts[Math.min(2, Math.floor((y * 3) / S))][Math.min(2, Math.floor((x * 3) / S))] += 1;
  }
  const cell = (S / 3) ** 2;
  const out = [];
  for (let r = 0; r < 3; r += 1) for (let c = 0; c < 3; c += 1) {
    const share = counts[r][c] / cell;
    if (share >= 0.04) out.push({ where: CELL_NAMES[r][c], share });
  }
  return out.sort((a, b) => b.share - a.share).map(o => `${o.where} (${Math.round(o.share * 100)}%)`);
}

/**
 * Compare a compiled model with references: [{ view, image, assetId }] where
 * image = { width, height, rgba } or null when it could not be decoded.
 * focus = { min, max } world box to zoom every view onto (or null).
 * Returns { views: [...metrics], png } - one row of 4 tiles per reference.
 */
export function compareWithReferences(compiled, references, { size = 256, focus = null, shading = 'flat' } = {}) {
  const items = gatherDraw(compiled, {});
  const merged = items.length ? mergeItems(items) : null;
  // Lit: the model tile shows the materials in the model's light (the
  // silhouette score is measured on the flat masks either way).
  const lit = merged && shading === 'lit' ? prepareLit(compiled) : null;
  let vertexPart = null;
  if (merged) {
    vertexPart = new Int32Array(merged.positions.length / 3);
    const partIndex = new Map(compiled.parts.map((pt, i) => [pt, i]));
    let vo = 0;
    for (const it of items) {
      const n = it.prim.positions.length / 3;
      vertexPart.fill(partIndex.get(it.part) ?? -2, vo, vo + n);
      vo += n;
    }
  }
  const tiles = [];
  const results = [];
  for (const ref of references) {
    const result = { view: ref.view, assetId: ref.assetId };
    if (!ref.image) {
      result.note = 'the reference image could not be read (PNG and JPEG only) - compare it by eye with view_references';
      results.push(result);
      continue;
    }
    const small = downscaleRgba(ref.image, 512);
    const sil = imageSilhouette(small);
    result.silhouette = sil.method === 'alpha' ? 'from the image cut-out' : 'by removing the plain background';
    if (!sil.bbox || sil.coverage < 0.002) {
      result.note = 'no object found in this reference (is the background plain?)';
      results.push(result);
      continue;
    }
    if (!merged || !VIEW_BASES[ref.view]) {
      result.note = merged ? `unknown view ${ref.view}` : 'the model has no parts yet';
      results.push(result);
      continue;
    }
    const place = referencePlacement(sil, size);
    const basis = VIEW_BASES[ref.view];
    const frame = modelFrame(basis, merged.positions, ref.view, place, size);
    // The fit: a point of the model's view -> pixels of the 512-pixel image.
    const k = (size / 2) / frame.half;
    const toSource = (x, y) => [place.cx + (x - frame.cx) * k * place.scale, place.cy - (y - frame.cy) * k * place.scale];
    let tileFrame = { cx: frame.cx, cy: frame.cy, half: frame.half };
    let image = small, tileSil = sil;
    if (focus) {
      tileFrame = focusFrame(basis, focus, frame.half * 0.04);
      // Crop from the full picture: a zoomed face must not be 30 pixels blown up.
      image = downscaleRgba(ref.image, 2048);
      tileSil = imageSilhouette(downscaleRgba(ref.image, 1024));
    }
    const { mask: refMask, tile: refTile } = referenceTiles(image, tileSil, small, toSource, tileFrame, size);
    const mMask = modelMask(merged, basis, tileFrame, size);
    const modelTile = lit ? renderLitView(lit, ref.view, tileFrame, size) : renderView(merged, ref.view, { size, frame: tileFrame, title: '' });
    const outTile = outlineTile(refTile, modelIds(merged, vertexPart, basis, tileFrame, size), size);
    // A pixel is only missing (or extra) when the other silhouette has nothing
    // within a pixel of it: thin legs and rails are a few pixels wide, and a
    // one-pixel rounding offset must not read as a 10% mismatch.
    const refNear = dilate(refMask, size), modelNear = dilate(mMask, size);
    let both = 0, refOnly = 0, modelOnly = 0;
    const diff = new Uint8Array(size * size);
    const diffImg = new Uint8ClampedArray(size * size * 4);
    for (let i = 0; i < size * size; i += 1) {
      const r = refMask[i], m = mMask[i];
      let c = BG;
      if (r && !modelNear[i]) { refOnly += 1; diff[i] = 2; c = [225, 60, 55]; } else if (m && !refNear[i]) { modelOnly += 1; diff[i] = 3; c = [60, 120, 235]; } else if (r || m) { both += 1; diff[i] = 1; c = [70, 150, 85]; }
      diffImg[i * 4] = c[0]; diffImg[i * 4 + 1] = c[1]; diffImg[i * 4 + 2] = c[2]; diffImg[i * 4 + 3] = 255;
    }
    const union = both + refOnly + modelOnly;
    result.match = union ? Math.round((both / union) * 1000) / 1000 : 0;
    result.missing = regions(diff, size, 2);
    result.extra = regions(diff, size, 3);
    const hints = [];
    if (!focus) {
      const bw = sil.bbox.maxX - sil.bbox.minX + 1, bh = sil.bbox.maxY - sil.bbox.minY + 1;
      result.referenceAspect = Math.round((bh / bw) * 100) / 100;
      result.modelAspect = frame.width > 0 ? Math.round((frame.height / frame.width) * 100) / 100 : null;
      if (result.modelAspect) {
        const ratio = result.referenceAspect / result.modelAspect;
        if (ratio > 1.06) hints.push(`taller (or narrower): the reference is ${result.referenceAspect}x as tall as wide, the model ${result.modelAspect}x`);
        else if (ratio < 0.94) hints.push(`wider (or shorter): the reference is ${result.referenceAspect}x as tall as wide, the model ${result.modelAspect}x`);
      }
    }
    const where = focus ? ' of the zoomed region' : '';
    if (result.missing.length) hints.push(`add material at ${result.missing.slice(0, 3).join(', ')}${where}`);
    if (result.extra.length) hints.push(`remove material at ${result.extra.slice(0, 3).join(', ')}${where}`);
    result.hints = hints.length ? hints : ['the silhouettes agree'];
    const grid = drawGrid(refTile, basis, tileFrame);
    drawGrid(modelTile, basis, tileFrame);
    if (grid) result.grid = grid.text;
    if (focus) result.look = 'zoomed: the silhouette overlay only judges the outline - compare the features (eyes, mouth, fingers, hair locks) in the outlines tile and read their positions off the grid';
    results.push(result);
    const diffTile = { img: diffImg, width: size, height: size };
    labelTile(refTile, `${ref.view} reference`);
    labelTile(modelTile, `${ref.view} model`);
    labelTile(outTile, 'outlines');
    labelTile(diffTile, `match ${Math.round(result.match * 100)}%`);
    tiles.push(refTile, modelTile, outTile, diffTile);
  }
  const grid = tiles.length ? composeGrid(tiles, 4) : null;
  return { views: results, png: grid?.png || null };
}

// A label on a dark plate, readable over a white photo too.
function labelTile(tile, text, scale = 2) {
  const w = text.length * 4 * scale - scale;
  for (let y = 3; y < 9 + 5 * scale; y += 1) {
    for (let x = 3; x < 9 + w && x < tile.width; x += 1) {
      const o = (y * tile.width + x) * 4;
      tile.img[o] = 12; tile.img[o + 1] = 12; tile.img[o + 2] = 16; tile.img[o + 3] = 255;
    }
  }
  drawText(tile.img, tile.width, tile.height, text, 6, 6, scale);
}
