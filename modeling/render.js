// Lit renders of a model: what render_shot returns and what view_model /
// compare_to_reference show with shading "lit". The flat renderer (view.js)
// reads shapes; this one shows how the model LOOKS - a sun with soft shadows,
// light from the sky, ambient occlusion in the creases, shiny and matte
// surfaces, a ground the model stands on - from a camera the AI places.
//
// CPU only, like the rest of the package (no GPU, no browser, any provider):
//   1. G-buffer: every triangle rasterised at 2x the asked size (anti-aliasing)
//      into triangle id + perspective-correct barycentrics + closeness. The
//      ground (y = 0) is a ray-plane hit per pixel, so it reaches the horizon.
//   2. Shadow map: the model's depth seen from the sun (orthographic), shared
//      by every shot of a call. Soft edges = Poisson-disc filtering.
//   3. Ambient occlusion in screen space (SSAO), at the output size, blurred
//      over its 4x4 sampling pattern.
//   4. Shading per pixel in linear light: GGX specular + Lambert diffuse from
//      the sun, sky light from above and the ground from below, a sky
//      reflection approximated per roughness, fog; ACES tone mapping, sRGB.
//      Materials (materials.js): the part's textures sampled through the same
//      box projection as the GLB's UVs (uv.js) - colour, roughness,
//      metalness, cavity occlusion and the normal map - on the mip level that
//      matches the pixel's footprint; glowing parts add their light.
//
// The look (sky preset, sun, exposure, fog, ground) comes from the model's
// `look` op (ops.js), with the studio preset when there is none.
import { composeGrid, drawText } from '../animation/render.js';
import { VIEW_BASES } from './geom.js';
import { previewSampler } from './textures.js';
import { BOX_FRAMES, boxAxis } from './uv.js';

const SS = 2; // supersampling per axis
const SHADOW_SIZE = 2048;
const AO_SAMPLES = 12;

// ---- colour ---------------------------------------------------------------------

const srgbToLinear = c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const linearToSrgb = c => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);

function rgb(value) {
  if (Array.isArray(value)) return value.map(v => Math.max(0, Math.min(1, Number(v) || 0)));
  let hex = String(value).trim().replace('#', '');
  if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
  return [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
}
const lin = value => rgb(value).map(srgbToLinear);
const scalev = (a, s) => [a[0] * s, a[1] * s, a[2] * s];

// ACES filmic curve (Narkowicz fit).
const aces = x => Math.max(0, Math.min(1, (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14)));

// ---- looks ----------------------------------------------------------------------

// Sky presets. bg = what the background shows (top, horizon); env = what
// lights and reflects (top, horizon) - the studio shows a dark backdrop but
// lights with a bright softbox sky. Sun azimuth: degrees from the model's front
// (+Z) toward its left (+X); elevation: degrees above the horizon.
export const SKIES = {
  studio: {
    bg: ['#1c1f24', '#3a3e46'], env: ['#9aa3b2', '#5d636d'], ground: '#55595f', sky: 0.75, reflect: 2.6,
    sun: { azimuth: -35, elevation: 48, color: '#fff3e2', strength: 3.0, softness: 0.4 }, fog: 0, glow: false,
    desc: 'neutral grey backdrop, a soft key light from the front right - the default, for judging forms'
  },
  day: {
    bg: ['#3f7ed6', '#c4dcf2'], env: ['#5a8fdc', '#c9def0'], ground: '#7b8565', sky: 0.85,
    sun: { azimuth: -40, elevation: 55, color: '#fff5e6', strength: 3.6, softness: 0.18 }, fog: 0.02, glow: true,
    desc: 'clear midday sky, high white sun, crisp shadows'
  },
  golden_hour: {
    bg: ['#40568f', '#e9a774'], env: ['#5a6aa0', '#e8a97c'], ground: '#4e463e', sky: 0.6,
    sun: { azimuth: -65, elevation: 13, color: '#ffb46e', strength: 2.8, softness: 0.25 }, fog: 0.03, glow: true,
    desc: 'low warm sun, long shadows, blue-orange sky'
  },
  overcast: {
    bg: ['#a7aeb6', '#d6d9dc'], env: ['#b4bac2', '#d0d3d6'], ground: '#6c6f6a', sky: 1.15,
    sun: { azimuth: -30, elevation: 62, color: '#e9edf2', strength: 0.9, softness: 1 }, fog: 0.03, glow: false,
    desc: 'grey sky, soft shadowless light: shows colours and materials evenly'
  },
  night: {
    bg: ['#04081a', '#1a2445'], env: ['#16224a', '#34426e'], ground: '#2a2e38', sky: 0.8,
    sun: { azimuth: -45, elevation: 35, color: '#a9beff', strength: 1.6, softness: 0.3 }, fog: 0.03, glow: true, exposure: 1.5,
    desc: 'dark blue sky, a cold moon'
  }
};
export const SKY_NAMES = Object.keys(SKIES);

/**
 * The look a render uses: a sky preset with the look op's overrides.
 * `settings` = the resolved fields of a look op (or null = studio).
 */
export function resolveLook(settings = null) {
  const s = settings || {};
  const preset = SKIES[s.sky] || SKIES.studio;
  const num = (v, def) => (typeof v === 'number' && Number.isFinite(v) ? v : def);
  const az = (num(s.sun_azimuth, preset.sun.azimuth) * Math.PI) / 180;
  const el = (Math.max(-90, Math.min(90, num(s.sun_elevation, preset.sun.elevation))) * Math.PI) / 180;
  const background = s.background ? lin(s.background) : null;
  const fogColor = s.fog_color ? lin(s.fog_color) : null;
  return {
    sky: SKIES[s.sky] ? s.sky : 'studio',
    sunDir: [Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)],
    sunColor: scalev(lin(s.sun_color || preset.sun.color), Math.max(0, num(s.sun_strength, 1)) * preset.sun.strength),
    softness: Math.max(0, Math.min(1, num(s.softness, preset.sun.softness))),
    skyStrength: Math.max(0, num(s.sky_strength, 1)) * preset.sky,
    // Reflections: a studio lights gently but reflects a bright softbox.
    reflectStrength: Math.max(0, num(s.sky_strength, 1)) * preset.sky * (preset.reflect || 1),
    envTop: lin(preset.env[0]),
    envHorizon: lin(preset.env[1]),
    bgTop: background || lin(preset.bg[0]),
    bgHorizon: background || lin(preset.bg[1]),
    groundAlbedo: lin(s.ground_color || preset.ground),
    ground: s.ground !== false,
    fog: Math.max(0, Math.min(1, num(s.fog, preset.fog))),
    fogColor,
    glow: preset.glow && !background,
    exposure: num(s.exposure, 0) + (preset.exposure || 0)
  };
}

// ---- cameras --------------------------------------------------------------------

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const addv = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

// Named shots: direction from the subject toward the camera (+Z = the model's
// front, +X = its left). eye_level and low_hero fix the camera HEIGHT instead.
export const CAMERAS = {
  three_quarter: { dir: [0.7, 0.45, 0.7], desc: 'from the front left, a little above (the classic product shot)' },
  three_quarter_back: { dir: [-0.7, 0.45, -0.7], desc: 'from behind on the right, a little above' },
  front: { dir: [0, 0.08, 1], desc: 'straight from the front' },
  back: { dir: [0, 0.08, -1], desc: 'straight from behind' },
  left: { dir: [1, 0.08, 0], desc: 'from the model\'s left side' },
  right: { dir: [-1, 0.08, 0], desc: 'from the model\'s right side' },
  high: { dir: [0.45, 1.25, 0.75], desc: 'from high above at an angle (layout, tops of things)' },
  eye_level: { dir: [0.6, 0, 0.8], eye: true, desc: 'as a person standing nearby sees it: eyes 1.6 m above the ground (small objects: seen from just above)' },
  low_hero: { dir: [-0.55, 0, 0.84], low: true, desc: 'from near the ground looking up: makes it look big and imposing' }
};
export const CAMERA_NAMES = Object.keys(CAMERAS);

function boxCorners(box) {
  const out = [];
  for (let c = 0; c < 8; c += 1) out.push([c & 1 ? box.max[0] : box.min[0], c & 2 ? box.max[1] : box.min[1], c & 4 ? box.max[2] : box.min[2]]);
  return out;
}

function perspectiveCamera(position, target, fovDeg) {
  const f = norm(sub(target, position));
  let right = cross(f, [0, 1, 0]);
  if (Math.hypot(...right) < 1e-6) right = [1, 0, 0];
  right = norm(right);
  const up = cross(right, f);
  const tanHalf = Math.tan(((fovDeg * Math.PI) / 180) / 2);
  return {
    kind: 'perspective', position, target, fov: fovDeg, f, right, up, tanHalf,
    // -> [x, y] in -1..1 of the frame and the view depth
    view(p) {
      const v = sub(p, position);
      const z = dot(v, f);
      return [dot(v, right) / (z * tanHalf), dot(v, up) / (z * tanHalf), z];
    },
    ray(nx, ny) {
      return { o: position, d: norm(addv(f, addv(scalev(right, nx * tanHalf), scalev(up, ny * tanHalf)))) };
    }
  };
}

function orthoCamera(basis, frame) {
  const far = 1e4;
  return {
    kind: 'ortho', basis, frame, f: scalev(basis.toward, -1), right: basis.right, up: basis.up,
    view(p) {
      return [(dot(p, basis.right) - frame.cx) / frame.half, (dot(p, basis.up) - frame.cy) / frame.half, far - dot(p, basis.toward)];
    },
    ray(nx, ny) {
      const o = addv(addv(scalev(basis.right, frame.cx + nx * frame.half), scalev(basis.up, frame.cy + ny * frame.half)), scalev(basis.toward, far));
      return { o, d: scalev(basis.toward, -1) };
    }
  };
}

/** The camera distance along `dir` (or horizontally, at a fixed height) that frames the box. */
function fitDistance(box, makeCamera, lo, hi, fill = 0.86) {
  const corners = boxCorners(box);
  const fits = (s) => {
    const cam = makeCamera(s);
    for (const c of corners) {
      const [x, y, z] = cam.view(c);
      if (!(z > 0) || Math.abs(x) > fill || Math.abs(y) > fill) return false;
    }
    return true;
  };
  if (!fits(hi)) return hi;
  for (let i = 0; i < 40; i += 1) {
    const mid = (lo + hi) / 2;
    if (fits(mid)) hi = mid; else lo = mid;
  }
  return hi;
}

/**
 * A camera from a shot request: a named shot, or { position, target, fov }.
 * `box` = what to frame (the model, or the focus); `model` = the whole model's
 * box (heights for eye_level / low_hero).
 */
export function shotCamera(shot, box, model = box) {
  const center = box.min.map((v, i) => (v + box.max[i]) / 2);
  const size = box.max.map((v, i) => v - box.min[i]);
  const radius = Math.max(1e-4, Math.hypot(...size) / 2);
  if (shot && typeof shot === 'object') {
    if (!Array.isArray(shot.position) || shot.position.length !== 3) throw new Error('camera: position [x, y, z] is required');
    const target = Array.isArray(shot.target) && shot.target.length === 3 ? shot.target : center;
    if (Math.hypot(...sub(shot.position, target)) < 1e-6) throw new Error('camera: position and target are the same point');
    const fov = Math.max(10, Math.min(100, Number(shot.fov) || 35));
    return { camera: perspectiveCamera(shot.position.map(Number), target.map(Number), fov), name: 'custom' };
  }
  const name = shot || 'three_quarter';
  const preset = CAMERAS[name];
  if (!preset) throw new Error(`camera: unknown shot "${name}" (${CAMERA_NAMES.join(', ')})`);
  const fov = 35;
  if (preset.eye || preset.low) {
    const height = model.max[1] - Math.min(0, model.min[1]);
    // Eyes 1.6 m up for anything a person stands next to; a small object on
    // a table is seen from just above it.
    const camY = preset.eye
      ? (height >= 0.6 ? 1.6 : model.min[1] + height * 1.35 + 0.05 * radius)
      : Math.max(model.min[1] + height * 0.06, 0.02 * radius);
    const target = preset.eye ? center : [center[0], box.min[1] + size[1] * 0.55, center[2]];
    const h = norm([preset.dir[0], 0, preset.dir[2]]);
    const make = s => perspectiveCamera([target[0] + h[0] * s, camY, target[2] + h[2] * s], target, preset.low ? 42 : fov);
    const s = fitDistance(box, make, radius * 0.6, radius * 200);
    return { camera: make(s), name };
  }
  const d = norm(preset.dir);
  const make = s => perspectiveCamera(addv(center, scalev(d, s)), center, fov);
  const s = fitDistance(box, make, radius * 0.6, radius * 200);
  return { camera: make(s), name };
}

// ---- scene ----------------------------------------------------------------------

const CLAY = { albedo: lin('#c8c6c2'), roughness: 0.72, metallic: 0 };

/** Triangles with per-vertex normals and a material per triangle. */
function buildScene(compiled, { mode = 'color', colours = null } = {}) {
  let nv = 0, ni = 0;
  for (const part of compiled.parts) for (const pr of part.primitives) { nv += pr.positions.length; ni += pr.indices.length; }
  const positions = new Float32Array(nv);
  const normals = new Float32Array(nv);
  const indices = new Uint32Array(ni);
  const triMat = new Uint16Array(ni / 3);
  const triAxis = new Uint8Array(ni / 3);
  const materials = [];
  let vo = 0, io = 0;
  compiled.parts.forEach((part, index) => {
    let mat;
    const own = colours?.(part, index);
    if (mode === 'clay') mat = CLAY;
    else if (own) mat = { albedo: own.map(srgbToLinear), roughness: 0.6, metallic: 0 };
    else {
      const m = part.material;
      mat = { albedo: (part.color || [0.78, 0.8, 0.84]).map(srgbToLinear), roughness: Math.max(0.04, part.roughness ?? 0.6), metallic: part.metallic ?? 0 };
      if (m) {
        const sampler = previewSampler(m);
        if (!sampler.uniform) { mat.sampler = sampler; mat.scale = m.scale; }
        if (m.emissive) mat.emit = m.emissive.map(c => srgbToLinear(c) * m.emissiveStrength);
        if (m.glass) { mat.albedo = mat.albedo.map(c => c * 0.12); mat.roughness = Math.max(0.04, Math.min(mat.roughness, 0.1)); }
      }
    }
    const mi = materials.length;
    materials.push(mat);
    for (const pr of part.primitives) {
      positions.set(pr.positions, vo);
      normals.set(pr.normals, vo);
      const base = vo / 3;
      for (let i = 0; i < pr.indices.length; i += 1) indices[io + i] = pr.indices[i] + base;
      triMat.fill(mi, io / 3, (io + pr.indices.length) / 3);
      if (mat.sampler) {
        // The box side of each triangle, from its face (as uv.js projects the GLB).
        const Pp = pr.positions, Ip = pr.indices;
        for (let t = 0; t < Ip.length; t += 3) {
          const a = Ip[t] * 3, b = Ip[t + 1] * 3, c = Ip[t + 2] * 3;
          const e1x = Pp[b] - Pp[a], e1y = Pp[b + 1] - Pp[a + 1], e1z = Pp[b + 2] - Pp[a + 2];
          const e2x = Pp[c] - Pp[a], e2y = Pp[c + 1] - Pp[a + 1], e2z = Pp[c + 2] - Pp[a + 2];
          triAxis[(io + t) / 3] = boxAxis(e1y * e2z - e1z * e2y, e1z * e2x - e1x * e2z, e1x * e2y - e1y * e2x);
        }
      }
      vo += pr.positions.length;
      io += pr.indices.length;
    }
  });
  let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    for (let c = 0; c < 3; c += 1) {
      if (positions[i + c] < min[c]) min[c] = positions[i + c];
      if (positions[i + c] > max[c]) max[c] = positions[i + c];
    }
  }
  return { positions, normals, indices, triMat, triAxis, materials, box: { min, max } };
}

// ---- shadow map -------------------------------------------------------------------

function buildShadowMap(scene, look) {
  const L = look.sunDir;
  if (!(L[1] > 0.01) || !scene.indices.length) return null;
  const lz = L;
  let lx = cross([0, 1, 0], lz);
  if (Math.hypot(...lx) < 1e-6) lx = [1, 0, 0];
  lx = norm(lx);
  const ly = cross(lz, lx);
  const { box } = scene;
  const center = box.min.map((v, i) => (v + box.max[i]) / 2);
  const radius = Math.max(1e-4, Math.hypot(...box.max.map((v, i) => v - box.min[i])) / 2) * 1.02;
  const N = SHADOW_SIZE;
  const cu = dot(center, lx), cv = dot(center, ly);
  const toU = p => ((dot(p, lx) - cu) / radius * 0.5 + 0.5) * N;
  const toV = p => (0.5 - (dot(p, ly) - cv) / radius * 0.5) * N;
  const depth = new Float32Array(N * N).fill(-Infinity); // closeness to the sun
  const P = scene.positions;
  const nv = P.length / 3;
  const su = new Float32Array(nv), sv = new Float32Array(nv), sd = new Float32Array(nv);
  for (let i = 0; i < nv; i += 1) {
    const p = [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]];
    su[i] = toU(p); sv[i] = toV(p); sd[i] = dot(p, lz);
  }
  const I = scene.indices;
  for (let t = 0; t < I.length; t += 3) {
    const a = I[t], b = I[t + 1], c = I[t + 2];
    rasterTri(su[a], sv[a], su[b], sv[b], su[c], sv[c], N, N, (x, y, w0, w1, w2) => {
      const d = w0 * sd[a] + w1 * sd[b] + w2 * sd[c];
      const k = y * N + x;
      if (d > depth[k]) depth[k] = d;
    });
  }
  const texel = (2 * radius) / N;
  return { depth, N, lx, ly, lz, cu, cv, radius, texel };
}

// Poisson disc taps for soft shadows (x, y pairs), and 16 pattern rotations.
const DISC = new Float32Array([
  -0.94, -0.4, 0.95, -0.77, -0.09, -0.93, 0.34, 0.29, -0.92, 0.46, -0.2, 0.31, 0.81, 0.48, 0.47, -0.84,
  -0.53, -0.12, 0.2, -0.36, 0.02, 0.84, -0.62, 0.77, 0.57, -0.12, 0.87, 0.06, -0.33, -0.66, 0.43, 0.83
]);
const DISC_N = DISC.length / 2;
const ROT_COS = new Float32Array(16), ROT_SIN = new Float32Array(16);
for (let i = 0; i < 16; i += 1) { ROT_COS[i] = Math.cos((i / 16) * Math.PI * 2); ROT_SIN[i] = Math.sin((i / 16) * Math.PI * 2); }

/** Fraction of the sun visible from a point (0 = in shadow), soft-edged. */
function shadowAt(sm, px, py, pz, nx, ny, nz, softness, pattern) {
  // Offset along the normal against acne on curved, faceted surfaces.
  const off = sm.texel * 1.6;
  const qx = px + nx * off, qy = py + ny * off, qz = pz + nz * off;
  const { lx, ly, lz, N, depth } = sm;
  const u0 = ((qx * lx[0] + qy * lx[1] + qz * lx[2] - sm.cu) / sm.radius * 0.5 + 0.5) * N;
  const v0 = (0.5 - (qx * ly[0] + qy * ly[1] + qz * ly[2] - sm.cv) / sm.radius * 0.5) * N;
  const d = qx * lz[0] + qy * lz[1] + qz * lz[2] + sm.texel * 1.2;
  // Penumbra: from ~1.5 texels (crisp) to ~3% of the model's size (overcast).
  const spread = 1.5 + softness * softness * N * 0.03;
  const cr = ROT_COS[pattern] * spread, sr = ROT_SIN[pattern] * spread;
  let lit = 0;
  for (let i = 0; i < DISC.length; i += 2) {
    const x = Math.floor(u0 + DISC[i] * cr - DISC[i + 1] * sr);
    const y = Math.floor(v0 + DISC[i] * sr + DISC[i + 1] * cr);
    if (x < 0 || y < 0 || x >= N || y >= N || !(depth[y * N + x] > d)) lit += 1;
  }
  return lit / DISC_N;
}

// ---- rasteriser -------------------------------------------------------------------

/** Calls fn(x, y, w0, w1, w2) for every pixel centre inside the triangle (screen barycentrics). */
function rasterTri(ax, ay, bx, by, cx, cy, W, H, fn) {
  const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  if (!(Math.abs(area) > 1e-12)) return;
  const minX = Math.max(0, Math.floor(Math.min(ax, bx, cx)));
  const maxX = Math.min(W - 1, Math.ceil(Math.max(ax, bx, cx)));
  const minY = Math.max(0, Math.floor(Math.min(ay, by, cy)));
  const maxY = Math.min(H - 1, Math.ceil(Math.max(ay, by, cy)));
  if (minX > maxX || minY > maxY) return;
  const inv = 1 / area;
  for (let y = minY; y <= maxY; y += 1) {
    const py = y + 0.5;
    for (let x = minX; x <= maxX; x += 1) {
      const px = x + 0.5;
      const w0 = ((bx - px) * (cy - py) - (by - py) * (cx - px)) * inv;
      if (w0 < 0) continue;
      const w1 = ((cx - px) * (ay - py) - (cy - py) * (ax - px)) * inv;
      if (w1 < 0) continue;
      const w2 = 1 - w0 - w1;
      if (w2 < 0) continue;
      fn(x, y, w0, w1, w2);
    }
  }
}

// ---- one shot ---------------------------------------------------------------------

/** The background seen along direction (dx, dy, dz), into out[0..2]. */
function skyInto(look, dx, dy, dz, out) {
  const T = look.bgTop, Hc = look.bgHorizon;
  if (dy >= 0) {
    const t = Math.sqrt(dy);
    out[0] = Hc[0] + (T[0] - Hc[0]) * t; out[1] = Hc[1] + (T[1] - Hc[1]) * t; out[2] = Hc[2] + (T[2] - Hc[2]) * t;
  } else {
    const t = 1 - 0.45 * Math.min(1, -dy * 3);
    out[0] = Hc[0] * t; out[1] = Hc[1] * t; out[2] = Hc[2] * t;
  }
  if (look.glow) {
    const L = look.sunDir;
    const s = Math.max(0, dx * L[0] + dy * L[1] + dz * L[2]);
    if (s > 0.5) {
      const S = look.sunColor;
      const g = ((s ** 600) * 6 + (s ** 18) * 0.25) * 3 / Math.max(1, S[0] + S[1] + S[2]);
      out[0] += S[0] * g; out[1] += S[1] * g; out[2] += S[2] * g;
    }
  }
}

/**
 * Render one camera view. Returns { img, width, height } (RGBA, size x size).
 */
function renderCamera(scene, look, shadow, camera, size, { sceneRadius }) {
  const W = size * SS, H = size * SS;
  const P = scene.positions, Nrm = scene.normals, I = scene.indices;
  const nVerts = P.length / 3;
  const persp = camera.kind === 'perspective';
  const [fx, fy, fz] = camera.f, [rx, ry, rz] = camera.right, [ux, uy, uz] = camera.up;
  const [cx0, cy0, cz0] = persp ? camera.position : [0, 0, 0];
  const th = persp ? camera.tanHalf : 0;
  const frame = camera.frame || { cx: 0, cy: 0, half: 1 };
  const FAR = 1e4;
  // View coordinates: x, y in -1..1 of the frame, z = depth (larger = farther).
  const pv = new Float64Array(3);
  const view3 = persp
    ? (x, y, z) => {
      const vx = x - cx0, vy = y - cy0, vz = z - cz0;
      const d = vx * fx + vy * fy + vz * fz;
      pv[0] = (vx * rx + vy * ry + vz * rz) / (d * th);
      pv[1] = (vx * ux + vy * uy + vz * uz) / (d * th);
      pv[2] = d;
    }
    : (x, y, z) => {
      pv[0] = (x * rx + y * ry + z * rz - frame.cx) / frame.half;
      pv[1] = (x * ux + y * uy + z * uz - frame.cy) / frame.half;
      pv[2] = FAR + (x * fx + y * fy + z * fz);
    };
  // q = "closeness", the depth-test value that interpolates linearly on screen.
  const closeness = z => (persp ? 1 / z : -z);

  // Vertex -> screen.
  const sx = new Float32Array(nVerts), sy = new Float32Array(nVerts), sq = new Float32Array(nVerts), sw = new Float32Array(nVerts);
  const near = sceneRadius * 1e-3;
  for (let i = 0; i < nVerts; i += 1) {
    view3(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]);
    sx[i] = (pv[0] * 0.5 + 0.5) * W;
    sy[i] = (0.5 - pv[1] * 0.5) * H;
    sq[i] = persp ? (pv[2] > near ? 1 / pv[2] : -1) : -pv[2];
    sw[i] = persp ? sq[i] : 1;
  }
  const tri = new Int32Array(W * H).fill(-1);
  const b0 = new Float32Array(W * H), b1 = new Float32Array(W * H);
  const qbuf = new Float32Array(W * H).fill(-Infinity);
  for (let t = 0; t < I.length; t += 3) {
    const a = I[t], b = I[t + 1], c = I[t + 2];
    if (persp && (sq[a] < 0 || sq[b] < 0 || sq[c] < 0)) continue; // behind the camera
    const ti = t / 3;
    rasterTri(sx[a], sy[a], sx[b], sy[b], sx[c], sy[c], W, H, (x, y, w0, w1, w2) => {
      const q = w0 * sq[a] + w1 * sq[b] + w2 * sq[c];
      const k = y * W + x;
      if (q <= qbuf[k]) return;
      qbuf[k] = q;
      tri[k] = ti;
      // Perspective-correct barycentrics (1/z interpolates linearly).
      const c0 = w0 * sw[a], c1 = w1 * sw[b], c2 = w2 * sw[c];
      const s = c0 + c1 + c2;
      b0[k] = c0 / s; b1[k] = c1 / s;
    });
  }

  // Per pixel: the ray, and the ground (y = 0) where nothing nearer was drawn.
  // kind 1 = model, 2 = ground, 0 = sky.
  const rdx = new Float32Array(W * H), rdy = new Float32Array(W * H), rdz = new Float32Array(W * H);
  const kind = new Uint8Array(W * H);
  const groundT = new Float32Array(W * H);
  for (let y = 0; y < H; y += 1) {
    const ny = 1 - ((y + 0.5) / H) * 2;
    for (let x = 0; x < W; x += 1) {
      const k = y * W + x;
      const nx = ((x + 0.5) / W) * 2 - 1;
      let ox, oy, oz, dx, dy, dz;
      if (persp) {
        dx = fx + (rx * nx + ux * ny) * th; dy = fy + (ry * nx + uy * ny) * th; dz = fz + (rz * nx + uz * ny) * th;
        const l = Math.hypot(dx, dy, dz);
        dx /= l; dy /= l; dz /= l;
        ox = cx0; oy = cy0; oz = cz0;
      } else {
        dx = fx; dy = fy; dz = fz;
        const a = frame.cx + nx * frame.half, b = frame.cy + ny * frame.half;
        ox = rx * a + ux * b - fx * FAR; oy = ry * a + uy * b - fy * FAR; oz = rz * a + uz * b - fz * FAR;
      }
      rdx[k] = dx; rdy[k] = dy; rdz[k] = dz;
      let gq = -Infinity;
      if (look.ground && dy < -1e-6 && oy > 0) {
        const t = -oy / dy;
        view3(ox + dx * t, 0, oz + dz * t);
        gq = closeness(pv[2]);
        groundT[k] = t;
      }
      if (tri[k] >= 0 && qbuf[k] >= gq - Math.abs(gq) * 1e-6) kind[k] = 1;
      else if (gq > -Infinity) { kind[k] = 2; qbuf[k] = gq; } else kind[k] = 0;
    }
  }

  // World position and normal of a G-buffer pixel, into sp / sn.
  const sp = new Float64Array(3), sn = new Float64Array(3);
  const surface = (k) => {
    if (kind[k] === 1) {
      const t = tri[k] * 3;
      const a = I[t] * 3, b = I[t + 1] * 3, c = I[t + 2] * 3;
      const w0 = b0[k], w1 = b1[k], w2 = 1 - w0 - w1;
      sp[0] = P[a] * w0 + P[b] * w1 + P[c] * w2;
      sp[1] = P[a + 1] * w0 + P[b + 1] * w1 + P[c + 1] * w2;
      sp[2] = P[a + 2] * w0 + P[b + 2] * w1 + P[c + 2] * w2;
      const nx = Nrm[a] * w0 + Nrm[b] * w1 + Nrm[c] * w2;
      const ny = Nrm[a + 1] * w0 + Nrm[b + 1] * w1 + Nrm[c + 1] * w2;
      const nz = Nrm[a + 2] * w0 + Nrm[b + 2] * w1 + Nrm[c + 2] * w2;
      const l = Math.hypot(nx, ny, nz) || 1;
      sn[0] = nx / l; sn[1] = ny / l; sn[2] = nz / l;
    } else {
      const x = k % W, y = (k - x) / W;
      const t = groundT[k];
      if (persp) {
        sp[0] = cx0 + rdx[k] * t; sp[2] = cz0 + rdz[k] * t;
      } else {
        const a = frame.cx + (((x + 0.5) / W) * 2 - 1) * frame.half, b = frame.cy + (1 - ((y + 0.5) / H) * 2) * frame.half;
        sp[0] = rx * a + ux * b - fx * FAR + fx * t; sp[2] = rz * a + uz * b - fz * FAR + fz * t;
      }
      sp[1] = 0;
      sn[0] = 0; sn[1] = 1; sn[2] = 0;
    }
    // Face the camera (two-sided: open surfaces, and solids seen through a gap).
    const vx = persp ? cx0 - sp[0] : -fx, vy = persp ? cy0 - sp[1] : -fy, vz = persp ? cz0 - sp[2] : -fz;
    if (sn[0] * vx + sn[1] * vy + sn[2] * vz < 0) { sn[0] = -sn[0]; sn[1] = -sn[1]; sn[2] = -sn[2]; }
  };

  // ---- ambient occlusion (output resolution) ----
  const aoRadius = sceneRadius * 0.12;
  const ao = new Float32Array(size * size).fill(1);
  const aoQ = new Float32Array(size * size).fill(-Infinity);
  const kernel = new Float64Array(AO_SAMPLES * 3);
  for (let i = 0; i < AO_SAMPLES; i += 1) {
    // Fixed hemisphere kernel (z up), denser near the point.
    const u = (i + 0.5) / AO_SAMPLES;
    const phi = i * 2.399963; // golden angle
    const r = Math.sqrt(1 - u * 0.85);
    const scale = (0.15 + 0.85 * ((i + 1) / AO_SAMPLES) ** 2) * aoRadius;
    kernel[i * 3] = Math.cos(phi) * r * scale;
    kernel[i * 3 + 1] = Math.sin(phi) * r * scale;
    kernel[i * 3 + 2] = (Math.sqrt(Math.max(0, 1 - r * r)) + 0.05) * scale;
  }
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const k = (y * SS + (SS >> 1)) * W + (x * SS + (SS >> 1));
      if (kind[k] === 0) continue;
      aoQ[y * size + x] = qbuf[k];
      surface(k);
      const px = sp[0], py = sp[1], pz = sp[2], nx = sn[0], ny = sn[1], nz = sn[2];
      // Tangent frame turned by a 4x4 pattern (the blur below averages it out).
      const pat = (x & 3) * 4 + (y & 3);
      let hx = 0, hy = 1, hz = 0;
      if (Math.abs(ny) >= 0.9) { hx = 1; hy = 0; }
      let t0x = hy * nz - hz * ny, t0y = hz * nx - hx * nz, t0z = hx * ny - hy * nx;
      const tl = Math.hypot(t0x, t0y, t0z) || 1;
      t0x /= tl; t0y /= tl; t0z /= tl;
      const t1x = ny * t0z - nz * t0y, t1y = nz * t0x - nx * t0z, t1z = nx * t0y - ny * t0x;
      const cr = ROT_COS[pat], sr = ROT_SIN[pat];
      const ax = t0x * cr + t1x * sr, ay = t0y * cr + t1y * sr, az = t0z * cr + t1z * sr;
      const bx = ny * az - nz * ay, by = nz * ax - nx * az, bz = nx * ay - ny * ax;
      view3(px, py, pz);
      const z0 = pv[2];
      let occluded = 0;
      for (let i = 0; i < kernel.length; i += 3) {
        const kx = kernel[i], ky = kernel[i + 1], kz = kernel[i + 2];
        view3(px + ax * kx + bx * ky + nx * kz, py + ay * kx + by * ky + ny * kz, pz + az * kx + bz * ky + nz * kz);
        const ix = Math.floor((pv[0] * 0.5 + 0.5) * W), iy = Math.floor((0.5 - pv[1] * 0.5) * H);
        if (ix < 0 || iy < 0 || ix >= W || iy >= H) continue;
        const stored = qbuf[iy * W + ix];
        if (!(stored > closeness(pv[2]))) continue;
        // Range check: a surface far in front (another object) does not occlude.
        const range = aoRadius / Math.max(1e-9, Math.abs(z0 - (persp ? 1 / stored : -stored)));
        occluded += range >= 1 ? 1 : range * range * (3 - 2 * range);
      }
      ao[y * size + x] = Math.max(0, 1 - (occluded / AO_SAMPLES) * 1.25);
    }
  }
  // 4x4 blur over the rotation pattern, only across similar depths.
  const aoBlur = new Float32Array(size * size);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const qc = aoQ[y * size + x];
      let sum = 0, wsum = 0;
      for (let dy = -2; dy <= 1; dy += 1) {
        const yy = y + dy;
        if (yy < 0 || yy >= size) continue;
        for (let dx = -2; dx <= 1; dx += 1) {
          const xx = x + dx;
          if (xx < 0 || xx >= size) continue;
          const qn = aoQ[yy * size + xx];
          const w = Math.abs(qn - qc) <= Math.abs(qc) * 0.03 + 1e-9 ? 1 : 0.02;
          sum += ao[yy * size + xx] * w;
          wsum += w;
        }
      }
      aoBlur[y * size + x] = wsum ? sum / wsum : 1;
    }
  }

  // ---- shading ----
  const [Lx, Ly, Lz] = look.sunDir;
  const sunUp = Ly > 0.01;
  const [SR, SG, SB] = look.sunColor;
  const exposure = 2 ** look.exposure;
  const fogC = look.fogColor || look.bgHorizon;
  const eT = look.envTop, eH = look.envHorizon, ks = look.skyStrength, kr = look.reflectStrength;
  const envAvg = [0, 1, 2].map(c => (eH[c] + (eT[c] - eH[c]) * 0.45));
  const envLevel = (eH[0] + eH[1] + eH[2]) / 3;
  // Light reaching a surface from the sky above and the ground below.
  const irrTop = [0, 1, 2].map(c => (eH[c] + (eT[c] - eH[c]) * 0.6) * ks);
  const irrBot = [0, 1, 2].map(c => (look.ground ? look.groundAlbedo[c] * (0.35 * envLevel + 0.08 * (sunUp ? Ly : 0)) : eH[c] * 0.5) * ks);
  const groundRefl = [0, 1, 2].map(c => look.groundAlbedo[c] * (0.6 * envLevel + 0.2));
  const GA = look.groundAlbedo;
  const out = new Float32Array(W * H * 3);
  const texel = new Float64Array(9);
  // World size of one (supersampled) pixel at distance 1 (perspective) or anywhere (orthographic).
  const pixelSize = persp ? (2 * th) / W : (2 * frame.half) / W;
  const bg = new Float64Array(3);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const k = y * W + x;
      const dx = rdx[k], dy = rdy[k], dz = rdz[k];
      let r, g, b;
      if (kind[k] === 0) {
        skyInto(look, dx, dy, dz, bg);
        r = bg[0]; g = bg[1]; b = bg[2];
      } else {
        surface(k);
        let nx = sn[0], ny = sn[1], nz = sn[2];
        const px = sp[0], py = sp[1], pz = sp[2];
        const dist = persp ? Math.hypot(px - cx0, py - cy0, pz - cz0) : 0;
        let ar, ag, ab, rough, metal, texOcc = 1, emit = null;
        if (kind[k] === 1) {
          const ti = tri[k];
          const m = scene.materials[scene.triMat[ti]];
          ar = m.albedo[0]; ag = m.albedo[1]; ab = m.albedo[2];
          rough = m.roughness; metal = m.metallic;
          emit = m.emit || null;
          if (m.sampler) {
            const [T, B] = BOX_FRAMES[scene.triAxis[ti]];
            const u = (px * T[0] + py * T[1] + pz * T[2]) / m.scale, v = -(px * B[0] + py * B[1] + pz * B[2]) / m.scale;
            // Mip level: texels under one pixel, more at grazing angles.
            const cosV = Math.max(0.25, Math.abs(nx * dx + ny * dy + nz * dz));
            const texels = ((persp ? dist : 1) * pixelSize / m.scale) * m.sampler.size / cosV;
            m.sampler.sample(u, v, texels > 1 ? Math.log2(texels) : 0, texel);
            ar = texel[0]; ag = texel[1]; ab = texel[2];
            texOcc = texel[3]; rough = texel[4]; metal = texel[5];
            if (!m.sampler.flat) {
              // Tangent frame: the side's axes made perpendicular to the normal.
              let tx = T[0], ty = T[1], tz = T[2];
              const tn = tx * nx + ty * ny + tz * nz;
              tx -= nx * tn; ty -= ny * tn; tz -= nz * tn;
              const tl = Math.hypot(tx, ty, tz);
              if (tl > 1e-6) {
                tx /= tl; ty /= tl; tz /= tl;
                const bx = ny * tz - nz * ty, by = nz * tx - nx * tz, bz = nx * ty - ny * tx;
                const mx = texel[6] * tx + texel[7] * bx + texel[8] * nx;
                const my = texel[6] * ty + texel[7] * by + texel[8] * ny;
                const mz = texel[6] * tz + texel[7] * bz + texel[8] * nz;
                const ml = Math.hypot(mx, my, mz) || 1;
                nx = mx / ml; ny = my / ml; nz = mz / ml;
              }
            }
          }
          rough = Math.max(0.04, Math.min(1, rough)); metal = Math.max(0, Math.min(1, metal));
        } else {
          ar = GA[0]; ag = GA[1]; ab = GA[2]; rough = 0.92; metal = 0;
        }
        const vx = -dx, vy = -dy, vz = -dz;
        const ndv = Math.max(1e-4, nx * vx + ny * vy + nz * vz);
        const f0r = 0.04 + (ar - 0.04) * metal, f0g = 0.04 + (ag - 0.04) * metal, f0b = 0.04 + (ab - 0.04) * metal;
        const occ = aoBlur[Math.min(size - 1, (y / SS) | 0) * size + Math.min(size - 1, (x / SS) | 0)] * texOcc;
        r = 0; g = 0; b = 0;
        // Sun: GGX specular + Lambert diffuse.
        const nl = nx * Lx + ny * Ly + nz * Lz;
        if (sunUp && nl > 0) {
          const sh = shadow ? shadowAt(shadow, px, py, pz, nx, ny, nz, look.softness, (x * 7 + y * 13) & 15) : 1;
          if (sh > 0) {
            let hx = Lx + vx, hy = Ly + vy, hz = Lz + vz;
            const hl = Math.hypot(hx, hy, hz) || 1;
            hx /= hl; hy /= hl; hz /= hl;
            const nh = Math.max(0, nx * hx + ny * hy + nz * hz), vh = Math.max(0, vx * hx + vy * hy + vz * hz);
            const a2 = (rough * rough) ** 2;
            const dd = nh * nh * (a2 - 1) + 1;
            const D = a2 / (Math.PI * dd * dd);
            const kk = ((rough + 1) ** 2) / 8;
            const G = (ndv / (ndv * (1 - kk) + kk)) * (nl / (nl * (1 - kk) + kk));
            const fw = (1 - vh) ** 5;
            const spec = (D * G) / Math.max(1e-4, 4 * ndv * nl);
            const Fr = f0r + (1 - f0r) * fw, Fg = f0g + (1 - f0g) * fw, Fb = f0b + (1 - f0b) * fw;
            const e = nl * sh, kd = (1 - metal) / Math.PI;
            r += ((1 - Fr) * kd * ar + spec * Fr) * SR * e;
            g += ((1 - Fg) * kd * ag + spec * Fg) * SG * e;
            b += ((1 - Fb) * kd * ab + spec * Fb) * SB * e;
          }
        }
        // Sky light from above, the ground from below.
        const up = 0.5 + 0.5 * ny, kdA = (1 - metal) * occ;
        r += ar * (irrBot[0] + (irrTop[0] - irrBot[0]) * up) * kdA;
        g += ag * (irrBot[1] + (irrTop[1] - irrBot[1]) * up) * kdA;
        b += ab * (irrBot[2] + (irrTop[2] - irrBot[2]) * up) * kdA;
        // Sky reflection, blurred by roughness (split-sum approximation).
        const ry2 = 2 * ndv * ny - vy;
        let er, eg, eb;
        if (ry2 >= 0) {
          const t = Math.sqrt(ry2);
          er = eH[0] + (eT[0] - eH[0]) * t; eg = eH[1] + (eT[1] - eH[1]) * t; eb = eH[2] + (eT[2] - eH[2]) * t;
        } else { er = groundRefl[0]; eg = groundRefl[1]; eb = groundRefl[2]; }
        const blur = Math.min(1, rough * 1.2);
        er = (er + (envAvg[0] - er) * blur) * kr; eg = (eg + (envAvg[1] - eg) * blur) * kr; eb = (eb + (envAvg[2] - eb) * blur) * kr;
        const c0 = rough * -1 + 1, c1 = rough * -0.0275 + 0.0425, c2 = rough * -0.572 + 1.04, c3 = rough * 0.022 - 0.04;
        const a004 = Math.min(c0 * c0, 2 ** (-9.28 * ndv)) * c0 + c1;
        const A = a004 * -1.04 + c2, B = a004 * 1.04 + c3;
        const specOcc = Math.max(0, Math.min(1, (ndv + occ) ** (2 ** (-16 * rough - 1)) - 1 + occ));
        r += er * (f0r * A + B) * specOcc; g += eg * (f0g * A + B) * specOcc; b += eb * (f0b * A + B) * specOcc;
        if (emit) { r += emit[0]; g += emit[1]; b += emit[2]; }
        // Distance: fog, and the ground fades into the horizon far away.
        let fade = 0;
        // Haze grows with distance in model sizes: a product shot stays clear,
        // the far side of a big scene fades.
        if (persp && look.fog > 0) fade = 1 - Math.exp(-look.fog * 3 * (dist / (sceneRadius * 12)) ** 1.5);
        if (kind[k] === 2) {
          const far = persp ? dist / (sceneRadius * 14) : Math.hypot(px, pz) / (sceneRadius * 4);
          fade = Math.max(fade, 1 - Math.exp(-(far * far)));
        }
        if (fade > 0) {
          let tr = fogC[0], tg = fogC[1], tb = fogC[2];
          if (kind[k] === 2) { skyInto(look, dx, dy, dz, bg); tr = bg[0]; tg = bg[1]; tb = bg[2]; }
          fade = Math.min(1, fade);
          r += (tr - r) * fade; g += (tg - g) * fade; b += (tb - b) * fade;
        }
      }
      out[k * 3] = aces(r * exposure);
      out[k * 3 + 1] = aces(g * exposure);
      out[k * 3 + 2] = aces(b * exposure);
    }
  }

  // Resolve: average the SS x SS samples (after tone mapping), then sRGB.
  const img = new Uint8ClampedArray(size * size * 4);
  const inv = 1 / (SS * SS);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0, g = 0, b = 0;
      for (let dy = 0; dy < SS; dy += 1) {
        for (let dx = 0; dx < SS; dx += 1) {
          const k = ((y * SS + dy) * W + (x * SS + dx)) * 3;
          r += out[k]; g += out[k + 1]; b += out[k + 2];
        }
      }
      const o = (y * size + x) * 4;
      img[o] = Math.round(linearToSrgb(r * inv) * 255);
      img[o + 1] = Math.round(linearToSrgb(g * inv) * 255);
      img[o + 2] = Math.round(linearToSrgb(b * inv) * 255);
      img[o + 3] = 255;
    }
  }
  return { img, width: size, height: size };
}

export function labelTile(tile, text) {
  if (!text) return;
  const w = text.length * 8 - 2;
  for (let y = 3; y < 19; y += 1) {
    for (let x = 3; x < 9 + w && x < tile.width; x += 1) {
      const o = (y * tile.width + x) * 4;
      tile.img[o] = tile.img[o] * 0.25 + 3; tile.img[o + 1] = tile.img[o + 1] * 0.25 + 3; tile.img[o + 2] = tile.img[o + 2] * 0.25 + 4;
    }
  }
  drawText(tile.img, tile.width, tile.height, text, 6, 6, 2);
}

// ---- public -----------------------------------------------------------------------

const round = (v, d = 3) => Math.round(v * 10 ** d) / 10 ** d;

/**
 * Lit shots of a compiled model.
 *   cameras  named shots (CAMERA_NAMES) or { position, target, fov }; 1-4
 *   look     look-op settings to use (default: the model's own look)
 *   focus    a world box to frame instead of the whole model
 *   mode     'color' (the parts' materials) or 'clay' (one matte grey: forms only)
 * Returns { png, width, height, shots: [{ camera, position, target, fov }], look, ms } or null.
 */
export function renderShots(compiled, { cameras = ['three_quarter'], look = undefined, size = 512, focus = null, mode = 'color', labels = true } = {}) {
  const started = Date.now();
  const scene = buildScene(compiled, { mode });
  if (!scene.indices.length) return null;
  const resolved = resolveLook(look === undefined ? compiled.look : look);
  const shadow = buildShadowMap(scene, resolved);
  const modelBox = scene.box;
  const frameBox = focus || modelBox;
  const sceneRadius = Math.max(1e-4, Math.hypot(...modelBox.max.map((v, i) => v - modelBox.min[i])) / 2);
  const tiles = [];
  const shots = [];
  for (const shot of cameras) {
    const { camera, name } = shotCamera(shot, frameBox, modelBox);
    const tile = renderCamera(scene, resolved, shadow, camera, size, { sceneRadius });
    if (labels) labelTile(tile, name.replace(/_/g, ' '));
    tiles.push(tile);
    shots.push({ camera: name, position: camera.position.map(v => round(v)), target: camera.target.map(v => round(v)), fov: camera.fov });
  }
  const sheet = composeGrid(tiles, tiles.length <= 2 ? tiles.length : 2);
  return { png: sheet.png, width: sheet.width, height: sheet.height, shots, look: resolved.sky, ms: Date.now() - started };
}

/**
 * The cameras and light of a beauty render (Blender Cycles, python-server
 * app/tools/beauty_worker.py), resolved exactly as renderShots resolves them so
 * the slow shot frames and lights the model like the fast one. Plain JSON:
 * positions in model space (Y up, metres), colours linear.
 */
export function beautySetup(compiled, { cameras = ['three_quarter'], look = undefined, focus = null } = {}) {
  const modelBox = compiled.bounds;
  if (!modelBox) return null;
  const shots = cameras.map((shot) => {
    const { camera, name } = shotCamera(shot, focus || modelBox, modelBox);
    return { camera: name, position: camera.position.map(v => round(v)), target: camera.target.map(v => round(v)), fov: camera.fov };
  });
  return { shots, look: lookJson(compiled, look) };
}

/**
 * A model's look, resolved, as plain JSON (linear colours, model space):
 * what the Blender beauty render and the app's 3-D viewer light the model
 * with. writeModelGlb stores it in the file (extras.genstudio.look), so a
 * viewer shows a saved model in its own light too. null for an empty model.
 */
export function lookJson(compiled, look = undefined) {
  const modelBox = compiled.bounds;
  if (!modelBox) return null;
  const resolved = resolveLook(look === undefined ? compiled.look : look);
  const r3 = v => v.map(x => Math.round(x * 1e5) / 1e5);
  return {
    sky: resolved.sky,
    sunDir: r3(resolved.sunDir),
    sunColor: r3(resolved.sunColor),
    softness: resolved.softness,
    skyStrength: resolved.skyStrength,
    reflectStrength: resolved.reflectStrength,
    envTop: r3(resolved.envTop),
    envHorizon: r3(resolved.envHorizon),
    bgTop: r3(resolved.bgTop),
    bgHorizon: r3(resolved.bgHorizon),
    groundAlbedo: r3(resolved.groundAlbedo),
    ground: resolved.ground,
    exposure: resolved.exposure,
    sceneRadius: Math.round(Math.max(1e-4, Math.hypot(...modelBox.max.map((v, i) => v - modelBox.min[i])) / 2) * 1e5) / 1e5,
    center: r3(modelBox.min.map((v, i) => (v + modelBox.max[i]) / 2))
  };
}

/**
 * Lit orthographic tiles in the standard views (front, left, top...), the lit
 * twins of view.js renderView so grids and labels line up with the flat
 * tiles: prepareLit once (scene + shadow map), then renderLitView per view
 * with its frame ({ cx, cy, half } along the view's right / up).
 * colours(part, index) may return an sRGB colour to show a part in (parts
 * mode, highlighting); null keeps the part's own material.
 */
export function prepareLit(compiled, { look = undefined, mode = 'color', colours = null } = {}) {
  const scene = buildScene(compiled, { mode, colours });
  if (!scene.indices.length) return null;
  const resolved = resolveLook(look === undefined ? compiled.look : look);
  const box = scene.box;
  return { scene, look: resolved, shadow: buildShadowMap(scene, resolved), sceneRadius: Math.max(1e-4, Math.hypot(...box.max.map((v, i) => v - box.min[i])) / 2) };
}

export function renderLitView(prepared, view, frame, size) {
  const basis = VIEW_BASES[view];
  if (!basis || !prepared) return null;
  return renderCamera(prepared.scene, prepared.look, prepared.shadow, orthoCamera(basis, frame), size, { sceneRadius: prepared.sceneRadius });
}
