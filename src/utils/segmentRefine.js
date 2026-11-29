// Smart Segmentation boundary refinement on the FULL-resolution mesh.
//
// The analysis runs on a ~3000-face proxy and every original face takes the
// label of the proxy face it maps to, so a part boundary follows the proxy's
// triangle edges: a staircase several faces tall on a dense mesh, crossing
// creases instead of running along them. This module moves each boundary onto
// the cheapest nearby path on the real mesh.
//
// For every pair of touching parts A | B:
//   1. take the faces of A and B within `rings` face-rings of their shared
//      border (the band);
//   2. tie the band's outer rim on A's side to a source and on B's side to a
//      sink;
//   3. give every mesh edge between two band faces a capacity equal to the
//      cost of a boundary there -- its length, discounted when the edge is a
//      concave crease (the same "minima rule" the analysis uses: parts meet in
//      valleys, never over a bulge);
//   4. the minimum s-t cut is the cheapest border through the band.
//
// The cut prefers creases and, all else equal, the SHORTEST route, so it also
// straightens the staircase. Same idea as python-server autouv/border.py,
// which does it for UV chart borders.
//
// Pure arrays, no three.js: the Node side (animation/rigid.js, Auto UV
// follow-parts) can use it too.

// ---------------------------------------------------------------------------
// Surface: welded face adjacency with a boundary cost per edge
// ---------------------------------------------------------------------------

/**
 * Face adjacency of an indexed triangle mesh, welded by POSITION (the editable
 * geometry is split along UV seams, and a boundary must be free to cross a UV
 * seam). Build once per geometry.
 *
 * @param {ArrayLike<number>} positions xyz per vertex
 * @param {ArrayLike<number>} index three vertex ids per face
 * @param {{ convexEta?: number, creaseGain?: number }} [options]
 *   convexEta: weight of a convex fold relative to a concave one (the analysis
 *   default 0.12). creaseGain: how much cheaper a fully folded concave crease
 *   is than a flat edge (cost / (1 + creaseGain * fold)).
 */
export function buildSegmentSurface(positions, index, { convexEta = 0.12, creaseGain = 8 } = {}) {
  const faceCount = Math.floor(index.length / 3)
  const vertexCount = Math.floor(positions.length / 3)

  // --- weld by quantised position ---------------------------------------
  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  for (let v = 0; v < vertexCount; v += 1) {
    const x = positions[v * 3], y = positions[v * 3 + 1], z = positions[v * 3 + 2]
    if (x < minX) minX = x; if (x > maxX) maxX = x
    if (y < minY) minY = y; if (y > maxY) maxY = y
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
  }
  const diag = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) || 1
  const quantum = diag * 1e-6
  const weld = new Int32Array(vertexCount)
  const seen = new Map()
  for (let v = 0; v < vertexCount; v += 1) {
    const key = `${Math.round(positions[v * 3] / quantum)},${Math.round(positions[v * 3 + 1] / quantum)},${Math.round(positions[v * 3 + 2] / quantum)}`
    const hit = seen.get(key)
    if (hit === undefined) { seen.set(key, v); weld[v] = v } else weld[v] = hit
  }

  // --- face normals / centres -------------------------------------------
  const normal = new Float64Array(faceCount * 3)
  const centre = new Float64Array(faceCount * 3)
  for (let f = 0; f < faceCount; f += 1) {
    const a = index[f * 3] * 3, b = index[f * 3 + 1] * 3, c = index[f * 3 + 2] * 3
    const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2]
    const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2]
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx
    const len = Math.hypot(nx, ny, nz) || 1
    normal[f * 3] = nx / len; normal[f * 3 + 1] = ny / len; normal[f * 3 + 2] = nz / len
    centre[f * 3] = (positions[a] + positions[b] + positions[c]) / 3
    centre[f * 3 + 1] = (positions[a + 1] + positions[b + 1] + positions[c + 1]) / 3
    centre[f * 3 + 2] = (positions[a + 2] + positions[b + 2] + positions[c + 2]) / 3
  }

  // --- edge -> faces ----------------------------------------------------
  // Only manifold pairs become adjacency (an edge shared by exactly two
  // faces); fins and non-manifold fans are left out, as in the analysis.
  const edgeFaces = new Map()
  for (let f = 0; f < faceCount; f += 1) {
    for (let k = 0; k < 3; k += 1) {
      const p = weld[index[f * 3 + k]], q = weld[index[f * 3 + ((k + 1) % 3)]]
      if (p === q) continue
      const key = p < q ? p * vertexCount + q : q * vertexCount + p
      const slot = edgeFaces.get(key)
      if (slot === undefined) edgeFaces.set(key, [f, -1, p, q])
      else if (slot[1] === -1) slot[1] = f
      else slot[1] = -2
    }
  }

  const fa = [], fb = [], cost = []
  for (const [f1, f2, p, q] of edgeFaces.values()) {
    if (f2 < 0) continue
    const length = Math.hypot(
      positions[p * 3] - positions[q * 3],
      positions[p * 3 + 1] - positions[q * 3 + 1],
      positions[p * 3 + 2] - positions[q * 3 + 2])
    if (!(length > 0)) continue
    const dx = centre[f2 * 3] - centre[f1 * 3], dy = centre[f2 * 3 + 1] - centre[f1 * 3 + 1], dz = centre[f2 * 3 + 2] - centre[f1 * 3 + 2]
    const concave = normal[f1 * 3] * dx + normal[f1 * 3 + 1] * dy + normal[f1 * 3 + 2] * dz > 0
    const cos = Math.max(-1, Math.min(1,
      normal[f1 * 3] * normal[f2 * 3] + normal[f1 * 3 + 1] * normal[f2 * 3 + 1] + normal[f1 * 3 + 2] * normal[f2 * 3 + 2]))
    const fold = (concave ? 1 : convexEta) * (1 - cos) / 2         // 0 flat .. 1 fully folded
    fa.push(f1); fb.push(f2)
    cost.push(length / (1 + creaseGain * fold))
  }

  // --- CSR --------------------------------------------------------------
  const offsets = new Int32Array(faceCount + 1)
  for (let e = 0; e < fa.length; e += 1) { offsets[fa[e] + 1] += 1; offsets[fb[e] + 1] += 1 }
  for (let f = 0; f < faceCount; f += 1) offsets[f + 1] += offsets[f]
  const fill = offsets.slice(0, faceCount)
  const nbr = new Int32Array(offsets[faceCount])
  const nbrCost = new Float64Array(offsets[faceCount])
  for (let e = 0; e < fa.length; e += 1) {
    nbr[fill[fa[e]]] = fb[e]; nbrCost[fill[fa[e]]++] = cost[e]
    nbr[fill[fb[e]]] = fa[e]; nbrCost[fill[fb[e]]++] = cost[e]
  }
  return { faceCount, offsets, nbr, nbrCost }
}

// ---------------------------------------------------------------------------
// Max-flow (Dinic) on a small graph
// ---------------------------------------------------------------------------

function createFlowGraph(nodeCount, edgeHint) {
  return {
    n: nodeCount,
    head: new Int32Array(nodeCount).fill(-1),
    to: new Int32Array(edgeHint * 2),
    next: new Int32Array(edgeHint * 2),
    cap: new Float64Array(edgeHint * 2),
    m: 0,
  }
}

function addFlowEdge(g, u, v, c, cBack = 0) {
  if (g.m + 2 > g.to.length) {
    const grow = (arr, Type) => { const out = new Type(arr.length * 2); out.set(arr); return out }
    g.to = grow(g.to, Int32Array); g.next = grow(g.next, Int32Array); g.cap = grow(g.cap, Float64Array)
  }
  g.to[g.m] = v; g.cap[g.m] = c; g.next[g.m] = g.head[u]; g.head[u] = g.m; g.m += 1
  g.to[g.m] = u; g.cap[g.m] = cBack; g.next[g.m] = g.head[v]; g.head[v] = g.m; g.m += 1
}

// Returns a Uint8Array: 1 for nodes on the source side of a minimum cut.
function minCutSourceSide(g, s, t) {
  const level = new Int32Array(g.n)
  const iter = new Int32Array(g.n)
  const queue = new Int32Array(g.n)
  const EPS = 1e-12

  const bfs = () => {
    level.fill(-1)
    level[s] = 0
    let qh = 0, qt = 0
    queue[qt++] = s
    while (qh < qt) {
      const u = queue[qh++]
      for (let e = g.head[u]; e !== -1; e = g.next[e]) {
        if (g.cap[e] > EPS && level[g.to[e]] < 0) {
          level[g.to[e]] = level[u] + 1
          queue[qt++] = g.to[e]
        }
      }
    }
    return level[t] >= 0
  }

  // Iterative DFS for blocking flow (recursion would overflow on long bands).
  const stackNode = new Int32Array(g.n)
  const stackEdge = new Int32Array(g.n)
  const dfs = () => {
    let total = 0
    for (;;) {
      let depth = 0
      stackNode[0] = s
      let found = false
      while (depth >= 0) {
        const u = stackNode[depth]
        if (u === t) { found = true; break }
        let advanced = false
        for (; iter[u] !== -1; iter[u] = g.next[iter[u]]) {
          const e = iter[u]
          const v = g.to[e]
          if (g.cap[e] > EPS && level[v] === level[u] + 1) {
            stackEdge[depth] = e
            stackNode[depth + 1] = v
            depth += 1
            advanced = true
            break
          }
        }
        if (!advanced) {
          level[u] = -1                       // dead end: prune
          depth -= 1
          if (depth >= 0) iter[stackNode[depth]] = g.next[iter[stackNode[depth]]]
        }
      }
      if (!found) return total
      let push = Infinity
      for (let d = 0; d < depth; d += 1) push = Math.min(push, g.cap[stackEdge[d]])
      for (let d = 0; d < depth; d += 1) {
        g.cap[stackEdge[d]] -= push
        g.cap[stackEdge[d] ^ 1] += push
      }
      total += push
    }
  }

  while (bfs()) {
    for (let u = 0; u < g.n; u += 1) iter[u] = g.head[u]
    if (dfs() <= 0) break
  }

  // Residual reachability from s.
  const side = new Uint8Array(g.n)
  let qh = 0, qt = 0
  queue[qt++] = s
  side[s] = 1
  while (qh < qt) {
    const u = queue[qh++]
    for (let e = g.head[u]; e !== -1; e = g.next[e]) {
      if (g.cap[e] > EPS && !side[g.to[e]]) { side[g.to[e]] = 1; queue[qt++] = g.to[e] }
    }
  }
  return side
}

// ---------------------------------------------------------------------------
// Refinement
// ---------------------------------------------------------------------------

/** Cheap content key for a label array (FNV-1a over the values). */
export function hashSegmentLabels(labels) {
  let h = 0x811c9dc5
  for (let i = 0; i < labels.length; i += 1) {
    h ^= labels[i] & 0xff
    h = Math.imul(h, 0x01000193)
    h ^= (labels[i] >>> 8) & 0xff
    h = Math.imul(h, 0x01000193)
  }
  return `${labels.length}:${(h >>> 0).toString(36)}`
}

/**
 * Ring radius that covers the proxy staircase: a proxy face spans about
 * sqrt(faceCount / proxyFaceCount) original faces across.
 */
export function defaultRefineRings(faceCount, proxyFaceCount) {
  const span = Math.sqrt(Math.max(1, faceCount / Math.max(1, proxyFaceCount)))
  return Math.max(2, Math.min(16, Math.ceil(span) + 2))
}

/**
 * Move every part boundary onto the cheapest path within `rings` face-rings.
 * Returns a NEW Int32Array in the same numbering (no part is created, and a
 * part never vanishes: each side keeps its outer rim).
 *
 * @param {ReturnType<typeof buildSegmentSurface>} surface
 * @param {Int32Array} labels one label per face
 * @param {{ rings?: number }} [options]
 */
export function refineSegmentBoundaries(surface, labels, { rings = 4 } = {}) {
  const { faceCount, offsets, nbr, nbrCost } = surface
  const out = Int32Array.from(labels)
  if (faceCount !== labels.length || rings <= 0) return out

  // Adjacent label pairs, longest shared border first (the big boundaries
  // settle first; small ones then fit against them).
  const pairLen = new Map()
  let labelCount = 0
  for (let f = 0; f < faceCount; f += 1) if (out[f] + 1 > labelCount) labelCount = out[f] + 1
  for (let f = 0; f < faceCount; f += 1) {
    const a = out[f]
    for (let i = offsets[f]; i < offsets[f + 1]; i += 1) {
      const g = nbr[i]
      if (g <= f) continue
      const b = out[g]
      if (a === b) continue
      const key = a < b ? a * labelCount + b : b * labelCount + a
      pairLen.set(key, (pairLen.get(key) || 0) + nbrCost[i])
    }
  }
  const pairs = [...pairLen.entries()].sort((x, y) => y[1] - x[1]).map(([key]) => [Math.floor(key / labelCount), key % labelCount])

  const ring = new Int32Array(faceCount).fill(-1)
  const local = new Int32Array(faceCount).fill(-1)
  const queue = new Int32Array(faceCount)
  const touched = new Uint8Array(faceCount)          // ever inside a band

  let moved = 0
  for (const [A, B] of pairs) {
    // --- band: BFS from the A|B border through A and B faces -------------
    let qh = 0, qt = 0
    for (let f = 0; f < faceCount; f += 1) {
      const lf = out[f]
      if (lf !== A && lf !== B) continue
      const other = lf === A ? B : A
      for (let i = offsets[f]; i < offsets[f + 1]; i += 1) {
        if (out[nbr[i]] === other) { ring[f] = 0; queue[qt++] = f; break }
      }
    }
    if (qt === 0) continue                       // an earlier pair already separated them
    while (qh < qt) {
      const f = queue[qh++]
      if (ring[f] >= rings) continue
      for (let i = offsets[f]; i < offsets[f + 1]; i += 1) {
        const g = nbr[i]
        if (ring[g] >= 0 || out[g] !== out[f]) continue   // stay on its own side
        ring[g] = ring[f] + 1
        queue[qt++] = g
      }
    }
    const bandSize = qt
    for (let j = 0; j < bandSize; j += 1) { local[queue[j]] = j; touched[queue[j]] = 1 }

    // --- terminals: the rim of each side --------------------------------
    // A band face is on the rim when it touches a same-side face OUTSIDE the
    // band. A part thinner than the band has no such face; then its deepest
    // ring stands in for the rim, so it can shrink but never disappear.
    const deepest = [0, 0]
    for (let j = 0; j < bandSize; j += 1) {
      const f = queue[j], s = out[f] === A ? 0 : 1
      if (ring[f] > deepest[s]) deepest[s] = ring[f]
    }
    const S = bandSize, T = bandSize + 1
    const graph = createFlowGraph(bandSize + 2, bandSize * 4)
    const hasRim = [false, false]
    const isRim = new Uint8Array(bandSize)
    for (let j = 0; j < bandSize; j += 1) {
      const f = queue[j]
      for (let i = offsets[f]; i < offsets[f + 1]; i += 1) {
        const g = nbr[i]
        if (local[g] < 0 && out[g] === out[f]) { isRim[j] = 1; hasRim[out[f] === A ? 0 : 1] = true; break }
      }
    }
    for (let j = 0; j < bandSize; j += 1) {
      const f = queue[j], s = out[f] === A ? 0 : 1
      const rim = hasRim[s] ? isRim[j] : ring[f] === deepest[s]
      if (!rim) continue
      if (s === 0) addFlowEdge(graph, S, j, Infinity)
      else addFlowEdge(graph, j, T, Infinity)
    }
    // --- n-links ---------------------------------------------------------
    for (let j = 0; j < bandSize; j += 1) {
      const f = queue[j]
      for (let i = offsets[f]; i < offsets[f + 1]; i += 1) {
        const k = local[nbr[i]]
        if (k > j) addFlowEdge(graph, j, k, nbrCost[i], nbrCost[i])
      }
    }

    const side = minCutSourceSide(graph, S, T)
    for (let j = 0; j < bandSize; j += 1) {
      const f = queue[j]
      const next = side[j] ? A : B
      if (out[f] !== next) { out[f] = next; moved += 1 }
    }
    for (let j = 0; j < bandSize; j += 1) { ring[queue[j]] = -1; local[queue[j]] = -1 }
  }

  if (moved > 0) dissolveStrayPieces(surface, labels, out, touched)
  return out
}

// A cut can leave a sliver of A stranded inside B. A connected piece of a part
// that lies wholly inside the refined bands and holds none of the part's
// original faces is such a sliver: it goes to the neighbour it shares the most
// border with. Pieces that reach outside the bands are real (a part may span
// several shells) and are left alone.
function dissolveStrayPieces(surface, before, out, touched) {
  const { faceCount, offsets, nbr, nbrCost } = surface
  const comp = new Int32Array(faceCount).fill(-1)
  const queue = new Int32Array(faceCount)
  for (let seed = 0; seed < faceCount; seed += 1) {
    if (comp[seed] >= 0 || !touched[seed]) continue
    const label = out[seed]
    let qh = 0, qt = 0
    queue[qt++] = seed
    comp[seed] = seed
    let real = false
    while (qh < qt) {
      const f = queue[qh++]
      if (!touched[f] || before[f] === label) real = true
      for (let i = offsets[f]; i < offsets[f + 1]; i += 1) {
        const g = nbr[i]
        if (comp[g] < 0 && out[g] === label) { comp[g] = seed; queue[qt++] = g }
      }
    }
    if (real) continue
    const border = new Map()
    for (let j = 0; j < qt; j += 1) {
      const f = queue[j]
      for (let i = offsets[f]; i < offsets[f + 1]; i += 1) {
        const l = out[nbr[i]]
        if (l !== label) border.set(l, (border.get(l) || 0) + nbrCost[i])
      }
    }
    let best = -1, bestLen = -1
    for (const [l, len] of border) if (len > bestLen) { best = l; bestLen = len }
    if (best >= 0) for (let j = 0; j < qt; j += 1) out[queue[j]] = best
  }
}
