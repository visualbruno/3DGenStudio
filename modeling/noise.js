// 3-D noise for the displace op: smooth lumps, ridged rock, cells, streaks.
// Deterministic (a seed, no Math.random), about -1..1 or 0..1 as noted.

const GRADS = new Float64Array([
  1, 1, 0, -1, 1, 0, 1, -1, 0, -1, -1, 0, 1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, -1, 0, 1, 1, 0, -1, 1, 0, 1, -1, 0, -1, -1
]);

function hash(x, y, z, seed) {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(z | 0, 1440662683) ^ Math.imul(seed | 0, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return h >>> 0;
}

const fade = t => t * t * t * (t * (t * 6 - 15) + 10);
const lerp = (a, b, t) => a + (b - a) * t;

function grad(h, x, y, z) {
  const g = (h % 12) * 3;
  return GRADS[g] * x + GRADS[g + 1] * y + GRADS[g + 2] * z;
}

/** Gradient noise, about -1..1, one feature per unit. */
export function noise3(x, y, z, seed = 0) {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  const fx = x - ix, fy = y - iy, fz = z - iz;
  const u = fade(fx), v = fade(fy), w = fade(fz);
  const c = (dx, dy, dz) => grad(hash(ix + dx, iy + dy, iz + dz, seed), fx - dx, fy - dy, fz - dz);
  return lerp(
    lerp(lerp(c(0, 0, 0), c(1, 0, 0), u), lerp(c(0, 1, 0), c(1, 1, 0), u), v),
    lerp(lerp(c(0, 0, 1), c(1, 0, 1), u), lerp(c(0, 1, 1), c(1, 1, 1), u), v),
    w
  ) * 1.1;
}

/** Fractal noise: octaves at doubling frequency, halving amplitude; about -1..1. */
export function fbm3(x, y, z, octaves = 4, seed = 0) {
  let sum = 0, amp = 1, norm = 0, f = 1;
  for (let o = 0; o < octaves; o += 1) {
    sum += amp * noise3(x * f, y * f, z * f, seed + o * 7919);
    norm += amp;
    amp *= 0.5;
    f *= 2.03;
  }
  return sum / norm;
}

/** Ridged fractal noise: sharp creases and ridges like broken rock; about -1..1. */
export function ridged3(x, y, z, octaves = 4, seed = 0) {
  let sum = 0, amp = 1, norm = 0, f = 1;
  for (let o = 0; o < octaves; o += 1) {
    const n = 1 - Math.abs(noise3(x * f, y * f, z * f, seed + o * 7919));
    sum += amp * n * n;
    norm += amp;
    amp *= 0.5;
    f *= 2.03;
  }
  return (sum / norm) * 2 - 1;
}

/** Cells: a dome per cell (hammered metal, scales, cobbles); 0 at the borders .. 1 at the centres. */
export function cells3(x, y, z, seed = 0) {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  let f1 = 9, f2 = 9;
  for (let dz = -1; dz <= 1; dz += 1) {
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        const h = hash(ix + dx, iy + dy, iz + dz, seed);
        const px = ix + dx + (h & 1023) / 1024, py = iy + dy + ((h >>> 10) & 1023) / 1024, pz = iz + dz + ((h >>> 20) & 1023) / 1024;
        const d = Math.hypot(x - px, y - py, z - pz);
        if (d < f1) { f2 = f1; f1 = d; } else if (d < f2) f2 = d;
      }
    }
  }
  return Math.min(1, (f2 - f1) * 1.6);
}
