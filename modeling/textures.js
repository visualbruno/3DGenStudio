// Procedural, tileable textures for the modeling materials (materials.js).
//
// Each material gives three square images that repeat seamlessly:
//   albedo  sRGB base colour
//   orm     R = ambient occlusion, G = roughness, B = metalness (glTF packs
//           metallicRoughness in G/B and reads occlusion from R)
//   normal  tangent space, glTF convention: +X = +u (right), +Y = image UP
//           (toward v = 0), +Z out of the surface
// from one generator per pattern (wood, brick, cobblestone...). Generators
// work in TILE coordinates (u, v in 0..1, periodic noise and cells), so the
// same material at 512, 1024 or 2048 px is the same picture in more detail -
// the lit preview samples a 512 version of exactly what the GLB holds.
//
// Relief: each pattern writes a height 0..1; the normal map comes from its
// slope in METRES (height x the material's depth, over the texel size =
// scale / size), so a 1 cm deep mortar joint stays 1 cm deep at any size.
import { Buffer } from 'node:buffer';
import { setImmediate } from 'node:timers';
import jpeg from 'jpeg-js';
import { encodePng } from '../vfx/png.js';

const clamp01 = v => (v < 0 ? 0 : v > 1 ? 1 : v);
const smoothstep = (a, b, x) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };
const mix = (a, b, t) => a + (b - a) * t;
const frac = x => x - Math.floor(x);

// ---- periodic noise ------------------------------------------------------------

const GRAD_X = new Float64Array(16), GRAD_Y = new Float64Array(16);
for (let i = 0; i < 16; i += 1) { GRAD_X[i] = Math.cos((i / 16) * Math.PI * 2); GRAD_Y[i] = Math.sin((i / 16) * Math.PI * 2); }

function hash3(x, y, seed) {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(seed | 0, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return h >>> 0;
}
const hashFloat = (x, y, seed) => hash3(x, y, seed) / 4294967296;
const wrap = (i, p) => ((i % p) + p) % p;

/** Gradient noise, about -1..1, periodic with px cells along x and py along y. */
function noise(x, y, px, py, seed) {
  const ix = Math.floor(x), iy = Math.floor(y);
  const fx = x - ix, fy = y - iy;
  const x0 = wrap(ix, px), x1 = wrap(ix + 1, px), y0 = wrap(iy, py), y1 = wrap(iy + 1, py);
  const g00 = hash3(x0, y0, seed) & 15, g10 = hash3(x1, y0, seed) & 15, g01 = hash3(x0, y1, seed) & 15, g11 = hash3(x1, y1, seed) & 15;
  const n00 = GRAD_X[g00] * fx + GRAD_Y[g00] * fy;
  const n10 = GRAD_X[g10] * (fx - 1) + GRAD_Y[g10] * fy;
  const n01 = GRAD_X[g01] * fx + GRAD_Y[g01] * (fy - 1);
  const n11 = GRAD_X[g11] * (fx - 1) + GRAD_Y[g11] * (fy - 1);
  const ux = fx * fx * fx * (fx * (fx * 6 - 15) + 10), uy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
  return 1.4 * mix(mix(n00, n10, ux), mix(n01, n11, ux), uy);
}

/** Fractal noise over the tile (u, v in 0..1): `pu` x `pv` cells at the first octave. */
function fbm2(u, v, pu, pv, octaves, seed) {
  let sum = 0, amp = 0.5, norm = 0, f = 1;
  for (let o = 0; o < octaves; o += 1) {
    sum += amp * noise(u * pu * f, v * pv * f, pu * f, pv * f, seed + o * 1013);
    norm += amp;
    amp *= 0.5;
    f *= 2;
  }
  return sum / norm;
}
const fbm = (u, v, p, octaves, seed) => fbm2(u, v, p, p, octaves, seed);

/** Periodic Voronoi cells (p x p per tile): distances to the nearest two points, and the cell id. */
const VOR = { f1: 0, f2: 0, id: 0 };
function voronoi(u, v, p, jitter, seed) {
  const x = u * p, y = v * p;
  const ix = Math.floor(x), iy = Math.floor(y);
  let f1 = 9, f2 = 9, id = 0;
  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      const cx = ix + dx, cy = iy + dy;
      const wx = wrap(cx, p), wy = wrap(cy, p);
      const h = hash3(wx, wy, seed);
      const ox = cx + 0.5 + (((h & 0xffff) / 65536) - 0.5) * jitter;
      const oy = cy + 0.5 + (((h >>> 16) / 65536) - 0.5) * jitter;
      const d = Math.hypot(x - ox, y - oy);
      if (d < f1) { f2 = f1; f1 = d; id = h; } else if (d < f2) f2 = d;
    }
  }
  VOR.f1 = f1; VOR.f2 = f2; VOR.id = id;
  return VOR;
}

// ---- patterns ----------------------------------------------------------------
// Each fills, per pixel i at tile coordinates (u, v): H height 0..1, A sRGB
// colour, R roughness, M metalness. c = colour, k = accent, s = seed.

function rgbSet(A, i, r, g, b) { A[i * 3] = r; A[i * 3 + 1] = g; A[i * 3 + 2] = b; }
function rgbMix(A, i, c, k, t, mul = 1) {
  A[i * 3] = mix(c[0], k[0], t) * mul; A[i * 3 + 1] = mix(c[1], k[1], t) * mul; A[i * 3 + 2] = mix(c[2], k[2], t) * mul;
}

const PATTERNS = {
  plain(px, m) {
    px((i, u, v, A, H, R, M) => { rgbSet(A, i, ...m.color); H[i] = 0.5; R[i] = m.roughness; M[i] = m.metallic; });
  },
  painted(px, m) {
    const { color: c, accent: k, seed: s, wear: w } = m;
    const thr = 1 - w * 0.55;
    px((i, u, v, A, H, R, M) => {
      const peel = fbm(u, v, 48, 2, s);
      const big = fbm(u, v, 3, 4, s + 1);
      const chip = smoothstep(thr, thr + 0.03, fbm(u, v, 5, 6, s + 2) * 0.5 + 0.5 + 0.08 * fbm(u, v, 40, 2, s + 4));
      const metal = 1 + 0.12 * fbm(u, v, 64, 2, s + 3);
      A[i * 3] = mix(c[0] * (1 + 0.04 * big), k[0] * metal, chip);
      A[i * 3 + 1] = mix(c[1] * (1 + 0.04 * big), k[1] * metal, chip);
      A[i * 3 + 2] = mix(c[2] * (1 + 0.04 * big), k[2] * metal, chip);
      H[i] = mix(0.6 + 0.25 * peel, 0.15, chip);
      R[i] = mix(m.roughness + 0.05 * peel, 0.38, chip);
      M[i] = mix(m.metallic, 1, chip);
    });
  },
  brushed(px, m) {
    const { color: c, seed: s, wear: w } = m;
    px((i, u, v, A, H, R, M) => {
      const st = fbm2(u, v, 3, 320, 3, s);
      const smudge = fbm(u, v, 4, 4, s + 1) * 0.5 + 0.5;
      const t = 1 + 0.025 * st;
      rgbSet(A, i, c[0] * t, c[1] * t, c[2] * t);
      H[i] = 0.5 + 0.5 * st;
      R[i] = m.roughness + 0.04 * st + w * 0.2 * smudge;
      M[i] = m.metallic;
    });
  },
  polished(px, m) {
    const { color: c, seed: s, wear: w } = m;
    px((i, u, v, A, H, R, M) => {
      const smudge = fbm(u, v, 4, 5, s) * 0.5 + 0.5;
      const t = (1 + 0.025 * fbm(u, v, 8, 3, s + 1)) * (1 - 0.25 * w * smudge);
      rgbSet(A, i, c[0] * t, c[1] * t, c[2] * t);
      H[i] = 0.5;
      R[i] = m.roughness + (0.04 + 0.2 * w) * smudge;
      M[i] = m.metallic;
    });
  },
  rust(px, m) {
    const { color: c, accent: k, seed: s, wear: w } = m;
    const thr = 1 - w;
    px((i, u, v, A, H, R, M) => {
      const n = fbm(u, v, 4, 6, s) * 0.5 + 0.5 + 0.15 * fbm(u, v, 24, 3, s + 1);
      const t = smoothstep(thr - 0.06, thr + 0.06, n);
      const mt = 1 + 0.05 * fbm(u, v, 16, 3, s + 2);
      const rt = mix(0.55, 1.15, fbm(u, v, 32, 4, s + 3) * 0.5 + 0.5);
      A[i * 3] = mix(c[0] * mt, k[0] * rt, t); A[i * 3 + 1] = mix(c[1] * mt, k[1] * rt, t); A[i * 3 + 2] = mix(c[2] * mt, k[2] * rt, t);
      H[i] = mix(0.4, 0.6 + 0.3 * fbm(u, v, 48, 3, s + 4), t);
      R[i] = mix(m.roughness, 0.88, t);
      M[i] = mix(m.metallic, 0, t);
    });
  },
  wood(px, m) {
    const { color: c, accent: k, seed: s } = m;
    px((i, u, v, A, H, R, M) => {
      const ring = frac(v * 16 + 0.9 * fbm(u, v, 2, 4, s));
      const late = ring ** 4;
      const fibre = fbm2(u, v, 6, 260, 3, s + 1);
      const tone = clamp01(0.55 * late + 0.2 * (fibre * 0.5 + 0.5));
      rgbMix(A, i, c, k, tone, 1 + 0.06 * fbm(u, v, 3, 3, s + 3));
      H[i] = 0.5 - 0.25 * late + 0.15 * fibre;
      R[i] = m.roughness + 0.08 * late;
      M[i] = m.metallic;
    });
  },
  planks(px, m) {
    const { color: c, accent: k, seed: s } = m;
    const rows = 6, gap = 0.0025;
    px((i, u, v, A, H, R, M) => {
      const row = Math.floor(v * rows), fv = v * rows - row;
      const rh = hash3(row, 7, s);
      const n = 1 + (rh % 3);
      const su = frac(u - (rh >>> 8) / 16777216) * n;
      const board = Math.floor(su), fu = su - board;
      const bh = hashFloat(row, board, s + 11);
      const edge = Math.min(Math.min(fv, 1 - fv) / rows, Math.min(fu, 1 - fu) / n);
      if (edge < gap) {
        const t = 0.5 + 0.15 * fbm(u, v, 64, 2, s + 5);
        rgbSet(A, i, k[0] * t, k[1] * t, k[2] * t);
        H[i] = 0; R[i] = 0.92; M[i] = 0;
        return;
      }
      const bevel = smoothstep(gap, gap * 3, edge);
      const ring = frac(fv * 3 + bh * 7 + 1.3 * fbm(u + bh, v, 2, 4, s));
      const late = ring ** 4;
      const fibre = fbm2(u + bh, v, 6, 260, 3, s + 1);
      const tone = clamp01(0.5 * late + 0.2 * (fibre * 0.5 + 0.5));
      rgbMix(A, i, c, k, tone, 1 + (bh - 0.5) * 0.28);
      H[i] = bevel * (0.85 + 0.08 * fibre - 0.05 * late);
      R[i] = m.roughness + 0.06 * late;
      M[i] = m.metallic;
    });
  },
  bark(px, m) {
    const { color: c, accent: k, seed: s } = m;
    px((i, u, v, A, H, R, M) => {
      const wu = u + 0.08 * fbm(u, v, 3, 3, s + 1);
      let rid = 1 - Math.abs(fbm2(wu, v, 9, 2, 4, s));
      rid = rid * rid * rid;
      const fine = fbm(u, v, 32, 3, s + 2);
      rgbMix(A, i, k, c, smoothstep(0.1, 0.7, rid), 1 + 0.1 * fbm(u, v, 16, 3, s + 3));
      H[i] = clamp01(rid * 0.85 + 0.1 * fine + 0.05);
      R[i] = m.roughness;
      M[i] = m.metallic;
    });
  },
  stone(px, m) {
    const { color: c, accent: k, seed: s } = m;
    px((i, u, v, A, H, R, M) => {
      const n = fbm(u, v, 4, 6, s);
      const strata = fbm2(u, v, 1, 6, 3, s + 4);
      const vor = voronoi(u + 0.04 * fbm(u, v, 8, 2, s + 5), v, 3, 1, s + 1);
      const crack = (1 - smoothstep(0.0, 0.02, vor.f2 - vor.f1)) * smoothstep(0.05, 0.35, fbm(u, v, 3, 3, s + 3));
      const t = clamp01(0.5 + 0.5 * n + 0.25 * strata);
      rgbMix(A, i, k, c, t, (1 + 0.1 * fbm(u, v, 64, 2, s + 2)) * (1 - 0.3 * crack));
      H[i] = clamp01(0.5 + 0.35 * n + 0.1 * strata - 0.35 * crack);
      R[i] = m.roughness - 0.08 * n;
      M[i] = m.metallic;
    });
  },
  cobble(px, m) {
    const { color: c, accent: k, seed: s } = m;
    px((i, u, v, A, H, R, M) => {
      const vor = voronoi(u, v, 5, 0.75, s);
      const edge = vor.f2 - vor.f1, id = vor.id;
      const stone = smoothstep(0.035, 0.16, edge);
      const j = ((id & 0xff) / 255 - 0.5) * 0.3, hue = (((id >>> 8) & 0xff) / 255 - 0.5) * 0.08;
      const speck = 1 + 0.07 * fbm(u, v, 48, 2, s + 2);
      const gapT = 0.8 + 0.2 * fbm(u, v, 32, 2, s + 3);
      A[i * 3] = mix(k[0] * gapT, c[0] * (1 + j + hue) * speck, stone);
      A[i * 3 + 1] = mix(k[1] * gapT, c[1] * (1 + j) * speck, stone);
      A[i * 3 + 2] = mix(k[2] * gapT, c[2] * (1 + j - hue) * speck, stone);
      H[i] = clamp01(stone * (0.55 + 0.4 * Math.sqrt(clamp01(edge * 2.2)) + 0.06 * fbm(u, v, 24, 3, s + 4)) + 0.05);
      R[i] = mix(0.95, m.roughness - 0.05, stone);
      M[i] = m.metallic;
    });
  },
  brick(px, m) {
    const { color: c, accent: k, seed: s } = m;
    const rows = 12, cols = 4, half = 0.0055;
    px((i, u, v, A, H, R, M) => {
      const row = Math.floor(v * rows), fv = v * rows - row;
      const su = u * cols + (row & 1) * 0.5;
      const col = wrap(Math.floor(su), cols), fu = frac(su);
      const edge = Math.min(Math.min(fu, 1 - fu) / cols, Math.min(fv, 1 - fv) / rows);
      const brick = smoothstep(half, half + 0.004, edge);
      const h = hashFloat(row, col, s);
      const burnt = hashFloat(row, col, s + 9) < 0.1 ? 0.72 : 1;
      const bt = (1 + (h - 0.5) * 0.3) * burnt * (1 + 0.06 * fbm(u, v, 96, 2, s + 1));
      const mt = 0.9 + 0.1 * fbm(u, v, 64, 2, s + 2);
      A[i * 3] = mix(k[0] * mt, c[0] * bt, brick); A[i * 3 + 1] = mix(k[1] * mt, c[1] * bt, brick); A[i * 3 + 2] = mix(k[2] * mt, c[2] * bt, brick);
      H[i] = clamp01(brick * (0.85 + 0.1 * fbm(u, v, 32, 3, s + 3)) + (1 - brick) * (0.15 + 0.05 * fbm(u, v, 96, 2, s + 4)));
      R[i] = mix(0.95, m.roughness, brick);
      M[i] = m.metallic;
    });
  },
  plaster(px, m) {
    const { color: c, accent: k, seed: s, wear: w } = m;
    px((i, u, v, A, H, R, M) => {
      const n = fbm(u, v, 6, 6, s);
      const st = w > 0 ? smoothstep(1 - w * 0.8, 1.05 - w * 0.8, fbm(u, v, 3, 5, s + 3) * 0.5 + 0.5) * 0.6 : 0;
      rgbMix(A, i, c, k, st, 1 + 0.035 * fbm(u, v, 3, 4, s + 2));
      H[i] = 0.5 + 0.3 * n + 0.1 * fbm(u, v, 64, 2, s + 1);
      R[i] = m.roughness;
      M[i] = m.metallic;
    });
  },
  concrete(px, m) {
    const { color: c, accent: k, seed: s, wear: w } = m;
    px((i, u, v, A, H, R, M) => {
      const n = fbm(u, v, 8, 5, s);
      const vor = voronoi(u, v, 40, 1, s + 5);
      const pit = (vor.id & 0xff) < 60 ? 1 - smoothstep(0.04, 0.1, vor.f1) : 0;
      const st = w > 0 ? smoothstep(1 - w * 0.8, 1.05 - w * 0.8, fbm(u, v, 3, 5, s + 3) * 0.5 + 0.5) * 0.6 : 0;
      rgbMix(A, i, c, k, st, (1 + 0.06 * fbm(u, v, 4, 4, s + 1) + 0.03 * fbm(u, v, 64, 2, s + 2)) * (1 - 0.12 * pit));
      H[i] = clamp01(0.6 + 0.1 * n - 0.5 * pit);
      R[i] = m.roughness;
      M[i] = m.metallic;
    });
  },
  leather(px, m) {
    const { color: c, seed: s } = m;
    px((i, u, v, A, H, R, M) => {
      const vor = voronoi(u, v, 28, 1, s);
      const crease = 1 - smoothstep(0, 0.15, vor.f2 - vor.f1);
      const n = fbm(u, v, 4, 4, s + 2);
      const t = (1 + 0.08 * n) * (1 - 0.25 * crease);
      rgbSet(A, i, c[0] * t, c[1] * t, c[2] * t);
      H[i] = 0.6 - 0.4 * crease + 0.1 * fbm(u, v, 64, 2, s + 1);
      R[i] = m.roughness + 0.1 * crease - 0.05 * n;
      M[i] = m.metallic;
    });
  },
  fabric(px, m) {
    const { color: c, seed: s } = m;
    const T = 40;
    px((i, u, v, A, H, R, M) => {
      const x = u * T, y = v * T;
      const ix = Math.floor(x), iy = Math.floor(y);
      const over = (ix + iy) & 1;
      const p = over ? Math.sin(Math.PI * (x - ix)) : Math.sin(Math.PI * (y - iy));
      const along = over ? Math.sin(Math.PI * (y - iy)) : Math.sin(Math.PI * (x - ix));
      const tone = (hashFloat(over ? ix : 0, over ? 0 : iy, s + over) - 0.5) * 0.08;
      const h = 0.5 * p + 0.3 * p * along + 0.08 * fbm(u, v, 128, 2, s + 2);
      const t = (0.74 + 0.3 * h) * (1 + tone);
      rgbSet(A, i, c[0] * t, c[1] * t, c[2] * t);
      H[i] = clamp01(h + 0.15);
      R[i] = m.roughness;
      M[i] = m.metallic;
    });
  },
  skin(px, m) {
    const { color: c, seed: s } = m;
    px((i, u, v, A, H, R, M) => {
      const vor = voronoi(u, v, 70, 1, s);
      const pit = (vor.id & 1) ? 1 - smoothstep(0.05, 0.16, vor.f1) : 0;
      const fine = fbm(u, v, 48, 3, s + 1);
      const red = (fbm(u, v, 5, 4, s + 2) * 0.5 + 0.5) * 0.6;
      const t = (1 + 0.04 * fbm(u, v, 3, 4, s + 3)) * (1 - 0.1 * pit);
      rgbSet(A, i, c[0] * mix(1, 1.06, red) * t, c[1] * mix(1, 0.9, red) * t, c[2] * mix(1, 0.9, red) * t);
      H[i] = 0.55 + 0.2 * fine - 0.35 * pit;
      R[i] = m.roughness + 0.08 * fine;
      M[i] = m.metallic;
    });
  },
  ceramic(px, m) {
    const { color: c, seed: s } = m;
    px((i, u, v, A, H, R, M) => {
      const t = 1 + 0.015 * fbm(u, v, 4, 4, s);
      rgbSet(A, i, c[0] * t, c[1] * t, c[2] * t);
      H[i] = 0.5;
      R[i] = m.roughness + 0.03 * fbm(u, v, 8, 3, s + 1);
      M[i] = m.metallic;
    });
  },
  plastic(px, m) {
    const { color: c, seed: s } = m;
    px((i, u, v, A, H, R, M) => {
      const t = 1 + 0.02 * fbm(u, v, 4, 4, s);
      rgbSet(A, i, c[0] * t, c[1] * t, c[2] * t);
      H[i] = 0.5 + 0.3 * fbm(u, v, 96, 2, s + 2);
      R[i] = m.roughness + 0.04 * fbm(u, v, 16, 3, s + 1);
      M[i] = m.metallic;
    });
  },
  rubber(px, m) {
    const { color: c, seed: s } = m;
    px((i, u, v, A, H, R, M) => {
      const t = 1 + 0.05 * fbm(u, v, 6, 3, s);
      rgbSet(A, i, c[0] * t, c[1] * t, c[2] * t);
      H[i] = 0.5 + 0.4 * fbm(u, v, 64, 3, s + 1);
      R[i] = m.roughness + 0.05 * fbm(u, v, 8, 3, s + 2);
      M[i] = m.metallic;
    });
  },
  dirt(px, m) {
    const { color: c, accent: k, seed: s } = m;
    px((i, u, v, A, H, R, M) => {
      const n = fbm(u, v, 5, 6, s);
      const vor = voronoi(u, v, 22, 1, s + 1);
      const dome = (vor.id & 0xff) < 50 ? 1 - smoothstep(0.08, 0.3, vor.f1) : 0;
      const peb = smoothstep(0, 0.25, dome) * 0.8;
      const j = 1 + (((vor.id >>> 8) & 0xff) / 255 - 0.5) * 0.3;
      const t = clamp01(0.5 + 0.6 * n);
      for (let ch = 0; ch < 3; ch += 1) {
        const soil = mix(k[ch], c[ch], t);
        const pebble = mix(c[ch], [0.5, 0.48, 0.45][ch], 0.4) * j;
        A[i * 3 + ch] = mix(soil, pebble, peb);
      }
      H[i] = clamp01(0.35 + 0.25 * n + 0.45 * dome + 0.05 * fbm(u, v, 64, 2, s + 2));
      R[i] = m.roughness - 0.15 * peb;
      M[i] = m.metallic;
    });
  },
  grass(px, m) {
    const { color: c, accent: k, seed: s } = m;
    px((i, u, v, A, H, R, M) => {
      const b = fbm2(u, v, 96, 8, 3, s);
      const mott = fbm(u, v, 3, 5, s + 1) * 0.5 + 0.5;
      rgbMix(A, i, c, k, smoothstep(0.3, 0.8, mott), 0.75 + 0.35 * (b * 0.5 + 0.5));
      H[i] = 0.5 + 0.5 * b;
      R[i] = m.roughness;
      M[i] = m.metallic;
    });
  }
};
export const PATTERN_NAMES = Object.keys(PATTERNS);

// ---- generation ---------------------------------------------------------------------

function transpose(arr, n, channels) {
  const out = new arr.constructor(arr.length);
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      for (let c = 0; c < channels; c += 1) out[(x * n + y) * channels + c] = arr[(y * n + x) * channels + c];
    }
  }
  return out;
}

/** Box blur with wrap-around (separable), radius r pixels. */
function blurWrap(src, n, r) {
  const tmp = new Float32Array(n * n), out = new Float32Array(n * n);
  const w = 1 / (2 * r + 1);
  for (let y = 0; y < n; y += 1) {
    let sum = 0;
    for (let x = -r; x <= r; x += 1) sum += src[y * n + wrap(x, n)];
    for (let x = 0; x < n; x += 1) {
      tmp[y * n + x] = sum * w;
      sum += src[y * n + wrap(x + r + 1, n)] - src[y * n + wrap(x - r, n)];
    }
  }
  for (let x = 0; x < n; x += 1) {
    let sum = 0;
    for (let y = -r; y <= r; y += 1) sum += tmp[wrap(y, n) * n + x];
    for (let y = 0; y < n; y += 1) {
      out[y * n + x] = sum * w;
      sum += tmp[wrap(y + r + 1, n) * n + x] - tmp[wrap(y - r, n) * n + x];
    }
  }
  return out;
}

const toByte = v => (v <= 0 ? 0 : v >= 1 ? 255 : Math.round(v * 255));

// Rows generated between two pauses (asynchronous generation). The MCP tools
// run INSIDE the backend: a save that generated textures in one go froze its
// event loop for seconds, and the tool's next loopback request then went out
// on a keep-alive socket the server was closing - "fetch failed".
const BAND_PIXELS = 256 * 1024;

/**
 * Generate a material's three images at `size` px, as steps: a generator that
 * pauses (yields) between bands of rows and returns
 * { size, albedo, orm, normal } - RGB Uint8Arrays (size*size*3) - with
 * `uniform` when every pixel is the same (plain materials).
 */
function* textureSteps(m, size) {
  const n = size;
  const pattern = PATTERNS[m.pattern] || PATTERNS.plain;
  if (pattern === PATTERNS.plain) {
    const albedo = new Uint8Array(n * n * 3), orm = new Uint8Array(n * n * 3), normal = new Uint8Array(n * n * 3);
    const a = m.color.map(toByte), o = [255, toByte(m.roughness), toByte(m.metallic)];
    for (let i = 0; i < n * n; i += 1) {
      albedo[i * 3] = a[0]; albedo[i * 3 + 1] = a[1]; albedo[i * 3 + 2] = a[2];
      orm[i * 3] = o[0]; orm[i * 3 + 1] = o[1]; orm[i * 3 + 2] = o[2];
      normal[i * 3] = 128; normal[i * 3 + 1] = 128; normal[i * 3 + 2] = 255;
    }
    return { size: n, albedo, orm, normal, uniform: true };
  }
  let H = new Float32Array(n * n), A = new Float32Array(n * n * 3), R = new Float32Array(n * n), M = new Float32Array(n * n);
  const inv = 1 / n;
  const band = Math.max(1, Math.floor(BAND_PIXELS / n));
  for (let y0 = 0; y0 < n; y0 += band) {
    // Patterns are per pixel, so each band runs the pattern over its rows only.
    pattern((fn) => {
      for (let y = y0; y < Math.min(n, y0 + band); y += 1) {
        const v = (y + 0.5) * inv;
        for (let x = 0; x < n; x += 1) fn(y * n + x, (x + 0.5) * inv, v, A, H, R, M);
      }
    }, m);
    yield;
  }
  if (m.rotate === 90) {
    H = transpose(H, n, 1); A = transpose(A, n, 3); R = transpose(R, n, 1); M = transpose(M, n, 1);
  }

  // Cavities: occlusion from the height, and (with wear) grime settling in them.
  const relief = m.depth > 0;
  const blurred = relief ? blurWrap(H, n, Math.max(2, Math.round(n / 128))) : null;
  const albedo = new Uint8Array(n * n * 3), orm = new Uint8Array(n * n * 3), normal = new Uint8Array(n * n * 3);
  const texel = m.scale / n; // metres per pixel
  const slope = m.depth / (2 * texel);
  const grime = m.wear * 0.45;
  for (let y = 0; y < n; y += 1) {
    const yu = wrap(y - 1, n) * n, yd = wrap(y + 1, n) * n;
    for (let x = 0; x < n; x += 1) {
      const i = y * n + x;
      const cav = relief ? clamp01((blurred[i] - H[i]) * 2.5) : 0;
      const ao = 1 - Math.min(0.7, cav);
      const dirt = 1 - grime * cav * 2;
      albedo[i * 3] = toByte(A[i * 3] * dirt);
      albedo[i * 3 + 1] = toByte(A[i * 3 + 1] * dirt);
      albedo[i * 3 + 2] = toByte(A[i * 3 + 2] * dirt);
      orm[i * 3] = toByte(ao);
      orm[i * 3 + 1] = toByte(Math.max(0.03, R[i]));
      orm[i * 3 + 2] = toByte(M[i]);
      if (relief) {
        const nx = -(H[y * n + wrap(x + 1, n)] - H[y * n + wrap(x - 1, n)]) * slope;
        const ny = (H[yd + x] - H[yu + x]) * slope; // +Y = image up: height rising downward tilts it up
        const l = Math.hypot(nx, ny, 1);
        normal[i * 3] = toByte(nx / l * 0.5 + 0.5);
        normal[i * 3 + 1] = toByte(ny / l * 0.5 + 0.5);
        normal[i * 3 + 2] = toByte(1 / l * 0.5 + 0.5);
      } else {
        normal[i * 3] = 128; normal[i * 3 + 1] = 128; normal[i * 3 + 2] = 255;
      }
    }
  }
  return { size: n, albedo, orm, normal, uniform: false };
}

/** A material's images, generated in one go (the renderer's 512 px previews, tests). */
export function generateTextures(m, size) {
  const steps = textureSteps(m, size);
  for (;;) {
    const { done, value } = steps.next();
    if (done) return value;
  }
}

const pause = () => new Promise(resolve => setImmediate(resolve));

/** The same, pausing between bands so the backend keeps serving requests meanwhile. */
export async function generateTexturesAsync(m, size) {
  const steps = textureSteps(m, size);
  for (;;) {
    const { done, value } = steps.next();
    if (done) return value;
    await pause();
  }
}

// ---- caches -------------------------------------------------------------------------
// Keyed by the material's texture key and size: a model is recompiled after
// every edit, and its materials rarely change.

const MAX_TEXTURE_BYTES = 320 * 1024 * 1024;
const textureCache = new Map();
let textureBytes = 0;

/** The material's images at `size` (cached). */
function cachedTextures(key) {
  const hit = textureCache.get(key);
  if (hit) {
    textureCache.delete(key);
    textureCache.set(key, hit);
  }
  return hit;
}

function storeTextures(key, tex) {
  tex.bytes = tex.albedo.length * 3;
  textureCache.set(key, tex);
  textureBytes += tex.bytes;
  while (textureBytes > MAX_TEXTURE_BYTES && textureCache.size > 1) {
    const [oldKey, old] = textureCache.entries().next().value;
    textureCache.delete(oldKey);
    textureBytes -= old.bytes;
  }
  return tex;
}

export function materialTextures(m, size) {
  const key = `${m.key}|${size}`;
  return cachedTextures(key) || storeTextures(key, generateTextures(m, size));
}

async function materialTexturesAsync(m, size) {
  const key = `${m.key}|${size}`;
  return cachedTextures(key) || storeTextures(key, await generateTexturesAsync(m, size));
}

const encodedCache = new Map();

function encodeImage(rgb, n, uniform, quality) {
  const rgba = new Uint8Array(n * n * 4);
  for (let i = 0; i < n * n; i += 1) {
    rgba[i * 4] = rgb[i * 3]; rgba[i * 4 + 1] = rgb[i * 3 + 1]; rgba[i * 4 + 2] = rgb[i * 3 + 2]; rgba[i * 4 + 3] = 255;
  }
  // One colour deflates to almost nothing; a pattern is far smaller as JPEG.
  if (uniform) return { mimeType: 'image/png', data: Buffer.from(encodePng(n, rgba, n)) };
  return { mimeType: 'image/jpeg', data: Buffer.from(jpeg.encode({ data: rgba, width: n, height: n }, quality).data) };
}

/** The three images encoded for a GLB (cached): { albedo, orm, normal } each { mimeType, data }. Pauses between steps. */
export async function encodedTextures(m, size) {
  const key = `${m.key}|${size}`;
  const hit = encodedCache.get(key);
  if (hit) return hit;
  const tex = await materialTexturesAsync(m, size);
  const flat = tex.uniform || m.depth <= 0;
  const out = {};
  for (const [name, quality] of [['albedo', 90], ['orm', 92], ['normal', 94]]) {
    await pause();
    out[name] = encodeImage(tex[name], size, name === 'normal' ? flat : tex.uniform, quality);
  }
  encodedCache.set(key, out);
  if (encodedCache.size > 96) encodedCache.delete(encodedCache.keys().next().value);
  return out;
}

// ---- preview sampling ---------------------------------------------------------------
// The renderer samples a mip chain of the 512 px images (linear colour through
// a table), bilinear on the level that matches the pixel's footprint.

export const PREVIEW_SIZE = 512;
const SRGB_TO_LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i += 1) { const c = i / 255; SRGB_TO_LINEAR[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }

function downsample(src, n) {
  const h = n >> 1, out = new Uint8Array(h * h * 3);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < h; x += 1) {
      for (let c = 0; c < 3; c += 1) {
        const a = src[((2 * y) * n + 2 * x) * 3 + c], b = src[((2 * y) * n + 2 * x + 1) * 3 + c];
        const d = src[((2 * y + 1) * n + 2 * x) * 3 + c], e = src[((2 * y + 1) * n + 2 * x + 1) * 3 + c];
        out[(y * h + x) * 3 + c] = (a + b + d + e + 2) >> 2;
      }
    }
  }
  return out;
}

const previewCache = new Map();

/** A sampler for the renderer: sample(u, v, lod, out) fills out[0..8] = linear albedo rgb, ao, roughness, metalness, normal xyz. */
export function previewSampler(m) {
  const key = m.key;
  let levels = previewCache.get(key);
  if (!levels) {
    const tex = materialTextures(m, PREVIEW_SIZE);
    levels = [{ n: PREVIEW_SIZE, albedo: tex.albedo, orm: tex.orm, normal: tex.normal }];
    while (levels[levels.length - 1].n > 4) {
      const top = levels[levels.length - 1];
      levels.push({ n: top.n >> 1, albedo: downsample(top.albedo, top.n), orm: downsample(top.orm, top.n), normal: downsample(top.normal, top.n) });
    }
    levels.uniform = tex.uniform;
    levels.flat = tex.uniform || m.depth <= 0;
    previewCache.set(key, levels);
    if (previewCache.size > 64) previewCache.delete(previewCache.keys().next().value);
  }
  const maxLevel = levels.length - 1;
  const sample = (u, v, lod, out) => {
    const L = levels[Math.max(0, Math.min(maxLevel, lod | 0))];
    const n = L.n;
    const fx = frac(u) * n - 0.5, fy = frac(v) * n - 0.5;
    const x0f = Math.floor(fx), y0f = Math.floor(fy);
    const tx = fx - x0f, ty = fy - y0f;
    const x0 = wrap(x0f, n), x1 = wrap(x0f + 1, n), y0 = wrap(y0f, n), y1 = wrap(y0f + 1, n);
    const i00 = (y0 * n + x0) * 3, i10 = (y0 * n + x1) * 3, i01 = (y1 * n + x0) * 3, i11 = (y1 * n + x1) * 3;
    const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty;
    const A = L.albedo, O = L.orm, N = L.normal;
    for (let c = 0; c < 3; c += 1) {
      out[c] = SRGB_TO_LINEAR[A[i00 + c]] * w00 + SRGB_TO_LINEAR[A[i10 + c]] * w10 + SRGB_TO_LINEAR[A[i01 + c]] * w01 + SRGB_TO_LINEAR[A[i11 + c]] * w11;
      out[3 + c] = (O[i00 + c] * w00 + O[i10 + c] * w10 + O[i01 + c] * w01 + O[i11 + c] * w11) / 255;
      out[6 + c] = (N[i00 + c] * w00 + N[i10 + c] * w10 + N[i01 + c] * w01 + N[i11 + c] * w11) / 127.5 - 1;
    }
  };
  return { sample, size: PREVIEW_SIZE, uniform: levels.uniform, flat: levels.flat };
}
