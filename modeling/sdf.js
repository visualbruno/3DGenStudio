// Signed distance fields for the `blend` op: shapes melted together like clay.
//
//   meshDistanceField  distance to any closed triangle mesh: a BVH finds the
//                      nearest triangle, the angle-weighted pseudonormal of the
//                      nearest feature (face, edge or vertex) gives the sign.
//   blendField         smooth union of several fields (+ smooth carving).
//   extractSurface     the zero level set as a closed triangle mesh. An octree
//                      skips every block the distance proves empty, so only a
//                      thin band around the surface is evaluated (manifold's
//                      own levelSet evaluates the WHOLE grid through a JS
//                      callback: 0.5 s at 1 cm for a character, 8x per halving).
//                      Cells are split into 6 tetrahedra the same way
//                      everywhere (Kuhn), so the surface is always watertight
//                      and 2-manifold - no marching-cubes ambiguity.
//
// Sign convention: NEGATIVE inside, positive outside.

const SQRT3 = Math.sqrt(3);

/** Distance from a point to an axis-aligned box (0 inside). */
export function boxDistance(b, x, y, z) {
  const dx = Math.max(b.min[0] - x, 0, x - b.max[0]);
  const dy = Math.max(b.min[1] - y, 0, y - b.max[1]);
  const dz = Math.max(b.min[2] - z, 0, z - b.max[2]);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

// ---- distance to a closed mesh ----------------------------------------------------

/** Merge vertices at the same position, so neighbouring faces share them. */
function weld(positions, indices) {
  const map = new Map();
  const out = [];
  const remap = new Uint32Array(positions.length / 3);
  for (let i = 0; i < remap.length; i += 1) {
    const x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2];
    const key = `${Math.round(x * 1e7)},${Math.round(y * 1e7)},${Math.round(z * 1e7)}`;
    let id = map.get(key);
    if (id === undefined) { id = out.length / 3; map.set(key, id); out.push(x, y, z); }
    remap[i] = id;
  }
  const tris = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i += 1) tris[i] = remap[indices[i]];
  return { pos: Float64Array.from(out), tris };
}

/**
 * A distance field for a closed (outward-wound) triangle mesh.
 * Returns { bounds, distance(x, y, z) }.
 */
export function meshDistanceField(positions, indices) {
  const { pos, tris } = weld(positions, indices);
  const triCount = tris.length / 3;
  const nv = pos.length / 3;

  // Pseudonormals: faces, edges (sum of the two faces), vertices (angle-weighted).
  const faceN = new Float64Array(triCount * 3);
  const vertN = new Float64Array(nv * 3);
  const edgeIndex = new Map();
  const edgeN = [];
  const triEdges = new Int32Array(triCount * 3);
  const edgeKey = (a, b) => (a < b ? a * nv + b : b * nv + a);
  for (let t = 0; t < triCount; t += 1) {
    const ia = tris[t * 3], ib = tris[t * 3 + 1], ic = tris[t * 3 + 2];
    const ax = pos[ia * 3], ay = pos[ia * 3 + 1], az = pos[ia * 3 + 2];
    const bx = pos[ib * 3], by = pos[ib * 3 + 1], bz = pos[ib * 3 + 2];
    const cx = pos[ic * 3], cy = pos[ic * 3 + 1], cz = pos[ic * 3 + 2];
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    faceN[t * 3] = nx; faceN[t * 3 + 1] = ny; faceN[t * 3 + 2] = nz;
    const corner = (p, q, r) => {
      const e1x = pos[q * 3] - pos[p * 3], e1y = pos[q * 3 + 1] - pos[p * 3 + 1], e1z = pos[q * 3 + 2] - pos[p * 3 + 2];
      const e2x = pos[r * 3] - pos[p * 3], e2y = pos[r * 3 + 1] - pos[p * 3 + 1], e2z = pos[r * 3 + 2] - pos[p * 3 + 2];
      const l = (Math.hypot(e1x, e1y, e1z) * Math.hypot(e2x, e2y, e2z)) || 1;
      const ang = Math.acos(Math.max(-1, Math.min(1, (e1x * e2x + e1y * e2y + e1z * e2z) / l)));
      vertN[p * 3] += ang * nx; vertN[p * 3 + 1] += ang * ny; vertN[p * 3 + 2] += ang * nz;
    };
    corner(ia, ib, ic); corner(ib, ic, ia); corner(ic, ia, ib);
    [[ia, ib], [ib, ic], [ic, ia]].forEach(([p, q], e) => {
      const key = edgeKey(p, q);
      let id = edgeIndex.get(key);
      if (id === undefined) { id = edgeN.length / 3; edgeIndex.set(key, id); edgeN.push(0, 0, 0); }
      edgeN[id * 3] += nx; edgeN[id * 3 + 1] += ny; edgeN[id * 3 + 2] += nz;
      triEdges[t * 3 + e] = id;
    });
  }

  // BVH over triangle boxes: median split on the longest axis, 4 per leaf.
  const order = new Uint32Array(triCount);
  const cen = new Float64Array(triCount * 3);
  const tbox = new Float64Array(triCount * 6);
  for (let t = 0; t < triCount; t += 1) {
    order[t] = t;
    for (let c = 0; c < 3; c += 1) {
      const a = pos[tris[t * 3] * 3 + c], b = pos[tris[t * 3 + 1] * 3 + c], d = pos[tris[t * 3 + 2] * 3 + c];
      tbox[t * 6 + c] = Math.min(a, b, d);
      tbox[t * 6 + 3 + c] = Math.max(a, b, d);
      cen[t * 3 + c] = (a + b + d) / 3;
    }
  }
  const maxNodes = Math.max(1, 2 * Math.ceil(triCount / 2));
  const nMin = new Float64Array(maxNodes * 3);
  const nMax = new Float64Array(maxNodes * 3);
  const nLeft = new Int32Array(maxNodes);
  const nStart = new Int32Array(maxNodes);
  const nCount = new Int32Array(maxNodes);
  let nodeCount = 0;
  const build = (start, count) => {
    const node = nodeCount;
    nodeCount += 1;
    for (let c = 0; c < 3; c += 1) { nMin[node * 3 + c] = Infinity; nMax[node * 3 + c] = -Infinity; }
    for (let i = start; i < start + count; i += 1) {
      const t = order[i];
      for (let c = 0; c < 3; c += 1) {
        if (tbox[t * 6 + c] < nMin[node * 3 + c]) nMin[node * 3 + c] = tbox[t * 6 + c];
        if (tbox[t * 6 + 3 + c] > nMax[node * 3 + c]) nMax[node * 3 + c] = tbox[t * 6 + 3 + c];
      }
    }
    if (count <= 4) {
      nLeft[node] = -1; nStart[node] = start; nCount[node] = count;
      return node;
    }
    let axis = 0;
    let span = -1;
    for (let c = 0; c < 3; c += 1) {
      const s = nMax[node * 3 + c] - nMin[node * 3 + c];
      if (s > span) { span = s; axis = c; }
    }
    const slice = Array.from(order.subarray(start, start + count)).sort((p, q) => cen[p * 3 + axis] - cen[q * 3 + axis]);
    order.set(slice, start);
    const half = count >> 1;
    build(start, half);
    nLeft[node] = node + 1; // left child follows its parent
    nStart[node] = build(start + half, count - half); // right child index
    nCount[node] = 0;
    return node;
  };
  if (triCount) build(0, triCount);

  const bounds = triCount
    ? { min: [nMin[0], nMin[1], nMin[2]], max: [nMax[0], nMax[1], nMax[2]] }
    : { min: [0, 0, 0], max: [0, 0, 0] };
  const stack = new Int32Array(256);
  const boxD2 = (node, x, y, z) => {
    const dx = Math.max(nMin[node * 3] - x, 0, x - nMax[node * 3]);
    const dy = Math.max(nMin[node * 3 + 1] - y, 0, y - nMax[node * 3 + 1]);
    const dz = Math.max(nMin[node * 3 + 2] - z, 0, z - nMax[node * 3 + 2]);
    return dx * dx + dy * dy + dz * dz;
  };

  function distance(px, py, pz) {
    if (!triCount) return Infinity;
    let best = Infinity, bestT = -1, bestRegion = 0, qx = 0, qy = 0, qz = 0;
    let sp = 0;
    stack[sp++] = 0;
    while (sp) {
      const node = stack[--sp];
      if (boxD2(node, px, py, pz) >= best) continue;
      if (nLeft[node] < 0) {
        for (let i = nStart[node]; i < nStart[node] + nCount[node]; i += 1) {
          const t = order[i];
          const ia = tris[t * 3] * 3, ib = tris[t * 3 + 1] * 3, ic = tris[t * 3 + 2] * 3;
          const ax = pos[ia], ay = pos[ia + 1], az = pos[ia + 2];
          const abx = pos[ib] - ax, aby = pos[ib + 1] - ay, abz = pos[ib + 2] - az;
          const acx = pos[ic] - ax, acy = pos[ic + 1] - ay, acz = pos[ic + 2] - az;
          const apx = px - ax, apy = py - ay, apz = pz - az;
          // Closest point on the triangle (Ericson, Real-Time Collision Detection 5.1.5).
          let cx, cy, cz, region;
          const d1 = abx * apx + aby * apy + abz * apz;
          const d2 = acx * apx + acy * apy + acz * apz;
          if (d1 <= 0 && d2 <= 0) { cx = ax; cy = ay; cz = az; region = 1; } else {
            const bpx = px - pos[ib], bpy = py - pos[ib + 1], bpz = pz - pos[ib + 2];
            const d3 = abx * bpx + aby * bpy + abz * bpz;
            const d4 = acx * bpx + acy * bpy + acz * bpz;
            if (d3 >= 0 && d4 <= d3) { cx = pos[ib]; cy = pos[ib + 1]; cz = pos[ib + 2]; region = 2; } else {
              const vc = d1 * d4 - d3 * d2;
              if (vc <= 0 && d1 >= 0 && d3 <= 0) {
                const v = d1 / (d1 - d3);
                cx = ax + v * abx; cy = ay + v * aby; cz = az + v * abz; region = 4;
              } else {
                const cpx = px - pos[ic], cpy = py - pos[ic + 1], cpz = pz - pos[ic + 2];
                const d5 = abx * cpx + aby * cpy + abz * cpz;
                const d6 = acx * cpx + acy * cpy + acz * cpz;
                if (d6 >= 0 && d5 <= d6) { cx = pos[ic]; cy = pos[ic + 1]; cz = pos[ic + 2]; region = 3; } else {
                  const vb = d5 * d2 - d1 * d6;
                  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
                    const w = d2 / (d2 - d6);
                    cx = ax + w * acx; cy = ay + w * acy; cz = az + w * acz; region = 6;
                  } else {
                    const va = d3 * d6 - d5 * d4;
                    if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
                      const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
                      cx = pos[ib] + w * (pos[ic] - pos[ib]); cy = pos[ib + 1] + w * (pos[ic + 1] - pos[ib + 1]); cz = pos[ib + 2] + w * (pos[ic + 2] - pos[ib + 2]);
                      region = 5;
                    } else {
                      const denom = 1 / (va + vb + vc);
                      const v = vb * denom, w = vc * denom;
                      cx = ax + abx * v + acx * w; cy = ay + aby * v + acy * w; cz = az + abz * v + acz * w;
                      region = 0;
                    }
                  }
                }
              }
            }
          }
          const dx = px - cx, dy = py - cy, dz = pz - cz;
          const d2sq = dx * dx + dy * dy + dz * dz;
          if (d2sq < best) { best = d2sq; bestT = t; bestRegion = region; qx = cx; qy = cy; qz = cz; }
        }
      } else {
        const l = nLeft[node], r = nStart[node];
        const dl = boxD2(l, px, py, pz), dr = boxD2(r, px, py, pz);
        // Push the farther child first so the nearer one is searched first.
        if (dl < dr) { if (dr < best) stack[sp++] = r; if (dl < best) stack[sp++] = l; } else { if (dl < best) stack[sp++] = l; if (dr < best) stack[sp++] = r; }
      }
    }
    let nx, ny, nz;
    if (bestRegion === 0) { nx = faceN[bestT * 3]; ny = faceN[bestT * 3 + 1]; nz = faceN[bestT * 3 + 2]; } else if (bestRegion <= 3) {
      const v = tris[bestT * 3 + bestRegion - 1] * 3;
      nx = vertN[v]; ny = vertN[v + 1]; nz = vertN[v + 2];
    } else {
      // Regions 4, 5, 6 = edges ab, bc, ca = this triangle's edges 0, 1, 2.
      const e = triEdges[bestT * 3 + bestRegion - 4] * 3;
      nx = edgeN[e]; ny = edgeN[e + 1]; nz = edgeN[e + 2];
    }
    const side = (px - qx) * nx + (py - qy) * ny + (pz - qz) * nz;
    const d = Math.sqrt(best);
    return side < 0 ? -d : d;
  }

  return { bounds, distance, triangles: triCount };
}

// ---- smooth union ------------------------------------------------------------------

/** Polynomial smooth minimum: like min, rounded over a band of width k. */
export function smin(a, b, k) {
  if (!(k > 0)) return Math.min(a, b);
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}

/**
 * Smooth union of fields, with `carve` fields smoothly subtracted.
 * Each field: { bounds, distance(x, y, z) }.
 */
export function blendField(fields, radius, carve = [], carveRadius = radius) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const f of fields) {
    for (let c = 0; c < 3; c += 1) { min[c] = Math.min(min[c], f.bounds.min[c]); max[c] = Math.max(max[c], f.bounds.max[c]); }
  }
  // Blending only adds material in the joins, at most radius / 4 outside the union.
  const pad = Math.max(0, radius) * 0.25;
  const bounds = { min: min.map(v => v - pad), max: max.map(v => v + pad) };
  const k = Math.max(0, radius);
  const kc = Math.max(0, carveRadius);
  function distance(x, y, z) {
    let d = Infinity;
    for (const f of fields) {
      // Outside a field's box its distance is at least the box distance, so a
      // field farther than d + k cannot change the smooth minimum. Inside the
      // box there is no such bound (the point may be deep inside): evaluate.
      const bd = boxDistance(f.bounds, x, y, z);
      if (bd > 0 && bd >= d + k) continue;
      d = smin(d, f.distance(x, y, z), k);
    }
    if (carve.length) {
      let c = Infinity;
      for (const f of carve) {
        const bd = boxDistance(f.bounds, x, y, z);
        if (bd > 0 && bd >= Math.min(c, kc - d)) continue;
        c = Math.min(c, f.distance(x, y, z));
      }
      if (c < Infinity) d = -smin(-d, c, kc);
    }
    return d;
  }
  return { bounds, distance };
}

// ---- surface extraction --------------------------------------------------------------

// Kuhn split of a cube into 6 tetrahedra along the 0-7 diagonal. Corner c is
// at (c & 1, (c >> 1) & 1, (c >> 2) & 1).
const CUBE_EDGES = [];
for (let c = 0; c < 8; c += 1) for (const bit of [1, 2, 4]) if (!(c & bit)) CUBE_EDGES.push([c, c | bit]);

const EDGE_INDEX = new Int8Array(64).fill(-1);
CUBE_EDGES.forEach(([a, b], i) => { EDGE_INDEX[a * 8 + b] = i; EDGE_INDEX[b * 8 + a] = i; });
// The 6 cube faces as corner cycles.
const FACES = [];
for (const [bit, o1, o2] of [[1, 2, 4], [2, 1, 4], [4, 1, 2]]) {
  for (const base of [0, bit]) FACES.push([base, base | o1, base | o1 | o2, base | o2]);
}

const TETS = [
  [0, 1, 3, 7], [0, 1, 5, 7], [0, 2, 3, 7], [0, 2, 6, 7], [0, 4, 5, 7], [0, 4, 6, 7]
];

/**
 * The zero level set of a field as a closed triangle mesh.
 *   cell       grid spacing (metres)
 *   maxCells   refuse (throw) beyond this many surface cells
 *   lipschitz  how much faster than a true distance the field may change
 *              (1 for distance fields; sculpt brushes that swell or flatten
 *              stretch it): blocks are only skipped when that is safe
 * Returns { positions, indices, cells, evaluations }.
 */
export function extractSurface(field, { cell, maxCells = 800000, lipschitz = 1 } = {}) {
  if (!(cell > 0)) throw new Error('cell size must be positive');
  const b = field.bounds;
  const pad = 2 * cell;
  const origin = b.min.map(v => v - pad);
  const n = [0, 1, 2].map(c => Math.max(1, Math.ceil((b.max[c] - b.min[c] + 2 * pad) / cell)));
  const [nx, ny, nz] = n;
  const px = nx + 1, py = ny + 1;
  let evaluations = 0;
  const evalAt = (i, j, k) => {
    evaluations += 1;
    return field.distance(origin[0] + i * cell, origin[1] + j * cell, origin[2] + k * cell);
  };

  // Octree over cells: a block whose centre is farther from the surface than
  // its half-diagonal cannot contain any of it.
  let size = 1;
  while (size < Math.max(nx, ny, nz)) size *= 2;
  const active = [];
  const stack = [[0, 0, 0, size]];
  while (stack.length) {
    const [i, j, k, s] = stack.pop();
    if (i >= nx || j >= ny || k >= nz) continue;
    const half = s / 2;
    evaluations += 1;
    const d = field.distance(origin[0] + (i + half) * cell, origin[1] + (j + half) * cell, origin[2] + (k + half) * cell);
    if (Math.abs(d) > s * cell * SQRT3 * 0.5 * 1.05 * Math.max(1, lipschitz) + 1e-12) continue;
    if (s === 1) {
      active.push(i, j, k);
      if (active.length / 3 > maxCells) {
        throw new Error(`the surface needs more than ${maxCells} cells at detail ${cell} m - raise detail (a coarser grid)`);
      }
      continue;
    }
    for (let c = 0; c < 8; c += 1) stack.push([i + (c & 1) * half, j + ((c >> 1) & 1) * half, k + ((c >> 2) & 1) * half, half]);
  }

  // Corner values, each grid point once.
  const values = new Map();
  const valueOf = (key, i, j, k) => {
    let v = values.get(key);
    if (v === undefined) { v = evalAt(i, j, k); values.set(key, v); }
    return v;
  };

  const nets = surfaceNets(active, valueOf, { origin, cell, px, py, nx, ny });
  if (nets) return { ...nets, cells: active.length / 3, evaluations, method: 'nets' };

  const positions = [];
  const indices = [];
  const vertexOf = new Map();
  const gridCount = px * py * (nz + 1);
  const cornerKey = new Array(8);
  const cornerVal = new Array(8);
  const cornerPos = new Array(8);
  const edgeVertex = (ca, cb) => {
    const ka = cornerKey[ca], kb = cornerKey[cb];
    const key = ka < kb ? ka * gridCount + kb : kb * gridCount + ka;
    let id = vertexOf.get(key);
    if (id !== undefined) return id;
    const va = cornerVal[ca], vb = cornerVal[cb];
    // Never exactly on a corner: two edges would then share a position.
    const t = Math.min(0.999, Math.max(0.001, va / (va - vb)));
    const pa = cornerPos[ca], pb = cornerPos[cb];
    id = positions.length / 3;
    positions.push(pa[0] + (pb[0] - pa[0]) * t, pa[1] + (pb[1] - pa[1]) * t, pa[2] + (pb[2] - pa[2]) * t);
    vertexOf.set(key, id);
    return id;
  };
  const emit = (a, b2, c, inside, outside) => {
    // Wind the triangle so its normal points from the inside corners to the outside ones.
    const pa = positions, ia = a * 3, ib = b2 * 3, ic = c * 3;
    const ux = pa[ib] - pa[ia], uy = pa[ib + 1] - pa[ia + 1], uz = pa[ib + 2] - pa[ia + 2];
    const vx = pa[ic] - pa[ia], vy = pa[ic + 1] - pa[ia + 1], vz = pa[ic + 2] - pa[ia + 2];
    const nx2 = uy * vz - uz * vy, ny2 = uz * vx - ux * vz, nz2 = ux * vy - uy * vx;
    let rx = 0, ry = 0, rz = 0;
    for (const o of outside) { rx += cornerPos[o][0] / outside.length; ry += cornerPos[o][1] / outside.length; rz += cornerPos[o][2] / outside.length; }
    for (const q of inside) { rx -= cornerPos[q][0] / inside.length; ry -= cornerPos[q][1] / inside.length; rz -= cornerPos[q][2] / inside.length; }
    if (nx2 * rx + ny2 * ry + nz2 * rz < 0) indices.push(a, c, b2); else indices.push(a, b2, c);
  };

  for (let q = 0; q < active.length; q += 3) {
    const i0 = active[q], j0 = active[q + 1], k0 = active[q + 2];
    for (let c = 0; c < 8; c += 1) {
      const i = i0 + (c & 1), j = j0 + ((c >> 1) & 1), k = k0 + ((c >> 2) & 1);
      const key = i + px * (j + py * k);
      cornerKey[c] = key;
      cornerVal[c] = valueOf(key, i, j, k);
      cornerPos[c] = [origin[0] + i * cell, origin[1] + j * cell, origin[2] + k * cell];
    }
    for (const tet of TETS) {
      const inside = [];
      const outside = [];
      for (const c of tet) (cornerVal[c] < 0 ? inside : outside).push(c);
      if (!inside.length || !outside.length) continue;
      if (inside.length === 1 || inside.length === 3) {
        const lone = inside.length === 1 ? inside[0] : outside[0];
        const others = inside.length === 1 ? outside : inside;
        emit(edgeVertex(lone, others[0]), edgeVertex(lone, others[1]), edgeVertex(lone, others[2]), inside, outside);
      } else {
        const [a, b2] = inside;
        const [c, d] = outside;
        const v1 = edgeVertex(a, c), v2 = edgeVertex(a, d), v3 = edgeVertex(b2, d), v4 = edgeVertex(b2, c);
        emit(v1, v2, v3, inside, outside);
        emit(v1, v3, v4, inside, outside);
      }
    }
  }
  return { positions: Float64Array.from(positions), indices: Uint32Array.from(indices), cells: active.length / 3, evaluations, method: 'tetrahedra' };
}

/**
 * Surface nets: one vertex per surface loop in a cell (the mean of its edge
 * crossings), one quad per grid edge with a sign change. About 2 triangles a
 * cell against ~4.6 for marching tetrahedra, and well shaped.
 *
 * A cell usually holds one disc of surface, but two sheets can pass through
 * one cell (two limbs close together). The surface's trace on the cell's faces
 * is a set of closed loops: each loop gets its own vertex, so the mesh stays
 * 2-manifold. A face with all 4 edges crossed is resolved by the bilinear
 * saddle value (asymptotic decider) - it depends on that face's 4 values only,
 * so the two cells sharing the face always agree.
 * Returns null if a neighbour cell is missing (then tetrahedra take over).
 */
function surfaceNets(active, valueOf, { origin, cell, px, py, nx, ny }) {
  const cellKey = (i, j, k) => i + nx * (j + ny * k);
  const cellVerts = new Map(); // cell key -> Int32Array(12): vertex per cube edge
  const positions = [];
  const vals = new Float64Array(8);
  const crossings = [];
  const link = new Int8Array(24); // two neighbours per cube edge
  const linkCount = new Int8Array(12);
  const loopOf = new Int8Array(12);
  for (let q = 0; q < active.length; q += 3) {
    const i0 = active[q], j0 = active[q + 1], k0 = active[q + 2];
    let mask = 0;
    for (let c = 0; c < 8; c += 1) {
      const i = i0 + (c & 1), j = j0 + ((c >> 1) & 1), k = k0 + ((c >> 2) & 1);
      vals[c] = valueOf(i + px * (j + py * k), i, j, k);
      if (vals[c] < 0) mask |= 1 << c;
    }
    if (mask === 0 || mask === 255) continue;
    linkCount.fill(0);
    const join = (e1, e2) => {
      link[e1 * 2 + linkCount[e1]++] = e2;
      link[e2 * 2 + linkCount[e2]++] = e1;
    };
    for (const f of FACES) {
      const fe = [];
      for (let m = 0; m < 4; m += 1) {
        const a = f[m], b = f[(m + 1) % 4];
        if ((vals[a] < 0) !== (vals[b] < 0)) fe.push(m);
      }
      const edge = m => EDGE_INDEX[f[m] * 8 + f[(m + 1) % 4]];
      if (fe.length === 2) join(edge(fe[0]), edge(fe[1]));
      else if (fe.length === 4) {
        const [v0, v1, v2, v3] = f.map(c => vals[c]);
        const den = v0 + v2 - v1 - v3;
        const saddle = Math.abs(den) > 1e-30 ? (v0 * v2 - v1 * v3) / den : v0;
        if ((saddle < 0) === (v0 < 0)) { join(edge(0), edge(1)); join(edge(2), edge(3)); } else { join(edge(3), edge(0)); join(edge(1), edge(2)); }
      }
    }
    const verts = new Int32Array(12).fill(-1);
    loopOf.fill(-1);
    for (let e = 0; e < 12; e += 1) {
      if (!linkCount[e] || loopOf[e] >= 0) continue;
      // Walk the loop through e; its vertex is the mean of its crossings.
      let sx = 0, sy = 0, sz = 0, count = 0;
      const members = [];
      let prev = -1, cur = e;
      for (let guard = 0; guard < 13; guard += 1) {
        loopOf[cur] = 1;
        members.push(cur);
        const [a, b] = CUBE_EDGES[cur];
        const t = vals[a] / (vals[a] - vals[b]);
        sx += (a & 1) + ((b & 1) - (a & 1)) * t;
        sy += ((a >> 1) & 1) + (((b >> 1) & 1) - ((a >> 1) & 1)) * t;
        sz += ((a >> 2) & 1) + (((b >> 2) & 1) - ((a >> 2) & 1)) * t;
        count += 1;
        const next = link[cur * 2] === prev ? link[cur * 2 + 1] : link[cur * 2];
        prev = cur;
        cur = next;
        if (cur === e) break;
      }
      const id = positions.length / 3;
      positions.push(origin[0] + (i0 + sx / count) * cell, origin[1] + (j0 + sy / count) * cell, origin[2] + (k0 + sz / count) * cell);
      for (const m of members) verts[m] = id;
    }
    cellVerts.set(cellKey(i0, j0, k0), verts);
    crossings.push(i0, j0, k0);
  }
  const indices = [];
  // The 4 cells around the grid edge leaving a cell's corner 0 along x, y, z;
  // in each, that grid edge is the cube edge between corners lo and lo | bit.
  const AROUND = [1, 2, 4].map((bit) => {
    const others = [1, 2, 4].filter(b => b !== bit);
    const offs = [[0, 0], [1, 0], [1, 1], [0, 1]];
    return {
      bit,
      cells: offs.map(([s1, s2]) => {
        const d = [0, 0, 0];
        d[Math.log2(others[0])] = -s1;
        d[Math.log2(others[1])] = -s2;
        const lo = (s1 ? others[0] : 0) | (s2 ? others[1] : 0);
        return { d, edge: EDGE_INDEX[lo * 8 + (lo | bit)] };
      })
    };
  });
  const p = i => [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]];
  for (let q = 0; q < crossings.length; q += 3) {
    const i0 = crossings[q], j0 = crossings[q + 1], k0 = crossings[q + 2];
    const v0 = valueOf(i0 + px * (j0 + py * k0), i0, j0, k0);
    for (const { bit, cells } of AROUND) {
      const i1 = i0 + (bit & 1), j1 = j0 + ((bit >> 1) & 1), k1 = k0 + ((bit >> 2) & 1);
      const v1 = valueOf(i1 + px * (j1 + py * k1), i1, j1, k1);
      if ((v0 < 0) === (v1 < 0)) continue;
      const quad = [];
      for (const { d, edge } of cells) {
        const verts = cellVerts.get(cellKey(i0 + d[0], j0 + d[1], k0 + d[2]));
        if (!verts || verts[edge] < 0) return null;
        quad.push(verts[edge]);
      }
      // Winding from TOPOLOGY, not from the triangles' geometric normals: the
      // cells come in a fixed turn around the edge (its normal is +x, -y, +z
      // for edges along x, y, z), and the face must point from the edge's
      // inside end to its outside end. Deciding per triangle by geometry
      // broke on folded quads (fingers pressed on a palm): neighbouring
      // triangles disagreed and the mesh was not a solid.
      const turn = bit === 2 ? -1 : 1;
      const order = turn * (v0 < 0 ? 1 : -1) > 0 ? quad : [quad[0], quad[3], quad[2], quad[1]];
      const [a, b, c, d] = order.map(p);
      const diag = (u, w) => (u[0] - w[0]) ** 2 + (u[1] - w[1]) ** 2 + (u[2] - w[2]) ** 2;
      if (diag(a, c) <= diag(b, d)) indices.push(order[0], order[1], order[2], order[0], order[2], order[3]);
      else indices.push(order[0], order[1], order[3], order[1], order[2], order[3]);
    }
  }
  return { positions: Float64Array.from(positions), indices: Uint32Array.from(indices) };
}

// ---- exact fields for primitives ---------------------------------------------------
// Much cheaper than a mesh query (~0.05 us against ~2 us), and exact. Shapes
// carry one through placement, mirror, copies and unions (ops.js); anything
// else falls back to meshDistanceField.

const boundsOf = (min, max) => ({ min, max });

export function sdfSphere(r) {
  return { bounds: boundsOf([-r, -r, -r], [r, r, r]), distance: (x, y, z) => Math.sqrt(x * x + y * y + z * z) - r };
}

/** Round cone: the hull of a sphere r1 at a and r2 at b (a capsule when r1 = r2). */
export function sdfRoundCone(a, b, r1, r2) {
  const bax = b[0] - a[0], bay = b[1] - a[1], baz = b[2] - a[2];
  const l2 = bax * bax + bay * bay + baz * baz;
  const rr = r1 - r2;
  const a2 = l2 - rr * rr;
  const bounds = boundsOf([0, 1, 2].map(c => Math.min(a[c] - r1, b[c] - r2)), [0, 1, 2].map(c => Math.max(a[c] + r1, b[c] + r2)));
  if (!(a2 > 1e-14)) {
    // One sphere swallows the other: the bigger sphere is the shape.
    const [cx, cy, cz, r] = r1 >= r2 ? [a[0], a[1], a[2], r1] : [b[0], b[1], b[2], r2];
    return { bounds, distance: (x, y, z) => Math.hypot(x - cx, y - cy, z - cz) - r };
  }
  const il2 = 1 / l2;
  return {
    bounds,
    distance(x, y, z) {
      // Inigo Quilez, "distance functions": sdRoundCone (one square root).
      const pax = x - a[0], pay = y - a[1], paz = z - a[2];
      const yy = pax * bax + pay * bay + paz * baz;
      const zz = yy - l2;
      const qx = pax * l2 - bax * yy, qy = pay * l2 - bay * yy, qz = paz * l2 - baz * yy;
      const x2 = qx * qx + qy * qy + qz * qz;
      const y2 = yy * yy * l2;
      const z2 = zz * zz * l2;
      const k = Math.sign(rr) * rr * rr * x2;
      if (Math.sign(zz) * a2 * z2 > k) return Math.sqrt(x2 + z2) * il2 - r2;
      if (Math.sign(yy) * a2 * y2 < k) return Math.sqrt(x2 + y2) * il2 - r1;
      return (Math.sqrt(x2 * a2 * il2) + yy * rr) * il2 - r1;
    }
  };
}

/** Box of half-size h centred on the origin, every edge rounded by r. */
export function sdfRoundBox(h, r) {
  const bx = h[0] - r, by = h[1] - r, bz = h[2] - r;
  return {
    bounds: boundsOf([-h[0], -h[1], -h[2]], [h[0], h[1], h[2]]),
    distance(x, y, z) {
      const qx = Math.abs(x) - bx, qy = Math.abs(y) - by, qz = Math.abs(z) - bz;
      const ox = Math.max(qx, 0), oy = Math.max(qy, 0), oz = Math.max(qz, 0);
      return Math.sqrt(ox * ox + oy * oy + oz * oz) + Math.min(Math.max(qx, qy, qz), 0) - r;
    }
  };
}

/** Capped cone from a (radius ra) to b (radius rb): cylinders and frustums. */
export function sdfCappedCone(a, b, ra, rb) {
  const bax = b[0] - a[0], bay = b[1] - a[1], baz = b[2] - a[2];
  const baba = bax * bax + bay * bay + baz * baz;
  const rba = rb - ra;
  const kk = rba * rba + baba;
  const R = Math.max(ra, rb);
  return {
    bounds: boundsOf([0, 1, 2].map(c => Math.min(a[c], b[c]) - R), [0, 1, 2].map(c => Math.max(a[c], b[c]) + R)),
    distance(x, y, z) {
      // Inigo Quilez, "distance functions": sdCappedCone.
      const pax = x - a[0], pay = y - a[1], paz = z - a[2];
      const papa = pax * pax + pay * pay + paz * paz;
      const paba = (pax * bax + pay * bay + paz * baz) / baba;
      const xr = Math.sqrt(Math.max(0, papa - paba * paba * baba));
      const cax = Math.max(0, xr - (paba < 0.5 ? ra : rb));
      const cay = Math.abs(paba - 0.5) - 0.5;
      const f = Math.min(1, Math.max(0, (rba * (xr - ra) + paba * baba) / kk));
      const cbx = xr - ra - f * rba;
      const cby = paba - f;
      const s = cbx < 0 && cay < 0 ? -1 : 1;
      return s * Math.sqrt(Math.min(cax * cax + cay * cay * baba, cbx * cbx + cby * cby * baba));
    }
  };
}

/** Torus around the Z axis: ring radius R, tube radius r. */
export function sdfTorusZ(R, r) {
  return {
    bounds: boundsOf([-R - r, -R - r, -r], [R + r, R + r, r]),
    distance: (x, y, z) => Math.hypot(Math.hypot(x, y) - R, z) - r
  };
}

/**
 * A round tube through points with a radius per point: a chain of round
 * cones, cut flat at the two ends (like the tube mesh) unless closed.
 */
export function sdfTube(points, radii, closed) {
  const segs = [];
  const count = closed ? points.length : points.length - 1;
  for (let i = 0; i < count; i += 1) {
    const j = (i + 1) % points.length;
    segs.push(sdfRoundCone(points[i], points[j], radii[i], radii[j]));
  }
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const s of segs) for (let c = 0; c < 3; c += 1) { min[c] = Math.min(min[c], s.bounds.min[c]); max[c] = Math.max(max[c], s.bounds.max[c]); }
  const plane = (p, q) => {
    const d = [q[0] - p[0], q[1] - p[1], q[2] - p[2]];
    const l = Math.hypot(d[0], d[1], d[2]) || 1;
    return [d[0] / l, d[1] / l, d[2] / l, q];
  };
  // End planes through the first and last point, normals pointing outward.
  const startPlane = closed ? null : plane(points[1], points[0]);
  const endPlane = closed ? null : plane(points[points.length - 2], points[points.length - 1]);
  return {
    bounds: boundsOf(min, max),
    distance(x, y, z) {
      let d = Infinity;
      for (const s of segs) {
        const bd = boxDistance(s.bounds, x, y, z);
        if (bd > 0 && bd >= d) continue; // see blendField: no bound inside a box
        const v = s.distance(x, y, z);
        if (v < d) d = v;
      }
      if (startPlane) {
        const [nx, ny, nz, p] = startPlane;
        d = Math.max(d, (x - p[0]) * nx + (y - p[1]) * ny + (z - p[2]) * nz);
        const [mx, my, mz, q] = endPlane;
        d = Math.max(d, (x - q[0]) * mx + (y - q[1]) * my + (z - q[2]) * mz);
      }
      return d;
    }
  };
}

export function sdfUnion(fields) {
  if (fields.length === 1) return fields[0];
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const f of fields) for (let c = 0; c < 3; c += 1) { min[c] = Math.min(min[c], f.bounds.min[c]); max[c] = Math.max(max[c], f.bounds.max[c]); }
  return {
    bounds: boundsOf(min, max),
    distance(x, y, z) {
      let d = Infinity;
      for (const f of fields) {
        const bd = boxDistance(f.bounds, x, y, z);
        if (bd > 0 && bd >= d) continue;
        const v = f.distance(x, y, z);
        if (v < d) d = v;
      }
      return d;
    }
  };
}

/** Smallest singular value of the 3x3 part of a column-major 4x4 matrix. */
function minSingular(m) {
  // Eigenvalues of the symmetric A^T A (Smith's closed form).
  const c0 = [m[0], m[1], m[2]], c1 = [m[4], m[5], m[6]], c2 = [m[8], m[9], m[10]];
  const d = (u, v) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
  const a11 = d(c0, c0), a22 = d(c1, c1), a33 = d(c2, c2), a12 = d(c0, c1), a13 = d(c0, c2), a23 = d(c1, c2);
  const p1 = a12 * a12 + a13 * a13 + a23 * a23;
  if (p1 < 1e-18 * (a11 + a22 + a33) ** 2) return Math.sqrt(Math.min(a11, a22, a33));
  const q = (a11 + a22 + a33) / 3;
  const p2 = (a11 - q) ** 2 + (a22 - q) ** 2 + (a33 - q) ** 2 + 2 * p1;
  const p = Math.sqrt(p2 / 6);
  const b11 = (a11 - q) / p, b22 = (a22 - q) / p, b33 = (a33 - q) / p, b12 = a12 / p, b13 = a13 / p, b23 = a23 / p;
  const det = b11 * (b22 * b33 - b23 * b23) - b12 * (b12 * b33 - b23 * b13) + b13 * (b12 * b23 - b22 * b13);
  const r = Math.max(-1, Math.min(1, det / 2));
  const phi = Math.acos(r) / 3;
  const smallest = q + 2 * p * Math.cos(phi + (2 * Math.PI) / 3);
  return Math.sqrt(Math.max(0, smallest));
}

/**
 * A field moved by an affine matrix (column-major 4x4). Non-uniform scale
 * keeps the surface exact but distances only bounded (scaled by the smallest
 * singular value), which is what the extractor's culling needs.
 */
export function sdfTransform(field, m) {
  const det = m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2]);
  if (!(Math.abs(det) > 1e-18)) return null;
  const inv = 1 / det;
  // Inverse of the 3x3 part (rows of the inverse).
  const i00 = (m[5] * m[10] - m[9] * m[6]) * inv, i01 = (m[8] * m[6] - m[4] * m[10]) * inv, i02 = (m[4] * m[9] - m[8] * m[5]) * inv;
  const i10 = (m[9] * m[2] - m[1] * m[10]) * inv, i11 = (m[0] * m[10] - m[8] * m[2]) * inv, i12 = (m[8] * m[1] - m[0] * m[9]) * inv;
  const i20 = (m[1] * m[6] - m[5] * m[2]) * inv, i21 = (m[4] * m[2] - m[0] * m[6]) * inv, i22 = (m[0] * m[5] - m[4] * m[1]) * inv;
  const tx = m[12], ty = m[13], tz = m[14];
  const s = minSingular(m);
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let c = 0; c < 8; c += 1) {
    const p = [c & 1 ? field.bounds.max[0] : field.bounds.min[0], c & 2 ? field.bounds.max[1] : field.bounds.min[1], c & 4 ? field.bounds.max[2] : field.bounds.min[2]];
    const w = [0, 1, 2].map(r => m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r]);
    for (let k = 0; k < 3; k += 1) { min[k] = Math.min(min[k], w[k]); max[k] = Math.max(max[k], w[k]); }
  }
  return {
    bounds: boundsOf(min, max),
    distance(x, y, z) {
      const px = x - tx, py = y - ty, pz = z - tz;
      return field.distance(i00 * px + i01 * py + i02 * pz, i10 * px + i11 * py + i12 * pz, i20 * px + i21 * py + i22 * pz) * s;
    }
  };
}

/** A field built on first use (bounds known up front). */
export function lazyField(bounds, make) {
  let impl = null;
  return { bounds, distance: (x, y, z) => (impl || (impl = make())).distance(x, y, z) };
}

// ---- sculpting ------------------------------------------------------------------------
// Brush strokes on a shape's field: the sculpt op projects each stroke onto
// the surface, then these turn it into field edits - clay added along a line,
// a groove dug, an area swelled, planed or softened - and the result is meshed
// like a blend.

/** Round cones through points with a radius each, round at both ends (a brush stroke). */
export function sdfStroke(points, radii) {
  if (points.length === 1) {
    const [cx, cy, cz] = points[0];
    const r = radii[0];
    return { bounds: boundsOf([cx - r, cy - r, cz - r], [cx + r, cy + r, cz + r]), distance: (x, y, z) => Math.hypot(x - cx, y - cy, z - cz) - r };
  }
  const segs = [];
  for (let i = 0; i < points.length - 1; i += 1) segs.push(sdfRoundCone(points[i], points[i + 1], radii[i], radii[i + 1]));
  return sdfUnion(segs);
}

/** Unit outward normal of a field at a point (central differences). */
export function fieldNormal(field, p, h) {
  const [x, y, z] = p;
  const gx = field.distance(x + h, y, z) - field.distance(x - h, y, z);
  const gy = field.distance(x, y + h, z) - field.distance(x, y - h, z);
  const gz = field.distance(x, y, z + h) - field.distance(x, y, z - h);
  const l = Math.hypot(gx, gy, gz);
  return l > 1e-12 ? [gx / l, gy / l, gz / l] : null;
}

/**
 * March a ray (unit dir) into a field until it meets the surface. Fields are
 * lower bounds of the true distance, so a step of the field value never
 * jumps through a wall. Returns { hit, point, t } - on a miss, the point of
 * closest approach and its distance.
 */
export function traceRay(field, origin, dir, maxT, eps = 1e-5) {
  let t = 0;
  let best = { t: 0, d: Infinity };
  for (let i = 0; i < 4000 && t <= maxT; i += 1) {
    const x = origin[0] + dir[0] * t, y = origin[1] + dir[1] * t, z = origin[2] + dir[2] * t;
    const d = field.distance(x, y, z);
    if (d < best.d) best = { t, d };
    if (d < eps) return { hit: true, t, point: [x, y, z], distance: d };
    t += Math.max(d, eps * 0.5);
  }
  const p = [0, 1, 2].map(c => origin[c] + dir[c] * best.t);
  return { hit: false, t: best.t, point: p, distance: best.d };
}

/** The surface point nearest p (a few Newton steps along the field's normal). */
export function closestSurfacePoint(field, p, h = 1e-4) {
  let q = p.slice();
  for (let i = 0; i < 6; i += 1) {
    const d = field.distance(q[0], q[1], q[2]);
    const n = fieldNormal(field, q, h);
    if (!n || Math.abs(d) < h * 0.05) break;
    q = [q[0] - n[0] * d, q[1] - n[1] * d, q[2] - n[2] * d];
  }
  return q;
}

const falloff = s => (s <= 0 ? 0 : s >= 1 ? 1 : s * s * (3 - 2 * s));

/**
 * A field with brushes applied in order. Each brush:
 *   { type: 'add' | 'carve', tool: field, k }        smooth union / smooth subtraction
 *   { type: 'inflate', area: field, radius, amount } push the surface out (amount < 0: in)
 *   { type: 'flatten', area, radius, strength, plane: [px, py, pz, nx, ny, nz] }
 *   { type: 'smooth', area, radius, strength }
 * `area` is the stroke as round cones (negative inside); its depth sets the
 * brush's strength, so a tapered stroke fades at its ends.
 * Returns { bounds, distance, lipschitz }.
 */
export function sculptField(base, brushes) {
  let field = base;
  let lipschitz = 1;
  for (const brush of brushes) {
    const prev = field;
    if (brush.type === 'add' || brush.type === 'carve') {
      const tool = brush.tool;
      const k = brush.k;
      const add = brush.type === 'add';
      const tb = tool.bounds;
      const min = add ? [0, 1, 2].map(c => Math.min(prev.bounds.min[c], tb.min[c])) : prev.bounds.min;
      const max = add ? [0, 1, 2].map(c => Math.max(prev.bounds.max[c], tb.max[c])) : prev.bounds.max;
      field = {
        bounds: boundsOf(min, max),
        distance(x, y, z) {
          const d = prev.distance(x, y, z);
          // Farther from the tool than d + k (or than the band) changes nothing.
          const bd = boxDistance(tb, x, y, z);
          if (bd > 0 && bd >= (add ? d + k : k - d)) return d;
          const t = tool.distance(x, y, z);
          return add ? smin(d, t, k) : -smin(-d, t, k);
        }
      };
      continue;
    }
    const area = brush.area;
    const ab = area.bounds;
    const r = brush.radius;
    const weight = (x, y, z) => {
      if (boxDistance(ab, x, y, z) > 0) return 0;
      return falloff(-area.distance(x, y, z) / r);
    };
    if (brush.type === 'inflate') {
      const a = brush.amount;
      lipschitz = Math.max(lipschitz, 1 + (1.5 * Math.abs(a)) / r);
      const grow = Math.max(0, a);
      field = {
        bounds: boundsOf(prev.bounds.min.map(v => v - grow), prev.bounds.max.map(v => v + grow)),
        distance(x, y, z) {
          const d = prev.distance(x, y, z);
          const w = weight(x, y, z);
          return w > 0 ? d - a * w : d;
        }
      };
    } else if (brush.type === 'flatten') {
      const [px, py, pz, nx, ny, nz] = brush.plane;
      const s = brush.strength;
      lipschitz = Math.max(lipschitz, 1 + (1.5 * s * (2 * r + (brush.spread || 0))) / r);
      field = {
        bounds: prev.bounds,
        distance(x, y, z) {
          const d = prev.distance(x, y, z);
          const w = weight(x, y, z) * s;
          if (!(w > 0)) return d;
          const dp = (x - px) * nx + (y - py) * ny + (z - pz) * nz;
          return d + (dp - d) * w;
        }
      };
    } else if (brush.type === 'smooth') {
      const s = brush.strength;
      const h = r * 0.5;
      lipschitz = Math.max(lipschitz, 1 + 0.75 * s);
      field = {
        bounds: prev.bounds,
        distance(x, y, z) {
          const d = prev.distance(x, y, z);
          const w = weight(x, y, z) * s;
          if (!(w > 0)) return d;
          const avg = (prev.distance(x + h, y, z) + prev.distance(x - h, y, z) + prev.distance(x, y + h, z)
            + prev.distance(x, y - h, z) + prev.distance(x, y, z + h) + prev.distance(x, y, z - h)) / 6;
          return d + (avg - d) * w;
        }
      };
    } else {
      throw new Error(`unknown brush ${brush.type}`);
    }
  }
  return { bounds: field.bounds, distance: field.distance, lipschitz };
}

/**
 * Smooth union of many groups of small fields (hair: a group per lock, a
 * field per lock segment) through one bounding-volume tree. A query finds the
 * nearest segment, then only the groups within the blend band of it - the
 * same value as blending every group, at a fraction of the cost when there
 * are thousands of overlapping segments.
 */
export function sdfForest(groups, k) {
  const items = [];
  groups.forEach((group, g) => { for (const f of group) items.push({ f, g, b: f.bounds }); });
  if (!items.length) throw new Error('nothing to blend');
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const it of items) for (let c = 0; c < 3; c += 1) { min[c] = Math.min(min[c], it.b.min[c]); max[c] = Math.max(max[c], it.b.max[c]); }
  // Tree nodes: { b, left, right } or { b, items }.
  const build = (list) => {
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (const it of list) for (let c = 0; c < 3; c += 1) { lo[c] = Math.min(lo[c], it.b.min[c]); hi[c] = Math.max(hi[c], it.b.max[c]); }
    const node = { b: { min: lo, max: hi } };
    if (list.length <= 4) { node.items = list; return node; }
    const axis = [0, 1, 2].reduce((best, c) => (hi[c] - lo[c] > hi[best] - lo[best] ? c : best), 0);
    const centre = it => it.b.min[axis] + it.b.max[axis];
    list.sort((p, q) => centre(p) - centre(q));
    const half = list.length >> 1;
    node.left = build(list.slice(0, half));
    node.right = build(list.slice(half));
    return node;
  };
  const root = build(items);
  const groupMin = new Float64Array(groups.length).fill(Infinity);
  const touched = [];
  const stack = [];
  const dist = [];
  return {
    bounds: boundsOf(min, max),
    distance(x, y, z) {
      // Pass 1: the nearest segment, nearer branches first so the bound
      // tightens early.
      let best = Infinity;
      let bestGroup = -1;
      stack.length = 0;
      dist.length = 0;
      stack.push(root);
      dist.push(boxDistance(root.b, x, y, z));
      while (stack.length) {
        const node = stack.pop();
        if (dist.pop() >= best) continue;
        if (node.items) {
          for (const it of node.items) {
            if (boxDistance(it.b, x, y, z) >= best) continue;
            const v = it.f.distance(x, y, z);
            if (v < best) { best = v; bestGroup = it.g; }
          }
        } else {
          const dl = boxDistance(node.left.b, x, y, z), dr = boxDistance(node.right.b, x, y, z);
          if (dl < dr) { stack.push(node.right, node.left); dist.push(dr, dl); } else { stack.push(node.left, node.right); dist.push(dl, dr); }
        }
      }
      if (!(k > 0)) return best;
      // Well outside the blend band only a lower bound matters (the mesher
      // skips space with it): a chain of smooth unions lowers the nearest
      // value by less than k.
      if (best > 2 * k) return best - k;
      // Pass 2: every group within best + k, then blend those.
      const limit = best + k;
      touched.length = 0;
      stack.length = 0;
      stack.push(root);
      while (stack.length) {
        const node = stack.pop();
        if (boxDistance(node.b, x, y, z) >= limit) continue;
        if (node.items) {
          for (const it of node.items) {
            if (boxDistance(it.b, x, y, z) >= limit) continue;
            const v = it.f.distance(x, y, z);
            if (v < groupMin[it.g]) {
              if (groupMin[it.g] === Infinity) touched.push(it.g);
              groupMin[it.g] = v;
            }
          }
        } else stack.push(node.left, node.right);
      }
      // A squashed segment's value can be below its box distance, so pass 2
      // may skip the nearest one: keep it.
      if (bestGroup >= 0 && groupMin[bestGroup] === Infinity) { groupMin[bestGroup] = best; touched.push(bestGroup); }
      let d = Infinity;
      for (const g of touched) { d = smin(d, groupMin[g], k); groupMin[g] = Infinity; }
      return d;
    }
  };
}
