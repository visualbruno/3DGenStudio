// Small geometry helpers for the modeling kernel: vectors, 4x4 matrices
// (column-major, the layout manifold-3d's transform() takes), the named views,
// smooth curves through points and moving frames along a path.
//
// Conventions of a model document (and of the whole app): glTF space - Y up,
// metres, the object faces +Z. Angles are DEGREES. A rotation [x, y, z] turns
// about X first, then Y, then Z (extrinsic), the same order as manifold-3d.

export const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
export const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const length = a => Math.hypot(a[0], a[1], a[2]);
export function normalize(a, fallback = [0, 1, 0]) {
  const n = length(a);
  return n > 1e-12 ? [a[0] / n, a[1] / n, a[2] / n] : fallback.slice();
}
export const DEG = Math.PI / 180;

export const AXES = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };

// ---- 4x4 matrices, column-major: m[col * 4 + row] -------------------------

export function identity() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

export function multiply(a, b) {
  const out = new Array(16).fill(0);
  for (let c = 0; c < 4; c += 1) {
    for (let r = 0; r < 4; r += 1) {
      let s = 0;
      for (let k = 0; k < 4; k += 1) s += a[k * 4 + r] * b[c * 4 + k];
      out[c * 4 + r] = s;
    }
  }
  return out;
}

export function translation(t) {
  const m = identity();
  m[12] = t[0]; m[13] = t[1]; m[14] = t[2];
  return m;
}

export function scaling(s) {
  const v = Array.isArray(s) ? s : [s, s, s];
  const m = identity();
  m[0] = v[0]; m[5] = v[1]; m[10] = v[2];
  return m;
}

/** Rotation by Euler degrees [x, y, z]: X first, then Y, then Z. */
export function rotation(deg) {
  const [ax, ay, az] = (deg || [0, 0, 0]).map(v => v * DEG);
  const cx = Math.cos(ax), sx = Math.sin(ax);
  const cy = Math.cos(ay), sy = Math.sin(ay);
  const cz = Math.cos(az), sz = Math.sin(az);
  // R = Rz * Ry * Rx, written as rows then stored column-major.
  const r00 = cz * cy, r01 = cz * sy * sx - sz * cx, r02 = cz * sy * cx + sz * sx;
  const r10 = sz * cy, r11 = sz * sy * sx + cz * cx, r12 = sz * sy * cx - cz * sx;
  const r20 = -sy, r21 = cy * sx, r22 = cy * cx;
  return [r00, r10, r20, 0, r01, r11, r21, 0, r02, r12, r22, 0, 0, 0, 0, 1];
}

/** A matrix whose columns are the given basis vectors (and a translation). */
export function basisMatrix(xAxis, yAxis, zAxis, origin = [0, 0, 0]) {
  return [...xAxis, 0, ...yAxis, 0, ...zAxis, 0, ...origin, 1];
}

/** Scale, then rotate, then translate. */
export function placement({ at = null, rotate = null, scale = null } = {}) {
  let m = identity();
  if (scale !== null && scale !== undefined) m = multiply(scaling(scale), m);
  if (rotate) m = multiply(rotation(rotate), m);
  if (at) m = multiply(translation(at), m);
  return m;
}

export function isIdentity(m) {
  const id = identity();
  return m.every((v, i) => Math.abs(v - id[i]) < 1e-12);
}

export function determinant3(m) {
  return m[0] * (m[5] * m[10] - m[9] * m[6])
    - m[4] * (m[1] * m[10] - m[9] * m[2])
    + m[8] * (m[1] * m[6] - m[5] * m[2]);
}

export function applyPoint(m, p) {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]
  ];
}

/** Rotation taking +Z onto `dir` (shortest arc). */
export function alignZ(dir) {
  const d = normalize(dir, [0, 0, 1]);
  const z = [0, 0, 1];
  const c = dot(z, d);
  if (c > 1 - 1e-9) return identity();
  if (c < -1 + 1e-9) return rotation([180, 0, 0]);
  const axis = normalize(cross(z, d));
  const angle = Math.acos(Math.max(-1, Math.min(1, c)));
  const s = Math.sin(angle), t = 1 - Math.cos(angle);
  const [x, y, w] = axis;
  return [
    t * x * x + c, t * x * y + s * w, t * x * w - s * y, 0,
    t * x * y - s * w, t * y * y + c, t * y * w + s * x, 0,
    t * x * w + s * y, t * y * w - s * x, t * w * w + c, 0,
    0, 0, 0, 1
  ];
}

/** Rotation taking manifold's +Z axis onto a world axis name. */
export function axisFromZ(axis = 'y') {
  if (axis === 'y') return rotation([-90, 0, 0]);
  if (axis === 'x') return rotation([0, 90, 0]);
  return identity();
}

// ---- named views ------------------------------------------------------------
// right / up = the screen axes, toward = from the object to the camera. Every
// basis is right-handed (right x up = toward), so mapping a profile's (u, v)
// and an extrusion's depth through it is a proper rotation.
//   front  camera on +Z (the object's face)       back   camera on -Z
//   left   the OBJECT'S left side (camera on +X)  right  its right side (-X)
//   top    from above, the front at the bottom    bottom from below
export const VIEW_BASES = {
  front: { right: [1, 0, 0], up: [0, 1, 0], toward: [0, 0, 1] },
  back: { right: [-1, 0, 0], up: [0, 1, 0], toward: [0, 0, -1] },
  left: { right: [0, 0, -1], up: [0, 1, 0], toward: [1, 0, 0] },
  right: { right: [0, 0, 1], up: [0, 1, 0], toward: [-1, 0, 0] },
  top: { right: [1, 0, 0], up: [0, 0, -1], toward: [0, 1, 0] },
  bottom: { right: [1, 0, 0], up: [0, 0, 1], toward: [0, -1, 0] }
};

function obliqueBasis(toward) {
  const t = normalize(toward);
  const right = normalize(cross([0, 1, 0], t));
  const up = normalize(cross(t, right));
  return { right, up, toward: t };
}
VIEW_BASES.three_quarter = obliqueBasis([0.7, 0.45, 0.7]); // front-left, from above
VIEW_BASES.three_quarter_back = obliqueBasis([-0.7, 0.45, -0.7]);

export const VIEW_NAMES = Object.keys(VIEW_BASES);
/** Views a profile can be drawn in (an extrusion goes along the view axis). */
export const PROFILE_VIEWS = ['front', 'back', 'left', 'right', 'top', 'bottom'];

// ---- curves -------------------------------------------------------------------

/**
 * Centripetal Catmull-Rom through the points, `samples` segments per span.
 * Works for 2-D and 3-D points; `closed` wraps around.
 */
export function smoothCurve(points, { closed = false, samples = 8 } = {}) {
  const n = points.length;
  if (n < 3) return points.map(p => p.slice());
  const dim = points[0].length;
  // Open curves: phantom points mirrored past the ends (not repeated end
  // points, which slowed the curve to a stop there and bunched the samples).
  const at = (i) => {
    if (closed) return points[(i + n) % n];
    if (i < 0) return points[0].map((v, k) => 2 * v - points[1][k]);
    if (i > n - 1) return points[n - 1].map((v, k) => 2 * v - points[n - 2][k]);
    return points[i];
  };
  const dist = (a, b) => {
    let s = 0;
    for (let k = 0; k < dim; k += 1) s += (a[k] - b[k]) ** 2;
    return Math.max(Math.sqrt(Math.sqrt(s)), 1e-6); // alpha 0.5
  };
  const out = [];
  const spans = closed ? n : n - 1;
  for (let i = 0; i < spans; i += 1) {
    const p0 = at(i - 1), p1 = at(i), p2 = at(i + 1), p3 = at(i + 2);
    const t0 = 0, t1 = dist(p0, p1), t2 = t1 + dist(p1, p2), t3 = t2 + dist(p2, p3);
    for (let s = 0; s < samples; s += 1) {
      const t = t1 + (t2 - t1) * (s / samples);
      const point = [];
      for (let k = 0; k < dim; k += 1) {
        const a1 = ((t1 - t) * p0[k] + (t - t0) * p1[k]) / (t1 - t0);
        const a2 = ((t2 - t) * p1[k] + (t - t1) * p2[k]) / (t2 - t1);
        const a3 = ((t3 - t) * p2[k] + (t - t2) * p3[k]) / (t3 - t2);
        const b1 = ((t2 - t) * a1 + (t - t0) * a2) / (t2 - t0);
        const b2 = ((t3 - t) * a2 + (t - t1) * a3) / (t3 - t1);
        point.push(((t2 - t) * b1 + (t - t1) * b2) / (t2 - t1));
      }
      out.push(point);
    }
  }
  if (!closed) out.push(points[n - 1].slice());
  return out;
}

/** Drop consecutive duplicate points (and a closing duplicate). */
export function dedupePoints(points, closed, eps = 1e-9) {
  const out = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (last && p.every((v, k) => Math.abs(v - last[k]) <= eps)) continue;
    out.push(p);
  }
  if (closed && out.length > 1 && out[0].every((v, k) => Math.abs(v - out[out.length - 1][k]) <= eps)) out.pop();
  return out;
}

/**
 * Rotation-minimising frames along a polyline (parallel transport). Returns
 * [{ p, t, n, b }] with t the tangent, and n / b spanning the cross-section;
 * the first n points as close to world up as the tangent allows, so a profile's
 * v axis starts upright.
 */
export function pathFrames(points, closed = false) {
  const count = points.length;
  const tangents = [];
  for (let i = 0; i < count; i += 1) {
    let prev = points[i - 1], next = points[i + 1];
    if (closed) { prev = points[(i - 1 + count) % count]; next = points[(i + 1) % count]; }
    let t;
    if (prev && next) t = add(normalize(sub(points[i], prev)), normalize(sub(next, points[i])));
    else if (next) t = sub(next, points[i]);
    else t = sub(points[i], prev);
    tangents.push(normalize(t, [0, 0, 1]));
  }
  const t0 = tangents[0];
  let up = Math.abs(dot(t0, [0, 1, 0])) > 0.95 ? [0, 0, 1] : [0, 1, 0];
  let n = normalize(sub(up, mul(t0, dot(up, t0))));
  const frames = [];
  for (let i = 0; i < count; i += 1) {
    const t = tangents[i];
    if (i > 0) {
      // Transport the previous normal onto the plane of this tangent.
      n = normalize(sub(n, mul(t, dot(n, t))), n);
    }
    const b = normalize(cross(t, n));
    frames.push({ p: points[i], t, n, b });
  }
  return frames;
}

/** Signed volume of an indexed triangle mesh (positive = outward winding). */
export function signedVolume(positions, indices) {
  let v = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3;
    v += positions[a] * (positions[b + 1] * positions[c + 2] - positions[b + 2] * positions[c + 1])
      - positions[a + 1] * (positions[b] * positions[c + 2] - positions[b + 2] * positions[c])
      + positions[a + 2] * (positions[b] * positions[c + 1] - positions[b + 1] * positions[c]);
  }
  return v / 6;
}
