// A mesh as its PARTS - what an agent must see before it rigs, animates or
// edits a model made of more than one piece.
//
// The rigging tools read a mesh as one surface: build_rig voxelises every
// triangle together and keeps the biggest connected body, so a sword in a
// hand, a helmet over a head, eyes inside sockets, armour plates, a stand
// under the feet or floating debris are either fused into the body or
// silently dropped - and the agent had no way to know which, or to fix it.
//
// PARTS are either the file's NODES (a hand-made model: "Sword", "Helmet",
// "Body") or the mesh's connected ISLANDS (a generated mesh: one node, many
// pieces). Ids are the parts sorted by surface area, so the same file and the
// same options always give the same ids - describe_mesh numbers them, and
// edit_mesh_parts / build_rig / rebind_weights address them by those numbers.
// In island mode, specks (bolts, debris, stray triangles) under `minPart` of
// the surface are not parts of their own: each belongs to the part it touches
// (or the nearest one) and follows it.
//
// Everything here works on the triangle SOUP in collectPrimitives order (node
// order, then primitive order). That order survives stripSkin and the rig
// writers, which is what lets a part found on one version of the file be
// bound on the next.
import { Buffer } from 'node:buffer';
import * as THREE from 'three';
import { parseGlb, serializeGlb } from '../meshPivot.js';
import { collectPrimitives, nodeWorldMatrices, readAccessor } from '../meshRigTransfer.js';
import { viewBasis, viewExtent, renderTile, composeGrid, PALETTE } from './render.js';

const FLOAT = 5126;
const USHORT = 5123;
const UINT = 5125;
const ARRAY_BUFFER = 34962;
const ELEMENT_ARRAY_BUFFER = 34963;
const TYPED = { 5120: Int8Array, 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };
const NORM_MAX = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 };
const TYPE_COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };

const round = (v, d = 3) => Math.round(v * 10 ** d) / 10 ** d;

// ---- reading ------------------------------------------------------------------------------

/** Every triangle of the file in one world-space soup, with where each primitive sits in it. */
export function readMeshSoup(buffer) {
  const { json, bin } = parseGlb(buffer);
  const packed = (json.extensionsUsed || []).filter(e => /draco|meshopt/i.test(e));
  if (packed.length) {
    throw new Error(`This mesh is compressed (${packed.join(', ')}); its parts cannot be read or edited. Save it uncompressed from the Mesh Editor first.`);
  }
  const prims = collectPrimitives(json, bin);
  if (!prims.length) throw new Error('The mesh has no triangles.');
  let vertexCount = 0;
  let triCount = 0;
  for (const p of prims) { vertexCount += p.count; triCount += Math.floor(p.indices.length / 3); }
  const positions = new Float32Array(vertexCount * 3);
  const indices = new Uint32Array(triCount * 3);
  const triRange = new Int32Array(triCount);
  const ranges = [];
  let vo = 0;
  let to = 0;
  prims.forEach((p, r) => {
    positions.set(p.positions, vo * 3);
    const t = Math.floor(p.indices.length / 3);
    for (let i = 0; i < t * 3; i += 1) indices[to * 3 + i] = p.indices[i] + vo;
    triRange.fill(r, to, to + t);
    ranges.push({
      nodeIndex: p.nodeIndex, meshIndex: p.meshIndex, primitiveIndex: p.primitiveIndex, skinned: p.skinned,
      offset: vo, count: p.count, triOffset: to, triCount: t
    });
    vo += p.count;
    to += t;
  });
  return { json, bin, ranges, positions, indices, vertexCount, triCount, triRange };
}

function bounds(p, verts = null) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const visit = (v) => {
    for (let c = 0; c < 3; c += 1) {
      const x = p[v * 3 + c];
      if (x < min[c]) min[c] = x;
      if (x > max[c]) max[c] = x;
    }
  };
  if (verts) for (const v of verts) visit(v);
  else for (let v = 0; v < p.length / 3; v += 1) visit(v);
  return { min, max };
}

function triArea(p, a, b, c) {
  const ux = p[b * 3] - p[a * 3], uy = p[b * 3 + 1] - p[a * 3 + 1], uz = p[b * 3 + 2] - p[a * 3 + 2];
  const vx = p[c * 3] - p[a * 3], vy = p[c * 3 + 1] - p[a * 3 + 1], vz = p[c * 3 + 2] - p[a * 3 + 2];
  return 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
}

/** Connected islands of the welded surface: one label per triangle. */
function islandOfTriangles(soup, diag) {
  const { positions: p, indices, vertexCount, triCount } = soup;
  const q = 1e-5 * Math.max(diag, 1e-9);
  const ids = new Map();
  const canon = new Int32Array(vertexCount);
  for (let v = 0; v < vertexCount; v += 1) {
    const k = `${Math.round(p[v * 3] / q)},${Math.round(p[v * 3 + 1] / q)},${Math.round(p[v * 3 + 2] / q)}`;
    let id = ids.get(k);
    if (id === undefined) { id = ids.size; ids.set(k, id); }
    canon[v] = id;
  }
  const parent = new Int32Array(ids.size);
  for (let i = 0; i < parent.length; i += 1) parent[i] = i;
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[b] = a; };
  for (let t = 0; t < triCount; t += 1) {
    const a = canon[indices[t * 3]];
    union(a, canon[indices[t * 3 + 1]]);
    union(a, canon[indices[t * 3 + 2]]);
  }
  const dense = new Map();
  const out = new Int32Array(triCount);
  for (let t = 0; t < triCount; t += 1) {
    const r = find(canon[indices[t * 3]]);
    if (!dense.has(r)) dense.set(r, dense.size);
    out[t] = dense.get(r);
  }
  return { labels: out, count: dense.size };
}

/**
 * Pairs of groups whose surfaces come within `tol` of each other: a hash with
 * cells of `tol` over every vertex PLUS points sampled inside the triangles -
 * a low-poly box has vertices only at its corners, so two plates touching
 * face to face share no nearby vertex. Returns Map "a,b" (a < b) -> cell count.
 */
function contacts(soup, rawOfTri, tol, totalArea) {
  const p = soup.positions;
  const { indices, triCount } = soup;
  const { min, max } = bounds(p);
  const nx = Math.max(1, Math.ceil((max[0] - min[0]) / tol) + 2);
  const ny = Math.max(1, Math.ceil((max[1] - min[1]) / tol) + 2);
  const cells = new Map();
  const put = (x, y, z, g) => {
    const key = (Math.floor((x - min[0]) / tol) + 1) + nx * ((Math.floor((y - min[1]) / tol) + 1) + ny * (Math.floor((z - min[2]) / tol) + 1));
    let list = cells.get(key);
    if (!list) { list = []; cells.set(key, list); }
    if (!list.includes(g)) list.push(g);
  };
  // About one sample per cell of surface, capped; deterministic.
  const budget = Math.min(400000, Math.max(20000, Math.ceil(totalArea / (tol * tol))));
  let seed = 12345;
  const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let t = 0; t < triCount; t += 1) {
    const g = rawOfTri[t];
    const a = indices[t * 3], b = indices[t * 3 + 1], c = indices[t * 3 + 2];
    for (const v of [a, b, c]) put(p[v * 3], p[v * 3 + 1], p[v * 3 + 2], g);
    const n = Math.min(64, Math.floor((triArea(p, a, b, c) / totalArea) * budget));
    for (let s = 0; s < n; s += 1) {
      let u = rand(), w = rand();
      if (u + w > 1) { u = 1 - u; w = 1 - w; }
      const k = 1 - u - w;
      put(p[a * 3] * k + p[b * 3] * u + p[c * 3] * w, p[a * 3 + 1] * k + p[b * 3 + 1] * u + p[c * 3 + 1] * w, p[a * 3 + 2] * k + p[b * 3 + 2] * u + p[c * 3 + 2] * w, g);
    }
  }
  const pairs = new Map();
  const add = (a, b) => {
    if (a === b) return;
    const k = a < b ? `${a},${b}` : `${b},${a}`;
    pairs.set(k, (pairs.get(k) || 0) + 1);
  };
  // Each cell against itself and its 13 "forward" neighbours: every adjacent pair once.
  const forward = [];
  for (let dz = -1; dz <= 1; dz += 1) for (let dy = -1; dy <= 1; dy += 1) for (let dx = -1; dx <= 1; dx += 1) {
    const o = dx + nx * (dy + ny * dz);
    if (o > 0) forward.push(o);
  }
  for (const [key, list] of cells) {
    for (let i = 0; i < list.length; i += 1) for (let j = i + 1; j < list.length; j += 1) add(list[i], list[j]);
    for (const o of forward) {
      const other = cells.get(key + o);
      if (!other) continue;
      for (const a of list) for (const b of other) add(a, b);
    }
  }
  return pairs;
}

function nodeName(json, nodeIndex) {
  const node = json.nodes?.[nodeIndex];
  if (node?.name) return node.name;
  const mesh = json.meshes?.[node?.mesh];
  return mesh?.name || `node_${nodeIndex}`;
}

function materialName(json, range) {
  const prim = json.meshes?.[range.meshIndex]?.primitives?.[range.primitiveIndex];
  if (prim?.material === undefined) return null;
  return json.materials?.[prim.material]?.name || `material_${prim.material}`;
}

/**
 * Split the soup into parts. by: "auto" (nodes when the file has several mesh
 * nodes, else islands), "node" or "island". Returns
 *   { by, parts: [...], partOfTri: Int32Array, speckOfTri: Uint8Array,
 *     specks: { count, share, floating }, floatingTri: Uint8Array, diag, totalArea }
 * Each part: { id, name, materials, tris, area, share, min, max, centre,
 * touches: [ids], floating, specks, ranges:Set, nodes:Set }.
 */
export function computeParts(soup, { by = 'auto', minPart = 0.002, maxParts = 48 } = {}) {
  const { positions: p, indices, triCount, ranges, triRange, json } = soup;
  const { min, max } = bounds(p);
  const diag = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) || 1;
  const meshNodes = [...new Set(ranges.map(r => r.nodeIndex))];
  const mode = by === 'auto' ? (meshNodes.length >= 2 ? 'node' : 'island') : by;

  // Raw groups: one per node, or one per island.
  let rawOfTri;
  let rawCount;
  if (mode === 'node') {
    const ordinal = new Map(meshNodes.map((n, i) => [n, i]));
    rawOfTri = new Int32Array(triCount);
    for (let t = 0; t < triCount; t += 1) rawOfTri[t] = ordinal.get(ranges[triRange[t]].nodeIndex);
    rawCount = meshNodes.length;
  } else {
    const isl = islandOfTriangles(soup, diag);
    rawOfTri = isl.labels;
    rawCount = isl.count;
  }

  const raw = Array.from({ length: rawCount }, () => ({ tris: 0, area: 0, min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity], c: [0, 0, 0], ranges: new Set() }));
  let totalArea = 0;
  for (let t = 0; t < triCount; t += 1) {
    const g = raw[rawOfTri[t]];
    const a = indices[t * 3], b = indices[t * 3 + 1], c = indices[t * 3 + 2];
    const area = triArea(p, a, b, c);
    totalArea += area;
    g.tris += 1;
    g.area += area;
    g.ranges.add(triRange[t]);
    for (const v of [a, b, c]) {
      for (let k = 0; k < 3; k += 1) {
        const x = p[v * 3 + k];
        if (x < g.min[k]) g.min[k] = x;
        if (x > g.max[k]) g.max[k] = x;
        g.c[k] += x * area / 3;
      }
    }
  }
  totalArea = totalArea || 1;

  // Which raw groups are parts: by area, specks fold into a neighbour (islands only).
  const order = raw.map((_, i) => i).sort((x, y) => raw[y].area - raw[x].area || x - y);
  const cap = mode === 'node' ? 64 : maxParts;
  const significant = order.filter((g, rank) => rank < cap && (mode === 'node' || raw[g].area >= minPart * totalArea || rank === 0));
  const partOfRaw = new Int32Array(rawCount).fill(-1);
  significant.forEach((g, id) => { partOfRaw[g] = id; });

  // Contacts between raw groups (within 0.6% of the model's size).
  const tol = 0.006 * diag;
  const pairs = contacts(soup, rawOfTri, tol, totalArea);
  const touching = Array.from({ length: rawCount }, () => new Map());
  for (const [k, n] of pairs) {
    const [a, b] = k.split(',').map(Number);
    touching[a].set(b, n);
    touching[b].set(a, n);
  }

  // Specks: owner = the part they touch most (through other specks if need
  // be), else the part whose box is nearest.
  const owner = partOfRaw.slice();
  const boxDistance = (pt, g) => {
    let d = 0;
    for (let k = 0; k < 3; k += 1) {
      const lo = raw[g].min[k], hi = raw[g].max[k];
      const x = pt[k] < lo ? lo - pt[k] : (pt[k] > hi ? pt[k] - hi : 0);
      d += x * x;
    }
    return d;
  };
  const centreOf = g => raw[g].c.map(v => v / (raw[g].area || 1));
  let pending = order.filter(g => owner[g] < 0);
  for (let pass = 0; pass < 4 && pending.length; pass += 1) {
    const next = [];
    for (const g of pending) {
      let best = -1, bestN = 0;
      for (const [o, n] of touching[g]) if (owner[o] >= 0 && n > bestN) { best = owner[o]; bestN = n; }
      if (best >= 0) owner[g] = best; else next.push(g);
    }
    pending = next;
  }
  for (const g of pending) {
    const pt = centreOf(g);
    let best = 0, bestD = Infinity;
    significant.forEach((s, id) => { const d = boxDistance(pt, s); if (d < bestD) { bestD = d; best = id; } });
    owner[g] = best;
  }

  const partOfTri = new Int32Array(triCount);
  const speckOfTri = new Uint8Array(triCount);
  const floatingTri = new Uint8Array(triCount);
  const floatingRaw = raw.map((_, g) => touching[g].size === 0);
  for (let t = 0; t < triCount; t += 1) {
    const g = rawOfTri[t];
    partOfTri[t] = owner[g];
    if (partOfRaw[g] < 0) {
      speckOfTri[t] = 1;
      if (floatingRaw[g]) floatingTri[t] = 1;
    }
  }

  const parts = significant.map((g, id) => {
    const r = raw[g];
    const rangeList = [...r.ranges];
    const nodes = [...new Set(rangeList.map(i => ranges[i].nodeIndex))];
    const materials = [...new Set(rangeList.map(i => materialName(json, ranges[i])).filter(Boolean))];
    const touches = new Map();
    for (const [o, n] of touching[g]) {
      const part = partOfRaw[o];
      if (part >= 0 && part !== id) touches.set(part, (touches.get(part) || 0) + n);
    }
    return {
      id,
      name: nodes.map(n => nodeName(json, n)).join(' + '),
      materials,
      tris: r.tris,
      area: r.area,
      share: r.area / totalArea,
      min: r.min,
      max: r.max,
      centre: centreOf(g),
      touches: [...touches.entries()].sort((x, y) => y[1] - x[1]).map(([o]) => o),
      floating: touching[g].size === 0,
      specks: 0,
      speckArea: 0,
      nodes
    };
  });
  let speckCount = 0, speckArea = 0, floatingSpecks = 0;
  raw.forEach((r, g) => {
    if (partOfRaw[g] >= 0) return;
    speckCount += 1;
    speckArea += r.area;
    if (floatingRaw[g]) floatingSpecks += 1;
    parts[owner[g]].specks += 1;
    parts[owner[g]].speckArea += r.area;
  });

  return {
    by: mode,
    parts,
    partOfTri,
    speckOfTri,
    floatingTri,
    specks: { count: speckCount, share: speckArea / totalArea, floating: floatingSpecks },
    diag,
    totalArea,
    min,
    max
  };
}

// ---- seeing -------------------------------------------------------------------------------

function project(basis, x, y, z) {
  const { right, up, toward } = basis;
  return [
    x * right[0] + y * right[1] + z * right[2],
    x * up[0] + y * up[1] + z * up[2],
    x * toward[0] + y * toward[1] + z * toward[2]
  ];
}

/**
 * Rasterise triangle ids for a view, in renderTile's framing. Returns
 * { tri: Int32Array (pixel -> triangle, -1 = background), area: Float64Array
 * per triangle (projected pixels, both faces) } .
 */
function idRaster(soup, basis, extent, size) {
  const { positions: p, indices, triCount } = soup;
  const scale = (size * 0.5) / extent.half;
  const n = p.length / 3;
  const sx = new Float32Array(n), sy = new Float32Array(n), sz = new Float32Array(n);
  for (let v = 0; v < n; v += 1) {
    const q = project(basis, p[v * 3], p[v * 3 + 1], p[v * 3 + 2]);
    sx[v] = (q[0] - extent.cx) * scale + size / 2;
    sy[v] = size / 2 - (q[1] - extent.cy) * scale;
    sz[v] = q[2];
  }
  const tri = new Int32Array(size * size).fill(-1);
  const depth = new Float32Array(size * size).fill(-Infinity);
  const area = new Float64Array(triCount);
  for (let t = 0; t < triCount; t += 1) {
    const a = indices[t * 3], b = indices[t * 3 + 1], c = indices[t * 3 + 2];
    const ax = sx[a], ay = sy[a], bx = sx[b], by = sy[b], cx = sx[c], cy = sy[c];
    const signed = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    area[t] = Math.abs(signed) / 2;
    if (Math.abs(signed) < 1e-12) continue;
    const minX = Math.max(0, Math.floor(Math.min(ax, bx, cx)));
    const maxX = Math.min(size - 1, Math.ceil(Math.max(ax, bx, cx)));
    const minY = Math.max(0, Math.floor(Math.min(ay, by, cy)));
    const maxY = Math.min(size - 1, Math.ceil(Math.max(ay, by, cy)));
    if (minX > maxX || minY > maxY) continue;
    const inv = 1 / signed;
    for (let y = minY; y <= maxY; y += 1) {
      const py = y + 0.5;
      for (let x = minX; x <= maxX; x += 1) {
        const px = x + 0.5;
        const w0 = ((bx - px) * (cy - py) - (by - py) * (cx - px)) * inv;
        const w1 = ((cx - px) * (ay - py) - (cy - py) * (ax - px)) * inv;
        const w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const z = w0 * sz[a] + w1 * sz[b] + w2 * sz[c];
        const di = y * size + x;
        if (z <= depth[di]) continue;
        depth[di] = z;
        tri[di] = t;
      }
    }
  }
  return { tri, area };
}

const DEFAULT_FRAME = { forward: [0, 0, 1], up: [0, 1, 0], left: [1, 0, 0] };

/**
 * How much of each part can be seen from outside: 6 axis views, visible
 * pixels against half the projected area (a closed shape shows about half its
 * surface to any one view). ~1 = fully exposed, ~0 = hidden inside another.
 */
function visibility(soup, partOfTri, partCount, frame) {
  const views = ['front', 'back', 'left', 'right', 'top'];
  const bottom = { right: viewBasis(frame, 'top').right, up: viewBasis(frame, 'top').up.map(v => -v), toward: frame.up.map(v => -v) };
  const seen = new Float64Array(partCount);
  const total = new Float64Array(partCount);
  const size = 200;
  for (const basis of [...views.map(v => viewBasis(frame, v)), bottom]) {
    const extent = viewExtent(basis, [soup.positions]);
    const { tri, area } = idRaster(soup, basis, extent, size);
    for (let t = 0; t < area.length; t += 1) total[partOfTri[t]] += area[t];
    for (const t of tri) if (t >= 0) seen[partOfTri[t]] += 1;
  }
  return Array.from(seen, (s, i) => (total[i] > 0 ? Math.min(1, (2 * s) / total[i]) : 0));
}

function partColour(id) {
  return PALETTE[id % PALETTE.length];
}

/**
 * The parts image: every part in its own colour with its NUMBER on it, from
 * several views (numbers sit on the visible middle of the part in each view;
 * a part hidden in a view is not numbered there).
 */
export function renderParts(soup, info, { frame = DEFAULT_FRAME, views = ['front', 'left', 'three_quarter', 'top'], size = 380, highlight = null } = {}) {
  const { partOfTri } = info;
  const colours = new Float32Array(soup.vertexCount * 3);
  const dim = highlight ? new Set(highlight) : null;
  for (let t = 0; t < soup.triCount; t += 1) {
    const id = partOfTri[t];
    let c = partColour(id);
    if (dim && !dim.has(id)) c = [0.42, 0.42, 0.45];
    for (let k = 0; k < 3; k += 1) {
      const v = soup.indices[t * 3 + k];
      colours[v * 3] = c[0]; colours[v * 3 + 1] = c[1]; colours[v * 3 + 2] = c[2];
    }
  }
  const decimate = soup.triCount > 600000 ? Math.ceil(soup.triCount / 600000) : 1;
  const ground = [0, info.min[1], 0];
  const tiles = views.map((view) => {
    const basis = viewBasis(frame, view);
    const extent = viewExtent(basis, [soup.positions]);
    const { tri } = idRaster(soup, basis, extent, size);
    // Per part: the visible pixel nearest the mean of its visible pixels.
    const sum = new Map();
    for (let i = 0; i < tri.length; i += 1) {
      if (tri[i] < 0) continue;
      const id = partOfTri[tri[i]];
      const s = sum.get(id) || { x: 0, y: 0, n: 0 };
      s.x += i % size; s.y += Math.floor(i / size); s.n += 1;
      sum.set(id, s);
    }
    const labels = [];
    for (const [id, s] of sum) {
      if (s.n < 10 || (dim && !dim.has(id))) continue;
      const mx = s.x / s.n, my = s.y / s.n;
      let best = -1, bestD = Infinity;
      for (let i = 0; i < tri.length; i += 1) {
        if (tri[i] < 0 || partOfTri[tri[i]] !== id) continue;
        const d = (i % size - mx) ** 2 + (Math.floor(i / size) - my) ** 2;
        if (d < bestD) { bestD = d; best = tri[i]; }
      }
      if (best < 0) continue;
      const a = soup.indices[best * 3], b = soup.indices[best * 3 + 1], c = soup.indices[best * 3 + 2];
      const pnt = [0, 1, 2].map(k => (soup.positions[a * 3 + k] + soup.positions[b * 3 + k] + soup.positions[c * 3 + k]) / 3);
      const col = partColour(id);
      labels.push({ p: pnt, text: String(id), colour: col.map(v => Math.round(255 * Math.min(1, v * 1.25))) });
    }
    return renderTile({
      positions: soup.positions, indices: soup.indices, vertexColours: colours, basis, extent, size,
      groundPoint: ground, label: view.replace(/_/g, ' '), decimate, labels
    });
  });
  return composeGrid(tiles, 2).png;
}

/**
 * The full reading describe_mesh returns. `rig` (optional) = { rig, description }
 * from openRig: each part then says which bones move it.
 */
export function describeParts(buffer, { by = 'auto', minPart = 0.002, frame = null, rig = null, highlight = null, image = true } = {}) {
  const soup = readMeshSoup(buffer);
  const info = computeParts(soup, { by, minPart });
  const viewFrame = frame || DEFAULT_FRAME;
  const seen = visibility(soup, info.partOfTri, info.parts.length, viewFrame);
  const size = [0, 1, 2].map(k => info.max[k] - info.min[k]);
  const height = size[1] || 1;
  const horizontal = Math.max(size[0], size[2]) || 1;
  const rel = v => round(v, 3);

  const boneShares = rig ? partBones(soup, info, rig) : null;
  const rows = info.parts.map((part) => {
    const extent = [0, 1, 2].map(k => part.max[k] - part.min[k]);
    const atGround = part.min[1] <= info.min[1] + 0.01 * height;
    const flat = extent[1] < 0.12 * height && Math.max(extent[0], extent[2]) > 0.4 * horizontal;
    const row = {
      id: part.id,
      name: part.name,
      ...(part.materials.length ? { materials: part.materials } : {}),
      triangles: part.tris,
      share: round(part.share, 3),
      centre: part.centre.map(rel),
      size: extent.map(rel),
      visible: round(seen[part.id], 2),
      ...(part.touches.length ? { touches: part.touches.slice(0, 8) } : {}),
      ...(part.floating && info.parts.length > 1 ? { floating: true } : {}),
      ...(atGround && flat && info.parts.length > 1 ? { base: true } : {}),
      ...(part.specks ? { specks: part.specks } : {}),
      ...(boneShares ? { bones: boneShares[part.id] } : {}),
      ...(boneShares && !boneShares[part.id].length ? { static: true } : {})
    };
    return row;
  });

  const hints = [];
  const hidden = rows.filter(r => r.visible < 0.08 && rows.length > 1);
  if (hidden.length) hints.push(`Hidden inside another part: ${hidden.map(r => r.id).join(', ')} (teeth, eyes, an inner body under armour or clothing). They still move with whatever bone is nearest.`);
  const bases = rows.filter(r => r.base);
  if (bases.length) hints.push(`Flat plate under the model: ${bases.map(r => r.id).join(', ')} - a stand or ground that would be rigged as a limb. Delete it before rigging (edit_mesh_parts delete) unless it should stay.`);
  const floating = rows.filter(r => r.floating);
  if (floating.length) hints.push(`Touching nothing: ${floating.map(r => r.id).join(', ')}. build_rig reads only the biggest connected body, so a floating part gets no limb of its own - bind it to a bone (build_rig/rebind_weights parts {"id": "bone or chain"}) or move it into place.`);
  if (info.specks.floating) hints.push(`${info.specks.floating} floating speck(s) of debris - edit_mesh_parts deleteSpecks:"floating" removes them.`);
  if (info.by === 'island' && info.parts.length === 1) hints.push('One connected piece: no parts to separate. analyze_shape shows its limbs.');
  const stillParts = rows.filter(r => r.static);
  if (stillParts.length) hints.push(`Not attached to the skeleton - they stay still when it moves: ${stillParts.map(r => r.id).join(', ')}. build_rig replace:true with parts {"<id>": "<chain or bone>"} rigs them with the body (rebind_weights cannot bind a part that has no skin).`);
  if (boneShares) {
    // Props are small; a limb is supposed to bend.
    const split = rows.filter(r => r.bones && r.bones.length > 1 && r.share < 0.06 && r.bones[0].share < 0.85);
    if (split.length) hints.push(`Small parts spread over several bones (they will bend): ${split.map(r => r.id).join(', ')}. A rigid prop - weapon, helmet, plate, eye - should follow ONE bone: rebind_weights mode "parts".`);
  }

  return {
    by: info.by,
    parts: rows,
    specks: info.specks.count ? { count: info.specks.count, share: round(info.specks.share, 4), floating: info.specks.floating } : null,
    size: { x: rel(size[0]), y: rel(size[1]), z: rel(size[2]) },
    triangles: soup.triCount,
    hints,
    png: image ? renderParts(soup, info, { frame: viewFrame, highlight }) : null
  };
}

// ---- rig link -----------------------------------------------------------------------------

/**
 * Line soup ranges up with a rig's geometry ranges: by node/primitive when the
 * node indices survived, else by order (stripSkin and the rig writers keep the
 * order of mesh nodes and primitives but renumber nodes).
 */
export function matchRigRanges(soup, rigRanges) {
  const byKey = new Map(rigRanges.map(r => [`${r.nodeIndex}/${r.primitiveIndex}`, r]));
  const out = soup.ranges.map(r => {
    const m = byKey.get(`${r.nodeIndex}/${r.primitiveIndex}`);
    return m && m.count === r.count ? m : null;
  });
  if (out.every(Boolean)) return out;
  if (rigRanges.length === soup.ranges.length && rigRanges.every((r, i) => r.count === soup.ranges[i].count)) return rigRanges.slice();
  return out;
}

/**
 * Per part: joint -> how much of the part's SURFACE it moves (weights times
 * a third of each triangle's area - by vertex count, densely modelled
 * fingers would outvote the arm they hang from).
 */
function partBoneTally(soup, info, rig) {
  const g = rig.geometry;
  const matched = matchRigRanges(soup, g.ranges);
  const tallies = info.parts.map(() => new Map());
  const p = soup.positions;
  for (let t = 0; t < soup.triCount; t += 1) {
    const r = soup.triRange[t];
    const rr = matched[r];
    if (!rr) continue;
    const tally = tallies[info.partOfTri[t]];
    const a = soup.indices[t * 3], b = soup.indices[t * 3 + 1], c = soup.indices[t * 3 + 2];
    const share = triArea(p, a, b, c) / 3;
    if (!(share > 0)) continue;
    for (const v of [a, b, c]) {
      const gv = rr.offset + (v - soup.ranges[r].offset);
      for (let s = 0; s < 4; s += 1) {
        const j = g.joints[gv * 4 + s];
        const w = g.weights[gv * 4 + s];
        if (j >= 0 && w > 0) tally.set(j, (tally.get(j) || 0) + w * share);
      }
    }
  }
  return tallies;
}

/** Per part, the bones that move it most: [{ bone, chain, share }]. */
function partBones(soup, info, { rig, description }) {
  return partBoneTally(soup, info, rig).map((tally) => {
    const total = [...tally.values()].reduce((s, w) => s + w, 0) || 1;
    return [...tally.entries()].sort((x, y) => y[1] - x[1]).slice(0, 3)
      .filter(([, w]) => w / total >= 0.03)
      .map(([j, w]) => ({ bone: rig.joints[j].name, ...(description?.jointChain?.[j] ? { chain: description.jointChain[j] } : {}), share: round(w / total, 2) }));
  });
}

/**
 * The vertices of some parts, per soup range (local vertex indices). Used to
 * bind parts to bones after the soup has been rewritten as a rig.
 */
export function partVertices(soup, info, ids) {
  const want = new Set(ids);
  const perRange = new Map();
  for (let t = 0; t < soup.triCount; t += 1) {
    if (!want.has(info.partOfTri[t])) continue;
    const r = soup.triRange[t];
    if (!perRange.has(r)) perRange.set(r, new Set());
    const set = perRange.get(r);
    for (let k = 0; k < 3; k += 1) set.add(soup.indices[t * 3 + k] - soup.ranges[r].offset);
  }
  return [...perRange.entries()].map(([r, set]) => ({ range: r, vertices: Uint32Array.from(set) }));
}

/** Check part ids against a reading; throws a message naming the valid range. */
export function checkPartIds(info, ids, what = 'part') {
  for (const id of ids) {
    if (!Number.isInteger(id) || id < 0 || id >= info.parts.length) {
      throw new Error(`There is no ${what} ${id}: this mesh has parts 0-${info.parts.length - 1} (read by ${info.by}). Call describe_mesh to see them.`);
    }
  }
}

// ---- editing ------------------------------------------------------------------------------

function editable(json, bin) {
  return { json, parts: [bin ? Buffer.from(bin) : Buffer.alloc(0)], length: bin ? bin.length : 0 };
}

function appendAccessor(ed, values, { componentType, type, count, normalized = false, target = ARRAY_BUFFER, minMax = false }) {
  const comps = TYPE_COMPONENTS[type];
  const Typed = TYPED[componentType];
  const bytes = Typed.BYTES_PER_ELEMENT;
  const element = comps * bytes;
  // Vertex attributes must start every element on a 4-byte boundary.
  const stride = target === ARRAY_BUFFER ? Math.ceil(element / 4) * 4 : element;
  const buf = Buffer.alloc(stride * count);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const max = NORM_MAX[componentType];
  const write = {
    5120: (o, v) => view.setInt8(o, v), 5121: (o, v) => view.setUint8(o, v),
    5122: (o, v) => view.setInt16(o, v, true), 5123: (o, v) => view.setUint16(o, v, true),
    5125: (o, v) => view.setUint32(o, v, true), 5126: (o, v) => view.setFloat32(o, v, true)
  }[componentType];
  for (let i = 0; i < count; i += 1) {
    for (let c = 0; c < comps; c += 1) {
      let v = values[i * comps + c];
      if (componentType !== FLOAT) {
        if (normalized && max) v = Math.round(Math.max(componentType === 5120 || componentType === 5122 ? -1 : 0, Math.min(1, v)) * max);
        else v = Math.round(v);
      }
      write(i * stride + c * bytes, v);
    }
  }
  const pad = (4 - (ed.length % 4)) % 4;
  if (pad) { ed.parts.push(Buffer.alloc(pad)); ed.length += pad; }
  ed.json.bufferViews = ed.json.bufferViews || [];
  ed.json.bufferViews.push({
    buffer: 0, byteOffset: ed.length, byteLength: buf.length, target,
    ...(target === ARRAY_BUFFER && stride !== element ? { byteStride: stride } : {})
  });
  ed.parts.push(buf);
  ed.length += buf.length;
  const accessor = { bufferView: ed.json.bufferViews.length - 1, componentType, count, type, ...(normalized ? { normalized: true } : {}) };
  if (minMax) {
    const lo = new Array(comps).fill(Infinity);
    const hi = new Array(comps).fill(-Infinity);
    for (let i = 0; i < count; i += 1) for (let c = 0; c < comps; c += 1) { const v = values[i * comps + c]; if (v < lo[c]) lo[c] = v; if (v > hi[c]) hi[c] = v; }
    accessor.min = count ? lo : new Array(comps).fill(0);
    accessor.max = count ? hi : new Array(comps).fill(0);
  }
  ed.json.accessors.push(accessor);
  return ed.json.accessors.length - 1;
}

/**
 * Rewrite a primitive keeping `tris` (local triangle indices), with its
 * vertices compacted to the ones those triangles use and optionally moved by
 * a per-vertex local-space matrix. Returns the new primitive object.
 */
function rewritePrimitive(ed, bin, primitive, localIndices, tris, matrixOf, flipOf) {
  const json = ed.json;
  const remap = new Map();
  const order = [];
  for (const t of tris) for (let k = 0; k < 3; k += 1) {
    const v = localIndices[t * 3 + k];
    if (!remap.has(v)) { remap.set(v, order.length); order.push(v); }
  }
  const count = order.length;
  const moved = (name) => name === 'POSITION' || name === 'NORMAL' || name === 'TANGENT';
  const copyAttribute = (accessorIndex, name, isTarget = false) => {
    const { values, components, accessor } = readAccessor(json, bin, accessorIndex);
    const out = new Float64Array(count * components);
    const v3 = new THREE.Vector3();
    for (let i = 0; i < count; i += 1) {
      const src = order[i];
      for (let c = 0; c < components; c += 1) out[i * components + c] = values[src * components + c];
      const m = matrixOf ? matrixOf(src) : null;
      if (m && moved(name)) {
        v3.set(out[i * components], out[i * components + 1], out[i * components + 2]);
        if (name === 'POSITION' && !isTarget) v3.applyMatrix4(m.full);
        else if (name === 'POSITION') v3.applyMatrix3(m.linear);
        else v3.applyMatrix3(m.normal).normalize();
        out[i * components] = v3.x; out[i * components + 1] = v3.y; out[i * components + 2] = v3.z;
        if (name === 'TANGENT' && components === 4 && m.det < 0) out[i * components + 3] *= -1;
      }
    }
    return appendAccessor(ed, out, {
      componentType: accessor.componentType, type: accessor.type, count, normalized: Boolean(accessor.normalized),
      minMax: name === 'POSITION' || Boolean(accessor.min && accessor.max)
    });
  };
  const attributes = {};
  for (const [name, index] of Object.entries(primitive.attributes || {})) attributes[name] = copyAttribute(index, name);
  const targets = (primitive.targets || []).map(target => Object.fromEntries(
    Object.entries(target).map(([name, index]) => [name, copyAttribute(index, name, true)])
  ));
  const idx = new Uint32Array(tris.length * 3);
  tris.forEach((t, i) => {
    const a = remap.get(localIndices[t * 3]), b = remap.get(localIndices[t * 3 + 1]), c = remap.get(localIndices[t * 3 + 2]);
    // A mirrored part turns inside out unless its winding flips with it.
    if (flipOf && flipOf(localIndices[t * 3])) { idx[i * 3] = a; idx[i * 3 + 1] = c; idx[i * 3 + 2] = b; } else { idx[i * 3] = a; idx[i * 3 + 1] = b; idx[i * 3 + 2] = c; }
  });
  const indexType = count < 65536 ? USHORT : UINT;
  const indices = appendAccessor(ed, idx, { componentType: indexType, type: 'SCALAR', count: idx.length, target: ELEMENT_ARRAY_BUFFER });
  const out = { ...primitive, attributes, indices };
  if (targets.length) out.targets = targets;
  return out;
}

/** Drop accessors, views, meshes and bytes nothing references any more. */
function prune(json, binParts) {
  const bin = Buffer.concat(binParts);
  const usedMeshes = new Set((json.nodes || []).filter(n => n.mesh !== undefined).map(n => n.mesh));
  const meshMap = new Map();
  const meshes = [];
  (json.meshes || []).forEach((m, i) => { if (usedMeshes.has(i)) { meshMap.set(i, meshes.length); meshes.push(m); } });
  for (const n of json.nodes || []) if (n.mesh !== undefined) n.mesh = meshMap.get(n.mesh);
  json.meshes = meshes;

  const usedAcc = new Set();
  for (const m of json.meshes) for (const p of m.primitives || []) {
    for (const a of Object.values(p.attributes || {})) usedAcc.add(a);
    if (p.indices !== undefined) usedAcc.add(p.indices);
    for (const t of p.targets || []) for (const a of Object.values(t)) usedAcc.add(a);
  }
  for (const s of json.skins || []) if (s.inverseBindMatrices !== undefined) usedAcc.add(s.inverseBindMatrices);
  for (const a of json.animations || []) for (const s of a.samplers || []) { usedAcc.add(s.input); usedAcc.add(s.output); }
  const instancing = (json.nodes || []).map(n => n.extensions?.EXT_mesh_gpu_instancing?.attributes).filter(Boolean);
  for (const attrs of instancing) for (const a of Object.values(attrs)) usedAcc.add(a);
  const accMap = new Map();
  const accessors = [];
  (json.accessors || []).forEach((a, i) => { if (usedAcc.has(i)) { accMap.set(i, accessors.length); accessors.push(a); } });
  const usedViews = new Set();
  for (const a of accessors) {
    if (a.bufferView !== undefined) usedViews.add(a.bufferView);
    if (a.sparse) { usedViews.add(a.sparse.indices.bufferView); usedViews.add(a.sparse.values.bufferView); }
  }
  for (const img of json.images || []) if (img.bufferView !== undefined) usedViews.add(img.bufferView);
  // Views an extension points at (e.g. textures in an extension) are kept: an
  // unknown reference must not be cut.
  const scan = (o) => {
    if (!o || typeof o !== 'object') return;
    for (const [k, v] of Object.entries(o)) {
      if (k === 'bufferView' && Number.isInteger(v)) usedViews.add(v);
      else scan(v);
    }
  };
  scan(json.extensions);
  for (const m of json.meshes) for (const p of m.primitives || []) scan(p.extensions);
  const viewMap = new Map();
  const views = [];
  const chunks = [];
  let length = 0;
  (json.bufferViews || []).forEach((v, i) => {
    if (!usedViews.has(i) || (v.buffer ?? 0) !== 0) {
      if (usedViews.has(i)) { viewMap.set(i, views.length); views.push(v); }
      return;
    }
    const pad = (4 - (length % 4)) % 4;
    if (pad) { chunks.push(Buffer.alloc(pad)); length += pad; }
    const start = v.byteOffset || 0;
    chunks.push(bin.subarray(start, start + v.byteLength));
    viewMap.set(i, views.length);
    views.push({ ...v, byteOffset: length });
    length += v.byteLength;
  });
  const remapView = (o) => {
    if (!o || typeof o !== 'object') return;
    for (const [k, v] of Object.entries(o)) {
      if (k === 'bufferView' && Number.isInteger(v) && viewMap.has(v)) o[k] = viewMap.get(v);
      else remapView(v);
    }
  };
  for (const a of accessors) {
    if (a.bufferView !== undefined) a.bufferView = viewMap.get(a.bufferView);
    if (a.sparse) { a.sparse.indices.bufferView = viewMap.get(a.sparse.indices.bufferView); a.sparse.values.bufferView = viewMap.get(a.sparse.values.bufferView); }
  }
  for (const img of json.images || []) if (img.bufferView !== undefined) img.bufferView = viewMap.get(img.bufferView);
  remapView(json.extensions);
  for (const m of json.meshes) for (const p of m.primitives || []) remapView(p.extensions);
  json.accessors = accessors;
  json.bufferViews = views;
  const accRemap = i => accMap.get(i);
  for (const m of json.meshes) for (const p of m.primitives || []) {
    for (const k of Object.keys(p.attributes || {})) p.attributes[k] = accRemap(p.attributes[k]);
    if (p.indices !== undefined) p.indices = accRemap(p.indices);
    for (const t of p.targets || []) for (const k of Object.keys(t)) t[k] = accRemap(t[k]);
  }
  for (const s of json.skins || []) if (s.inverseBindMatrices !== undefined) s.inverseBindMatrices = accRemap(s.inverseBindMatrices);
  for (const a of json.animations || []) for (const s of a.samplers || []) { s.input = accRemap(s.input); s.output = accRemap(s.output); }
  for (const attrs of instancing) for (const k of Object.keys(attrs)) attrs[k] = accRemap(attrs[k]);
  const out = Buffer.concat(chunks);
  json.buffers = json.buffers && json.buffers.length ? json.buffers : [{}];
  json.buffers[0] = { ...json.buffers[0], byteLength: out.length };
  delete json.buffers[0].uri;
  return out;
}

function partsBox(info, ids) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const id of ids) for (let k = 0; k < 3; k += 1) {
    min[k] = Math.min(min[k], info.parts[id].min[k]);
    max[k] = Math.max(max[k], info.parts[id].max[k]);
  }
  return { min, max };
}

function transformMatrix(info, spec) {
  const box = partsBox(info, spec.parts);
  let pivot;
  if (Array.isArray(spec.pivot)) pivot = new THREE.Vector3().fromArray(spec.pivot);
  else if (spec.pivot === 'base') pivot = new THREE.Vector3((box.min[0] + box.max[0]) / 2, box.min[1], (box.min[2] + box.max[2]) / 2);
  else pivot = new THREE.Vector3((box.min[0] + box.max[0]) / 2, (box.min[1] + box.max[1]) / 2, (box.min[2] + box.max[2]) / 2);
  const t = new THREE.Vector3().fromArray(spec.translate || [0, 0, 0]);
  const r = (spec.rotate || [0, 0, 0]).map(d => THREE.MathUtils.degToRad(d));
  const s = typeof spec.scale === 'number' ? [spec.scale, spec.scale, spec.scale] : (spec.scale || [1, 1, 1]);
  if (spec.mirror) s[{ x: 0, y: 1, z: 2 }[spec.mirror]] *= -1;
  const m = new THREE.Matrix4().makeTranslation(-pivot.x, -pivot.y, -pivot.z);
  m.premultiply(new THREE.Matrix4().makeScale(s[0], s[1], s[2]));
  m.premultiply(new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(r[0], r[1], r[2], 'XYZ')));
  m.premultiply(new THREE.Matrix4().makeTranslation(pivot.x + t.x, pivot.y + t.y, pivot.z + t.z));
  return m;
}

/**
 * Apply part operations and return a new GLB. `ops`:
 *   delete: [ids]                      remove these parts (with their specks)
 *   keep: [ids]                        remove everything else
 *   deleteSpecks: "floating" | "all"   remove debris specks (island reading)
 *   transform: [{ parts, translate, rotate (deg XYZ), scale, mirror, pivot }]   world space
 *   separate: [{ parts, name }]        give these parts a node of their own
 *   rename: { id: name }               rename a part's node (node reading)
 */
export function editParts(buffer, { by = 'auto', minPart = 0.002 } = {}, ops = {}) {
  const soup = readMeshSoup(buffer);
  const info = computeParts(soup, { by, minPart });
  const { json } = soup;
  const bin = soup.bin;
  const all = [...(ops.delete || []), ...(ops.keep || []), ...(ops.transform || []).flatMap(t => t.parts || []),
    ...(ops.separate || []).flatMap(s => s.parts || []), ...Object.keys(ops.rename || {}).map(Number)];
  checkPartIds(info, all);
  if (ops.rename && Object.keys(ops.rename).length && info.by !== 'node') {
    throw new Error('rename names a part\'s NODE, and this mesh is read by islands (one node). Use separate [{parts, name}] to give a part a node and a name of its own.');
  }

  const removed = new Uint8Array(soup.triCount);
  const del = new Set(ops.delete || []);
  const keep = ops.keep && ops.keep.length ? new Set(ops.keep) : null;
  for (let t = 0; t < soup.triCount; t += 1) {
    const id = info.partOfTri[t];
    if (del.has(id) || (keep && !keep.has(id))) removed[t] = 1;
    else if (ops.deleteSpecks === 'all' && info.speckOfTri[t]) removed[t] = 1;
    else if (ops.deleteSpecks === 'floating' && info.floatingTri[t]) removed[t] = 1;
  }
  let removedCount = 0;
  for (const r of removed) removedCount += r;
  if (removedCount === soup.triCount) throw new Error('That would delete every triangle of the mesh.');

  // World-space matrix per part (transforms compose in the order given).
  const worldOfPart = new Map();
  for (const spec of ops.transform || []) {
    const m = transformMatrix(info, spec);
    for (const id of spec.parts) worldOfPart.set(id, (worldOfPart.get(id) || new THREE.Matrix4()).clone().premultiply(m));
  }
  const separateOfPart = new Map();
  (ops.separate || []).forEach((s, g) => { for (const id of s.parts) separateOfPart.set(id, g); });

  const ed = editable(json, bin);
  const worlds = nodeWorldMatrices(json);
  const report = { removedTriangles: removedCount, transformed: [...worldOfPart.keys()], separated: [], renamed: [] };

  // Per range: which local triangles stay, which leave for a separate node,
  // and the local-space matrix of each moved part.
  const newPrims = new Map(); // range -> primitive | null
  const sepPrims = new Map(); // group -> [{ prim, skin }]
  soup.ranges.forEach((range, r) => {
    const node = json.nodes[range.nodeIndex];
    const primitive = json.meshes[range.meshIndex].primitives[range.primitiveIndex];
    const stay = [];
    const leave = new Map();
    let changed = false;
    const local = new Uint32Array(range.triCount * 3);
    for (let i = 0; i < range.triCount * 3; i += 1) local[i] = soup.indices[range.triOffset * 3 + i] - range.offset;
    const partOfVertex = new Int32Array(range.count).fill(-1);
    for (let i = 0; i < range.triCount; i += 1) {
      const t = range.triOffset + i;
      const id = info.partOfTri[t];
      for (let k = 0; k < 3; k += 1) partOfVertex[local[i * 3 + k]] = id;
      if (removed[t]) { changed = true; continue; }
      if (worldOfPart.has(id)) changed = true;
      if (separateOfPart.has(id)) {
        changed = true;
        const g = separateOfPart.get(id);
        if (!leave.has(g)) leave.set(g, []);
        leave.get(g).push(i);
      } else {
        stay.push(i);
      }
    }
    if (!changed) return;
    // Local <-> world for this node (a skinned node's vertices are already world).
    const toWorld = range.skinned ? new THREE.Matrix4() : worlds[range.nodeIndex];
    const toLocal = toWorld.clone().invert();
    const cache = new Map();
    const matrixFor = (id, bake) => {
      const key = `${id}|${bake}`;
      if (cache.has(key)) return cache.get(key);
      const w = worldOfPart.get(id) || new THREE.Matrix4();
      // bake: the separated copy lives at the scene root (world space) unless skinned.
      const full = bake && !range.skinned ? w.clone().multiply(toWorld) : toLocal.clone().multiply(w).multiply(toWorld);
      const linear = new THREE.Matrix3().setFromMatrix4(full);
      const entry = { full, linear, normal: new THREE.Matrix3().getNormalMatrix(full), det: full.determinant() };
      cache.set(key, entry);
      return entry;
    };
    const identity = m => m.full.equals(new THREE.Matrix4());
    const stayMatrix = (v) => { const id = partOfVertex[v]; if (!worldOfPart.has(id)) return null; return matrixFor(id, false); };
    const flip = (bake) => (v) => { const id = partOfVertex[v]; const m = (worldOfPart.has(id) || bake) ? matrixFor(id, bake) : null; return Boolean(m && m.det < 0); };
    newPrims.set(r, stay.length ? rewritePrimitive(ed, bin, primitive, local, stay, stayMatrix, flip(false)) : null);
    for (const [g, list] of leave) {
      const leaveMatrix = (v) => { const m = matrixFor(partOfVertex[v], true); return identity(m) ? null : m; };
      const prim = rewritePrimitive(ed, bin, primitive, local, list, leaveMatrix, flip(true));
      if (!sepPrims.has(g)) sepPrims.set(g, []);
      sepPrims.get(g).push({ prim, skin: range.skinned ? node.skin : undefined });
    }
  });

  // Rebuild every mesh node that changed: one fresh mesh per node, so an
  // instanced mesh elsewhere keeps its own copy.
  const rangesOfNode = new Map();
  soup.ranges.forEach((range, r) => {
    if (!rangesOfNode.has(range.nodeIndex)) rangesOfNode.set(range.nodeIndex, []);
    rangesOfNode.get(range.nodeIndex).push(r);
  });
  for (const [nodeIndex, list] of rangesOfNode) {
    if (!list.some(r => newPrims.has(r))) continue;
    const node = json.nodes[nodeIndex];
    const mesh = json.meshes[node.mesh];
    const byPrim = new Map(list.map(r => [soup.ranges[r].primitiveIndex, r]));
    const primitives = [];
    (mesh.primitives || []).forEach((p, pi) => {
      const r = byPrim.get(pi);
      if (r === undefined || !newPrims.has(r)) { primitives.push(p); return; }
      const np = newPrims.get(r);
      if (np) primitives.push(np);
    });
    if (primitives.length) {
      json.meshes.push({ ...mesh, primitives });
      node.mesh = json.meshes.length - 1;
    } else {
      delete node.mesh;
      delete node.skin;
      delete node.weights;
    }
  }

  // Separated parts: a node per (group, skin), at the scene root.
  const scene = json.scenes[json.scene ?? 0];
  (ops.separate || []).forEach((s, g) => {
    const entries = sepPrims.get(g) || [];
    const bySkin = new Map();
    for (const e of entries) {
      const k = e.skin === undefined ? 'static' : `skin${e.skin}`;
      if (!bySkin.has(k)) bySkin.set(k, { skin: e.skin, prims: [] });
      bySkin.get(k).prims.push(e.prim);
    }
    let n = 0;
    for (const { skin, prims } of bySkin.values()) {
      const name = (s.name || `part_${s.parts.join('_')}`) + (n ? `_${n}` : '');
      n += 1;
      json.meshes.push({ name, primitives: prims });
      json.nodes.push({ name, mesh: json.meshes.length - 1, ...(skin !== undefined ? { skin } : {}) });
      scene.nodes = [...(scene.nodes || []), json.nodes.length - 1];
      report.separated.push({ name, parts: s.parts, triangles: prims.reduce((sum, p) => sum + json.accessors[p.indices].count / 3, 0) });
    }
  });

  if (ops.rename) {
    for (const [id, name] of Object.entries(ops.rename)) {
      for (const nodeIndex of info.parts[Number(id)].nodes) {
        json.nodes[nodeIndex].name = name;
        report.renamed.push({ part: Number(id), name });
      }
    }
  }

  const out = prune(json, ed.parts);
  return { buffer: serializeGlb(json, out), report, before: info };
}

/**
 * The bone a CHAIN label stands for when a part is held by it: the deepest
 * bone of the chain that other chains branch from (an arm -> the hand its
 * fingers hang from, a leg -> the foot, a spine -> the chest), else its last
 * bone that carries weight (a tail tip, a head), never an end marker.
 */
function chainHoldBone(rig, description, chain) {
  const index = new Map(chain.bones.map((b, i) => [rig.jointByName.get(b), i]));
  let hub = -1;
  for (const other of description.chains || []) {
    if (other === chain || !other.bones.length) continue;
    const base = rig.joints[rig.jointByName.get(other.bones[0])];
    const at = base ? index.get(base.parent) : undefined;
    if (at !== undefined && at > hub) hub = at;
  }
  if (hub >= 0) return chain.bones[hub];
  const weighted = new Float64Array(rig.joints.length);
  const g = rig.geometry;
  for (let i = 0; i < g.joints.length; i += 1) if (g.joints[i] >= 0) weighted[g.joints[i]] += g.weights[i];
  for (let i = chain.bones.length - 1; i >= 0; i -= 1) {
    const j = rig.jointByName.get(chain.bones[i]);
    if (weighted[j] > 1e-6 && !/(^|_)end$|leaf/i.test(chain.bones[i])) return chain.bones[i];
  }
  return chain.bones[0];
}

/**
 * Parts -> bones assignment for a rig: { id: "auto" | bone | chain label }.
 * "auto" (or "rigid") = the bone that moves most of the part's surface now;
 * a chain label = the bone that chain holds things with (chainHoldBone).
 * Returns [{ part, members: [{range, vertices}], bone }] for bindRigid.
 */
export function resolvePartBones(soup, info, assign, { rig, description }) {
  const out = [];
  let tallies = null;
  for (const [key, value] of Object.entries(assign)) {
    const id = Number(key);
    checkPartIds(info, [id]);
    let bone;
    const v = String(value || 'auto');
    if (v === 'auto' || v === 'rigid') {
      tallies = tallies || partBoneTally(soup, info, rig);
      const best = [...tallies[id].entries()].sort((x, y) => y[1] - x[1])[0];
      if (!best) throw new Error(`Part ${id} is not skinned to this skeleton, so there is no bone it follows now - name one.`);
      bone = rig.joints[best[0]].name;
    } else if (rig.jointByName.has(v)) {
      bone = v;
    } else {
      const chain = (description?.chains || []).find(c => c.label.toLowerCase() === v.toLowerCase());
      if (!chain) {
        const labels = (description?.chains || []).map(c => c.label).join(', ');
        throw new Error(`Part ${id}: "${v}" is neither a bone nor a chain. Chains: ${labels}. Or use "auto" (the bone that moves most of it now).`);
      }
      bone = chainHoldBone(rig, description, chain);
    }
    out.push({ part: id, members: partVertices(soup, info, [id]), bone });
  }
  return out;
}
