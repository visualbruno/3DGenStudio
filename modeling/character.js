// Ready-made character parts for the modeling vocabulary: a jointed HAND and
// HAIR made of locks. An AI is good at choosing "curl 0.6, five fingers,
// resting on the knee" and bad at placing fifteen finger segments by
// coordinates, so these build the whole thing from a few parameters.
//
// Both return distance fields (sdf.js) that the ops in ops.js blend and mesh
// like any blend: exact round cones and boxes, so they are fast.
import { basisMatrix, cross, dot, normalize, scaling, translation, multiply } from './geom.js';
import { fieldNormal, sdfRoundCone, sdfSphere, sdfTransform, sdfUnion, smin } from './sdf.js';

const DEG = Math.PI / 180;
const addV = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const subV = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scaleV = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const lenV = a => Math.hypot(a[0], a[1], a[2]);
const smoothstep = t => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

// ---- hand ---------------------------------------------------------------------------

/** Curl per digit [thumb, then fingers from the index outward], spread degrees, thumb opening 0..1. */
export const HAND_POSES = {
  relaxed: { curl: [0.25, 0.2, 0.28, 0.36, 0.44], spread: 6, thumb: 0.45 },
  open: { curl: [0.05, 0, 0, 0, 0], spread: 14, thumb: 0.95 },
  flat: { curl: [0, 0, 0, 0, 0], spread: 1, thumb: 0.15 },
  fist: { curl: [0.85, 1, 1, 1, 1], spread: 0, thumb: 0.25 },
  point: { curl: [0.7, 0, 1, 1, 1], spread: 3, thumb: 0.3 },
  grip: { curl: [0.55, 0.62, 0.68, 0.72, 0.76], spread: 2, thumb: 0.65 },
  rest: { curl: [0.2, 0.32, 0.36, 0.4, 0.46], spread: 5, thumb: 0.35 }
};

// Per finger count: knuckle drop from the middle (x hand length), length (x middle finger), radius factor.
const FINGER_TABLE = {
  4: { drop: [0.025, 0, 0.012, 0.055], length: [0.9, 1, 0.94, 0.75], radius: [1, 1.02, 0.96, 0.85] },
  3: { drop: [0.02, 0, 0.04], length: [0.93, 1, 0.82], radius: [1, 1, 0.9] },
  2: { drop: [0, 0.03], length: [1, 0.88], radius: [1, 0.95] },
  1: { drop: [0], length: [1], radius: [1] }
};

const perDigit = (value, count) => {
  if (!Array.isArray(value)) return Array.from({ length: count }, () => value);
  return Array.from({ length: count }, (_, i) => value[Math.min(i, value.length - 1)]);
};

/**
 * A hand as distance fields, wrist at the origin.
 *   side       'left' | 'right' (the character's own side: decides the thumb)
 *   direction  where the fingers point; palm: the way the palm faces
 *   length     wrist to the middle fingertip; width: across the knuckles; thickness: of the palm
 *   fingers    1..4 besides the thumb; curl: 0..1 (number or per digit, thumb first)
 *   spread     degrees between neighbouring fingers; thumb: 0 = along the palm, 1 = wide open
 *   fingerRadius  optional override (chunky, stylised fingers)
 * Returns { fields, radius (blend), cell (suggested detail), tips (fingertip points) }.
 */
export function handFields({ side = 'left', direction, palm, length, width, thickness, fingers = 4, curl, spread, thumb, fingerRadius = null }) {
  const F = normalize(direction, [0, -1, 0]);
  let P = subV(palm, scaleV(F, dot(palm, F)));
  if (lenV(P) < 1e-6) P = Math.abs(F[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0];
  P = normalize(subV(P, scaleV(F, dot(P, F))));
  // Chirality: for a left hand (fingers, palm, thumb side) is left-handed.
  const T = side === 'right' ? normalize(cross(F, P)) : normalize(cross(P, F));
  const L = length, W = width, Th = thickness;
  const at = (f, t, p) => addV(addV(scaleV(F, f), scaleV(T, t)), scaleV(P, p));
  const fields = [];

  const palmLen = 0.53 * L;
  const n = Math.max(1, Math.min(4, Math.round(fingers)));
  const table = FINGER_TABLE[n];

  // Palm: one flattened bone per finger, fanning from the wrist to its
  // knuckle (built round in a space squashed across the palm), plus the
  // wrist. Neighbouring bones overlap, so the blend gives a soft palm that
  // narrows to the wrist, with knuckle bumps - not a box.
  const spacing = W / n;
  const boneR = spacing * 0.6;
  const squash = Math.min(1, Th / (2 * boneR));
  const local = [];
  for (let i = 0; i < n; i += 1) {
    const t = W / 2 - spacing * (i + 0.5);
    local.push(sdfRoundCone([0.05 * L, t * 0.45, 0], [palmLen - table.drop[i] * L - boneR * 0.3, t * 0.92, 0], boneR * 0.92, boneR));
  }
  fields.push(sdfTransform(sdfUnion(local), basisMatrix(F, T, scaleV(P, squash), [0, 0, 0])));
  // The wrist: an oval, wider than thick, running back into the forearm.
  const wristR = W * 0.32;
  fields.push(sdfTransform(sdfRoundCone([-0.05 * L, 0, 0], [0.12 * L, 0, 0], wristR * 0.95, wristR), basisMatrix(F, T, scaleV(P, Math.min(1, (Th * 0.62) / wristR)), [0, 0, 0])));
  // A palm pad under the knuckles and the heel of the hand, on the palm side.
  fields.push(sdfTransform(sdfRoundCone([0.12 * L, -W * 0.18, 0], [palmLen * 0.82, 0, 0], W * 0.2, W * 0.24), basisMatrix(F, T, scaleV(P, squash * 0.9), at(0, 0, Th * 0.12))));
  const curls = perDigit(curl, n + 1);
  const middle = 0.47 * L;
  const baseR = fingerRadius > 0 ? fingerRadius : (W / n) * 0.46;
  const mid = n === 1 ? 0 : (n >= 3 ? 1 : 0.5);
  const tips = [];

  // A digit: a chain of round cones from `start`, each joint bending the
  // direction toward `bendTo` (a unit vector perpendicular to d0) by its angle.
  const digit = (start, d0, bendTo, lengths, angles, radii) => {
    let p = start;
    let A = 0;
    const pts = [p];
    lengths.forEach((len, j) => {
      A += angles[j];
      const d = addV(scaleV(d0, Math.cos(A)), scaleV(bendTo, Math.sin(A)));
      p = addV(p, scaleV(d, len));
      pts.push(p);
    });
    for (let j = 0; j < lengths.length; j += 1) fields.push(sdfRoundCone(pts[j], pts[j + 1], radii[j], radii[j + 1]));
    tips.push(pts[pts.length - 1]);
    return pts;
  };

  for (let i = 0; i < n; i += 1) {
    const t = W / 2 - spacing * (i + 0.5);
    const knuckle = at(palmLen - table.drop[i] * L, t * 0.92, -Th * 0.04);
    const theta = (mid - i) * spread * DEG;
    const d0 = normalize(addV(scaleV(F, Math.cos(theta)), scaleV(T, Math.sin(theta))));
    const fl = middle * table.length[i];
    const c = Math.max(0, Math.min(1.2, curls[i + 1]));
    const r0 = baseR * table.radius[i];
    digit(knuckle, d0, P, [fl * 0.47, fl * 0.29, fl * 0.24], [c * 75 * DEG, c * 100 * DEG, c * 65 * DEG], [r0 * 1.04, r0 * 0.98, r0 * 0.9, r0 * 0.78]);
  }

  // Thumb: from the heel of the palm on the thumb side, turned toward the palm
  // (opposition); its metacarpal is thick, which blends into the thumb pad.
  const open = Math.max(0, Math.min(1, thumb));
  const ct = Math.max(0, Math.min(1.2, curls[0]));
  const a = (14 + 42 * open) * DEG;
  const beta = (14 + 30 * ct) * DEG;
  let dt = normalize(addV(scaleV(F, Math.cos(a)), scaleV(T, Math.sin(a))));
  dt = normalize(addV(scaleV(dt, Math.cos(beta)), scaleV(P, Math.sin(beta))));
  const toward = normalize(addV(scaleV(P, 0.75), scaleV(T, -0.65)));
  const bend = normalize(subV(toward, scaleV(dt, dot(toward, dt))));
  const tr = baseR * 1.12;
  digit(at(0.09 * L, W / 2 - 0.16 * W, Th * 0.12), dt, bend, [0.22 * L, 0.15 * L, 0.12 * L], [0, ct * 40 * DEG, ct * 60 * DEG], [W * 0.2, tr * 1.08, tr, tr * 0.82]);

  return { fields, radius: baseR * 0.7, cell: baseR * 0.32, tips, frame: { F, T, P } };
}

// ---- hair ------------------------------------------------------------------------------

/** Small deterministic random numbers (mulberry32). */
function random(seed) {
  let a = (Math.floor(seed) >>> 0) || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A value along the head by azimuth: phi 0 = front, +-pi = back; [front, sides, back]. */
const byAzimuth = (phi, [front, sides, back]) => {
  const a = Math.abs(phi) / Math.PI;
  return a < 0.5 ? front + (sides - front) * smoothstep(a / 0.5) : sides + (back - sides) * smoothstep((a - 0.5) / 0.5);
};

/**
 * Hair as locks growing from a skull ellipsoid.
 *   center, radii  the skull (an ellipsoid; the face looks toward +Z)
 *   lengths        [front, sides, back] lock length, metres
 *   count, width, thickness (flatness: thickness / width), taper (tip width fraction)
 *   part           'center' | 'side' | 'none' (locks flow away from the parting / the crown)
 *   fringe         bang length over the forehead (0 = locks sweep away from the face)
 *   hairline       height of the forehead hairline, as a fraction of the skull's half-height above its centre
 *   volume         gap between the scalp and the locks; wave / waves: side-to-side waves
 *   spread         how far the ends fan out below the head; flip: ends curl out (+) or in (-)
 *   avoid          fields the locks stay outside of (neck, shoulders, the head itself)
 * Returns { groups (per lock: its segment fields), locks: [[points]], cap (field or null) }.
 */
export function hairFields({
  center, radii, lengths, count, width, thickness, taper, part, fringe, hairline, volume,
  wave, waves, spread, flip, seed, avoid = [], cap = true, minThickness = 0
}) {
  const rnd = random(seed);
  const c = center;
  const R = radii;
  const rMean = (R[0] + R[1] + R[2]) / 3;
  const hf = hairline;
  // The hairline: a tilted plane in the skull's unit space, high at the
  // forehead (hf), low at the nape (-0.6), at the ear tops in between. A
  // plane, so the cap's edge is continuous everywhere (an azimuth-based curve
  // tore the surface along the vertical axis).
  const hA = (hf - 0.6) / 2, hB = (hf + 0.6) / 2;
  const hairlineAt = qz => hA + hB * qz;
  const down = [0, -1, 0];

  // Roots: a Fibonacci spiral over the sphere, kept above the hairline. The
  // spiral is sized so about `count` points land on the scalp: every kept
  // point is used, so they stay evenly spaced (sub-sampling left bald gaps).
  const golden = Math.PI * (3 - Math.sqrt(5));
  const spiral = (N, turn) => {
    const out = [];
    for (let i = 0; i < N; i += 1) {
      const y = 1 - (2 * (i + 0.5)) / N;
      const r = Math.sqrt(Math.max(0, 1 - y * y));
      const th = i * golden + turn;
      const q = [r * Math.sin(th), y, r * Math.cos(th)];
      if (y > hairlineAt(q[2]) + 0.03) out.push(q);
    }
    return out;
  };
  const coverage = spiral(2000, 0).length / 2000;
  if (!(coverage > 0)) throw new Error('no scalp above the hairline: raise hairline');
  const rootsOf = (n, turn) => spiral(Math.max(n, Math.round(n / coverage)), turn);
  const roots = rootsOf(count, rnd() * Math.PI * 2).map(q => ({ q, under: false }));
  // An under-layer of fewer, wider, thinner locks closer to the scalp: where
  // the top locks part, hair shows instead of the head.
  if (cap) for (const q of rootsOf(Math.max(4, Math.round(count / 3)), rnd() * Math.PI * 2)) roots.push({ q, under: true });

  const toWorld = q => [c[0] + q[0] * R[0], c[1] + q[1] * R[1], c[2] + q[2] * R[2]];
  const normalAt = q => normalize([q[0] / R[0], q[1] / R[1], q[2] / R[2]]);
  const shell = 1 + volume / Math.min(R[0], R[1], R[2]);
  const keepOut = (p, sideSign) => {
    // Stay outside the skull, at the gap `volume`.
    const q = [(p[0] - c[0]) / R[0], (p[1] - c[1]) / R[1], (p[2] - c[2]) / R[2]];
    const m = Math.hypot(q[0], q[1], q[2]);
    let out = p;
    if (m < shell && m > 1e-9) out = toWorld(scaleV(q, shell / m));
    // Keep the face clear: a lock that is not a fringe moves to the side of it.
    if (sideSign !== 0) {
      const qq = [(out[0] - c[0]) / R[0], (out[1] - c[1]) / R[1], (out[2] - c[2]) / R[2]];
      if (qq[2] > 0.1 && qq[1] < hf + 0.1 && qq[1] > -1.25 && Math.abs(qq[0]) < 0.82) out = [c[0] + sideSign * 0.82 * R[0], out[1], out[2]];
    }
    for (const f of avoid) {
      const d = f.distance(out[0], out[1], out[2]);
      if (d < volume) {
        const nrm = fieldNormal(f, out, Math.max(1e-4, volume * 0.25));
        if (nrm) out = addV(out, scaleV(nrm, volume - d));
      }
    }
    return out;
  };

  const locks = [];
  for (const { q, under } of roots) {
    const phi = Math.atan2(q[0], q[2]);
    const isFringe = !under && fringe > 0 && Math.abs(phi) < 55 * DEG && q[1] < hf + 0.45;
    if (under && Math.abs(phi) < 55 * DEG && q[1] < hf + 0.3) continue; // never over the forehead
    const L = isFringe ? fringe : byAzimuth(phi, lengths) * (under ? 0.96 : 1);
    if (!(L > 1e-4)) continue;
    const nW = normalAt(q);
    const sideSign = isFringe ? 0 : (Math.abs(q[0]) > 1e-3 ? Math.sign(q[0]) : (rnd() < 0.5 ? -1 : 1));
    let g;
    if (isFringe) g = [q[0] * 0.3, -0.35, 1];
    else if (part === 'none') {
      const crown = normalize([0, 0.85, -0.5]);
      g = subV(q, crown);
      if (lenV(g) < 0.05) g = down.slice();
      g = addV(normalize(g), [0, -0.3, 0]);
    } else {
      // Away from the parting on the front half of the head; behind the
      // crown everything falls down the back (no parting down the nape).
      const partX = part === 'side' ? 0.35 : 0;
      const s = q[0] - partX >= 0 ? 1 : -1;
      const w = smoothstep((q[2] + 0.15) / 0.5);
      g = addV(scaleV([q[0] * 0.5, -1, -0.45], 1 - w), scaleV([s, -0.45, -0.2], w));
    }
    g = subV(g, scaleV(nW, dot(g, nW)));
    let dir = normalize(g, down);
    let p = addV(toWorld(q), scaleV(nW, under ? volume * 0.4 : volume));
    const steps = Math.max(10, Math.min(48, Math.ceil(L / Math.max(width * 0.45, 1e-4))));
    const ds = L / steps;
    const pts = [p];
    for (let s = 1; s <= steps; s += 1) {
      const travelled = s * ds;
      // Hair hugs the head first, then gravity wins.
      const pull = Math.min(1, ds / (0.6 * rMean)) * (0.3 + 0.7 * smoothstep(travelled / (1.1 * rMean)));
      dir = normalize(addV(scaleV(dir, 1 - pull), scaleV(down, pull)), down);
      if (p[1] < c[1] && spread > 0) {
        const h = normalize([p[0] - c[0], 0, p[2] - c[2]], [0, 0, -1]);
        dir = normalize(addV(dir, scaleV(h, spread * (ds / rMean) * 0.5)), down);
      }
      let next = keepOut(addV(p, scaleV(dir, ds)), sideSign);
      const moved = subV(next, p);
      if (lenV(moved) > 1e-9) dir = normalize(moved);
      // Never more than one step a step: a push-out must not stretch the lock.
      if (lenV(moved) > ds * 1.5) next = addV(p, scaleV(normalize(moved), ds * 1.5));
      p = next;
      pts.push(p);
    }
    // Only a small phase jitter: neighbouring locks wave TOGETHER (random
    // phases made the tips cross and tangle into worms).
    locks.push({ pts, L, phase: (rnd() - 0.5) * 0.7, under });
  }

  // Frames along a lock: tangent t, n facing away from the head, b across.
  const framesOf = (pts) => pts.map((p, j) => {
    const a = pts[Math.max(0, j - 1)], b = pts[Math.min(pts.length - 1, j + 1)];
    const t = normalize(subV(b, a), down);
    const lift = p[1] > c[1] ? 1 : 0.15;
    let o = normalize([(p[0] - c[0]) / (R[0] * R[0]), ((p[1] - c[1]) * lift) / (R[1] * R[1]), (p[2] - c[2]) / (R[2] * R[2])], [0, 0, -1]);
    o = subV(o, scaleV(t, dot(o, t)));
    if (lenV(o) < 1e-6) o = Math.abs(t[1]) > 0.9 ? [0, 0, 1] : [0, 1, 0];
    const nn = normalize(subV(o, scaleV(t, dot(o, t))));
    return { t, n: nn, b: normalize(cross(t, nn)) };
  });

  // One wavelength for the whole head, measured downward in height: the
  // waves line up across locks like real wavy hair.
  const wavelength = Math.max(1e-4, lengths.reduce((s, v) => s + v, 0) / lengths.length / Math.max(0.5, waves));
  const groups = [];
  const lockPoints = [];
  for (const lock of locks) {
    let pts = lock.pts;
    const along = [0];
    for (let j = 1; j < pts.length; j += 1) along.push(along[j - 1] + lenV(subV(pts[j], pts[j - 1])));
    const total = along[along.length - 1] || 1;
    const lw = lock.under ? width * 1.8 : width;
    const lt = lock.under ? thickness * 0.55 : thickness;
    if (!lock.under && (wave > 0 || flip !== 0)) {
      const frames = framesOf(pts);
      pts = pts.map((p, j) => {
        const u = along[j] / total;
        const w = wave * Math.sin((2 * Math.PI * (c[1] - lock.pts[j][1])) / wavelength + lock.phase) * smoothstep(u / 0.2);
        const f = flip * smoothstep((u - 0.65) / 0.35);
        return addV(p, addV(scaleV(frames[j].b, w), scaleV(frames[j].n, f)));
      });
    }
    const frames = framesOf(pts);
    // Tapered toward the tip, but never thinner than the mesh grid can hold
    // (a tip below it breaks into specks).
    const minHalf = minThickness / (2 * lt);
    const half = along.map(d => Math.max(minHalf, (lw / 2) * (1 - (1 - taper) * smoothstep((d / total - 0.45) / 0.55))));
    const segs = [];
    for (let j = 0; j < pts.length - 1; j += 1) {
      const seg = subV(pts[j + 1], pts[j]);
      const len = lenV(seg);
      if (len < 1e-7) continue;
      const t = scaleV(seg, 1 / len);
      let nn = subV(frames[j].n, scaleV(t, dot(frames[j].n, t)));
      if (lenV(nn) < 1e-6) nn = frames[j].b;
      nn = normalize(nn);
      const bb = normalize(cross(t, nn));
      // A round cone squashed across the lock: flat side facing out.
      segs.push(sdfTransform(sdfRoundCone([0, 0, 0], [0, 0, len], half[j], half[j + 1]), basisMatrix(bb, scaleV(nn, lt), t, pts[j])));
    }
    if (segs.length) { groups.push(segs); lockPoints.push(pts); }
  }

  let capField = null;
  if (cap) {
    // A shell over the scalp up to the hairline, so no bald patch shows between locks.
    const grow = volume + width * thickness * 0.35;
    const ell = sdfTransform(sdfSphere(1), multiply(translation(c), scaling(R.map(r => r + grow))));
    const k = Math.max(volume, width * 0.2);
    // Unit-space plane value -> about metres (a lower bound: divide by the gradient).
    const planeScale = 1 / Math.hypot(1 / R[1], hB / R[2]);
    capField = {
      bounds: ell.bounds,
      distance(x, y, z) {
        const d = ell.distance(x, y, z);
        const below = (hairlineAt((z - c[2]) / R[2]) - (y - c[1]) / R[1]) * planeScale;
        return -smin(-d, -below, k);
      }
    };
  }
  return { groups, locks: lockPoints, cap: capField };
}
