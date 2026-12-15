// Bevels: edges that catch the light. A real object almost never has a
// perfectly sharp edge, and a thin chamfer or rounding is what makes a box read
// as solid in a lit render (the edge picks up a highlight).
//
//   bevelCorners    rounds or chamfers chosen corners of a 2-D polygon (the
//                   cylinder's profile before it is revolved)
//   bevelExtrusion  an extruded profile whose front and/or back rims are
//                   chamfered (1 segment) or rounded (more): a stack of rings,
//                   each the profile inset by a miter offset, stitched into
//                   one closed mesh with triangulated caps

/**
 * Bevel the corners `which` (indices) of a closed polygon [[u, v], ...]:
 * each becomes a curve from `size` before the corner to `size` after it
 * (a quadratic arc through the corner's tangents: 1 segment = a flat chamfer).
 */
export function bevelCorners(points, which, size, segments) {
  const n = points.length;
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const p = points[i];
    if (!which.includes(i)) { out.push(p); continue; }
    const a = points[(i + n - 1) % n], c = points[(i + 1) % n];
    const toward = (q) => {
      const dx = q[0] - p[0], dy = q[1] - p[1];
      const l = Math.hypot(dx, dy) || 1;
      const s = Math.min(size, l * 0.49);
      return [p[0] + (dx / l) * s, p[1] + (dy / l) * s];
    };
    const p0 = toward(a), p2 = toward(c);
    for (let s = 0; s <= segments; s += 1) {
      const t = s / segments;
      out.push([
        (1 - t) * (1 - t) * p0[0] + 2 * (1 - t) * t * p[0] + t * t * p2[0],
        (1 - t) * (1 - t) * p0[1] + 2 * (1 - t) * t * p[1] + t * t * p2[1]
      ]);
    }
  }
  return out;
}

const signedArea = (c) => {
  let s = 0;
  for (let i = 0; i < c.length; i += 1) {
    const p = c[i], q = c[(i + 1) % c.length];
    s += p[0] * q[1] - q[0] * p[1];
  }
  return s / 2;
};

/**
 * Move every point of a contour `d` into the material (miter offset). The
 * material is on the LEFT of the direction of travel (outer loops counter-
 * clockwise, holes clockwise). Returns null when an edge turns over: the
 * inset is too big for the contour there.
 */
function insetContour(c, d) {
  const n = c.length;
  const normals = [];
  for (let i = 0; i < n; i += 1) {
    const p = c[i], q = c[(i + 1) % n];
    const ex = q[0] - p[0], ey = q[1] - p[1];
    const l = Math.hypot(ex, ey) || 1;
    normals.push([-ey / l, ex / l]);
  }
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const n0 = normals[(i + n - 1) % n], n1 = normals[i];
    let mx = n0[0] + n1[0], my = n0[1] + n1[1];
    const ml = Math.hypot(mx, my);
    if (ml < 1e-9) { mx = n1[0]; my = n1[1]; } else { mx /= ml; my /= ml; }
    const cos = Math.max(0.25, mx * n1[0] + my * n1[1]);
    out.push([c[i][0] + (mx * d) / cos, c[i][1] + (my * d) / cos]);
  }
  for (let i = 0; i < n; i += 1) {
    const p = c[i], q = c[(i + 1) % n], a = out[i], b = out[(i + 1) % n];
    if ((q[0] - p[0]) * (b[0] - a[0]) + (q[1] - p[1]) * (b[1] - a[1]) <= 0) return null;
  }
  return out;
}

/**
 * A closed mesh: the profile (contours from CrossSection.toPolygons) extruded
 * from z0 to z1 with its back (z0) and / or front (z1) rims bevelled by `size`
 * in `segments` steps. Returns { positions, indices } or throws when the bevel
 * does not fit.
 */
export function bevelExtrusion(k, contours, z0, z1, size, segments, { back = true, front = true } = {}) {
  const depth = z1 - z0;
  const ends = (back ? 1 : 0) + (front ? 1 : 0);
  if (size * ends >= depth * 0.999) throw new Error(`bevel ${size} does not fit a depth of ${depth}: keep it under ${(depth / Math.max(1, ends)).toFixed(4)}`);
  const loops = contours.filter(c => c.length >= 3 && Math.abs(signedArea(c)) > 1e-12);
  if (!loops.length) throw new Error('the profile is empty');

  // Steps across one bevel, from the side wall (inset 0, `size` from the face)
  // to the face (inset `size`): a quarter circle, or a straight chamfer.
  const steps = [];
  for (let j = 0; j <= segments; j += 1) {
    const th = (j / segments) * (Math.PI / 2);
    steps.push(segments === 1 ? { inset: j * size, back: size - j * size } : { inset: size * (1 - Math.cos(th)), back: size - size * Math.sin(th) });
  }
  const levels = [];
  if (back) for (let j = segments; j >= 0; j -= 1) levels.push({ z: z0 + steps[j].back, inset: steps[j].inset });
  else levels.push({ z: z0, inset: 0 });
  if (front) for (let j = 0; j <= segments; j += 1) levels.push({ z: z1 - steps[j].back, inset: steps[j].inset });
  else levels.push({ z: z1, inset: 0 });

  const insets = new Map();
  const insetAll = (d) => {
    if (!insets.has(d)) {
      const rings = loops.map(c => (d > 0 ? insetContour(c, d) : c));
      if (rings.some(r => !r)) throw new Error(`bevel ${size} is too big for this profile: a narrow part or a short edge would turn over - use a smaller bevel`);
      if (d > 0) {
        // Inset loops that cross each other or themselves: the cleaned-up
        // area (CrossSection unions overlaps) differs from the raw sum.
        const raw = rings.reduce((s, r) => s + signedArea(r), 0);
        const clean = k.newCrossSection(rings).area();
        if (Math.abs(clean - Math.abs(raw)) > Math.abs(raw) * 0.01 + 1e-12) throw new Error(`bevel ${size} is too big for this profile: insets of its outlines overlap - use a smaller bevel`);
      }
      insets.set(d, rings);
    }
    return insets.get(d);
  };

  const positions = [];
  const indices = [];
  const ringStart = []; // [level][loop] -> first vertex index
  for (const level of levels) {
    const rings = insetAll(level.inset);
    const starts = [];
    for (const ring of rings) {
      starts.push(positions.length / 3);
      for (const p of ring) positions.push(p[0], p[1], level.z);
    }
    ringStart.push(starts);
  }
  // Walls between consecutive levels (outward for both outer loops and holes).
  for (let l = 0; l + 1 < levels.length; l += 1) {
    loops.forEach((loop, c) => {
      const n = loop.length, a = ringStart[l][c], b = ringStart[l + 1][c];
      for (let i = 0; i < n; i += 1) {
        const i1 = (i + 1) % n;
        indices.push(a + i, a + i1, b + i1, a + i, b + i1, b + i);
      }
    });
  }
  // Caps: the inset outlines at each end, triangulated.
  const cap = (l, flip) => {
    const rings = insetAll(levels[l].inset);
    const tris = k.triangulate(rings, -1);
    const offsets = [];
    let o = 0;
    for (const r of rings) { offsets.push(o); o += r.length; }
    const toVertex = (flat) => {
      let c = 0;
      while (c + 1 < rings.length && flat >= offsets[c + 1]) c += 1;
      return ringStart[l][c] + flat - offsets[c];
    };
    for (const t of tris) {
      const [i, j, m] = [toVertex(t[0]), toVertex(t[1]), toVertex(t[2])];
      if (flip) indices.push(i, m, j); else indices.push(i, j, m);
    }
  };
  cap(0, true);
  cap(levels.length - 1, false);
  return { positions: Float64Array.from(positions), indices: Uint32Array.from(indices) };
}
