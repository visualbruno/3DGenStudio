// Materials for "Model with AI": presets, and how a part's material is resolved.
//
// Every part has a material. A shape op names one with `material`: a PRESET
// ("oak", "brick", "brushed_steel"...) or the id of a `material` op, which
// starts from a preset and changes its colour, scale, wear... A part with no
// material is "plain": its own colour, roughness and metalness.
//
// Every material becomes TEXTURES in the GLB, plain ones too (the user's
// decision: other tools - painting, baking, the texture workflows - expect a
// textured mesh). textures.js generates them, uv.js projects them on the parts
// at a real-world scale, and render.js samples the same images, so the lit
// preview shows what the file holds.

// pattern = the generator in textures.js. scale = metres one texture repeat
// covers. depth = metres between the lowest and highest point of the relief
// (drives the normal map). accentFollows = the accent is a darker shade of
// the colour (grain, cracks, gaps): it follows a colour override.
export const MATERIALS = {
  plain: { pattern: 'plain', color: '#c7ccd6', roughness: 0.6, metallic: 0, scale: 1, depth: 0, desc: 'one flat colour (the default)' },
  painted_metal: { pattern: 'painted', color: '#3b5f8a', accent: '#8d9094', roughness: 0.45, metallic: 0, scale: 0.6, depth: 0.0004, wear: 0.15, desc: 'painted steel; wear chips the paint to bare metal' },
  brushed_steel: { pattern: 'brushed', color: '#b8bbbf', roughness: 0.32, metallic: 1, scale: 0.3, depth: 0.00003, desc: 'satin steel with fine streaks (also aluminium, tin: change the colour)' },
  gold: { pattern: 'polished', color: '#e2b04a', roughness: 0.2, metallic: 1, scale: 0.4, depth: 0, desc: 'polished metal (also silver #d6d8db, copper #c8794f, bronze #a8783e)' },
  rusty_iron: { pattern: 'rust', color: '#6f7073', accent: '#8a4524', roughness: 0.45, metallic: 1, scale: 0.6, depth: 0.0015, wear: 0.5, desc: 'iron with rust patches; wear = how much rust' },
  oak: { pattern: 'wood', color: '#9a6b3f', accent: '#5c3a1e', accentFollows: true, roughness: 0.55, metallic: 0, scale: 0.6, depth: 0.0006, desc: 'solid wood grain, running across (rotate 90 = running up)' },
  planks: { pattern: 'planks', color: '#a5764a', accent: '#3f2814', accentFollows: true, roughness: 0.62, metallic: 0, scale: 1.2, depth: 0.004, desc: 'boards 20 cm wide with gaps (floors, walls, crates)' },
  bark: { pattern: 'bark', color: '#6e5440', accent: '#2c211a', accentFollows: true, roughness: 0.92, metallic: 0, scale: 0.5, depth: 0.025, desc: 'tree bark, deep ridges running up' },
  stone: { pattern: 'stone', color: '#8c8982', accent: '#5a5650', accentFollows: true, roughness: 0.85, metallic: 0, scale: 1, depth: 0.02, desc: 'rough natural rock' },
  cobblestone: { pattern: 'cobble', color: '#857d72', accent: '#4d473f', accentFollows: true, roughness: 0.8, metallic: 0, scale: 1, depth: 0.035, desc: 'rounded stones ~20 cm with dark gaps (paths, old walls)' },
  brick: { pattern: 'brick', color: '#9a4a33', accent: '#b8b0a3', roughness: 0.85, metallic: 0, scale: 0.9, depth: 0.012, desc: 'running-bond bricks 22 x 7.5 cm; accent = mortar' },
  plaster: { pattern: 'plaster', color: '#d8d0c0', accent: '#a99f8c', accentFollows: true, roughness: 0.9, metallic: 0, scale: 1, depth: 0.002, desc: 'smooth hand-made wall; wear = stains' },
  concrete: { pattern: 'concrete', color: '#9c9a94', accent: '#6f6d68', accentFollows: true, roughness: 0.88, metallic: 0, scale: 1.5, depth: 0.002, desc: 'cast concrete with pores; wear = stains' },
  leather: { pattern: 'leather', color: '#6b4226', roughness: 0.55, metallic: 0, scale: 0.25, depth: 0.0008, desc: 'grained leather (belts, boots, saddles)' },
  fabric: { pattern: 'fabric', color: '#56698a', roughness: 0.92, metallic: 0, scale: 0.08, depth: 0.0006, desc: 'woven cloth' },
  skin: { pattern: 'skin', color: '#d8a084', roughness: 0.55, metallic: 0, scale: 0.15, depth: 0.0003, desc: 'skin with pores and slight colour variation' },
  ceramic: { pattern: 'ceramic', color: '#e8e4dc', roughness: 0.15, metallic: 0, scale: 0.5, depth: 0, desc: 'glazed ceramic, porcelain, enamel' },
  plastic: { pattern: 'plastic', color: '#c23b2e', roughness: 0.35, metallic: 0, scale: 0.5, depth: 0.00005, desc: 'moulded plastic' },
  rubber: { pattern: 'rubber', color: '#2b2b2d', roughness: 0.85, metallic: 0, scale: 0.2, depth: 0.0002, desc: 'matte rubber (tyres, grips, soles)' },
  glass: { pattern: 'plain', color: '#e4eef2', roughness: 0.05, metallic: 0, scale: 1, depth: 0, glass: true, desc: 'clear glass (see-through in the GLB; dark and reflective in the preview)' },
  glowing: { pattern: 'plain', color: '#ffd27a', roughness: 0.5, metallic: 0, scale: 1, depth: 0, emissive: true, desc: 'gives off light in its colour (lamps, crystals, screens, magic)' },
  dirt: { pattern: 'dirt', color: '#6b5440', accent: '#3d2f23', accentFollows: true, roughness: 0.95, metallic: 0, scale: 1, depth: 0.012, desc: 'earth with pebbles (ground, paths)' },
  grass: { pattern: 'grass', color: '#4f7a2e', accent: '#7f9440', roughness: 0.9, metallic: 0, scale: 0.8, depth: 0.004, desc: 'short grass, mottled' }
};
export const MATERIAL_NAMES = Object.keys(MATERIALS);
export const TEXTURE_SIZES = [512, 1024, 2048];
export const DEFAULT_TEXTURE_SIZE = 1024;

const clamp01 = v => Math.max(0, Math.min(1, v));

export function hexColor(value) {
  if (Array.isArray(value)) return value.map(v => clamp01(Number(v) || 0));
  let hex = String(value).trim().replace('#', '');
  if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
  return [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
}
const luminance = c => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

/** The texture size a request asks for, snapped to 512 / 1024 / 2048. */
export function snapTextureSize(value) {
  const n = Number(value) || DEFAULT_TEXTURE_SIZE;
  return TEXTURE_SIZES.reduce((best, s) => (Math.abs(s - n) < Math.abs(best - n) ? s : best), DEFAULT_TEXTURE_SIZE);
}

/** A stable small integer from a string (default seeds per material). */
export function hashString(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0) % 100000;
}

/**
 * A material op's settings (fields as the op resolved them, colours already
 * 0..1 sRGB) -> a full material. `id` names it (default seed, GLB name).
 */
export function materialFromSettings(id, a = {}) {
  const name = MATERIALS[a.preset] ? a.preset : 'plain';
  const p = MATERIALS[name];
  const base = hexColor(p.color);
  const color = a.color ? a.color.slice() : base;
  let accent;
  if (a.accent) accent = a.accent.slice();
  else if (p.accent && p.accentFollows && a.color) {
    // A darker shade of the new colour, as dark relative to it as the preset's.
    const ratio = luminance(hexColor(p.accent)) / Math.max(1e-3, luminance(base));
    accent = color.map(c => clamp01(c * ratio));
  } else accent = p.accent ? hexColor(p.accent) : color.slice();
  return {
    id,
    preset: name,
    pattern: p.pattern,
    color,
    accent,
    roughness: clamp01(a.roughness ?? p.roughness),
    metallic: clamp01(a.metallic ?? p.metallic),
    scale: Math.max(0.005, Number(a.scale) || p.scale),
    depth: p.depth * Math.max(0, a.bump ?? 1),
    wear: clamp01(a.wear ?? p.wear ?? 0),
    rotate: Math.round(((Number(a.rotate) || 0) % 360 + 360) % 360 / 90) % 2 === 1 ? 90 : 0,
    seed: Number.isFinite(a.seed) && a.seed ? Math.round(a.seed) : hashString(id),
    size: a.resolution ? snapTextureSize(a.resolution) : DEFAULT_TEXTURE_SIZE,
    accentSet: Boolean(a.accent),
    emissiveSet: Boolean(a.emissive),
    glass: Boolean(p.glass),
    emissive: p.emissive || a.emissive ? (a.emissive ? a.emissive.slice() : color.slice()) : null,
    emissiveStrength: p.emissive || a.emissive ? Math.max(0, a.emissive_strength ?? 1) : 0
  };
}

/**
 * The material a part ends up with: its op's material (a preset name or a
 * material op's result), with the part's own colour / roughness / metallic
 * on top. A part with no material is plain in its own colour.
 */
export function partMaterial(material, { color = null, roughness = null, metallic = null, id = 'part' } = {}) {
  const m = material ? { ...material } : materialFromSettings(`plain:${id}`, { preset: 'plain' });
  if (!material) m.seed = 1; // plain parts share their textures by colour alone
  if (color) {
    if (material && MATERIALS[material.preset]?.accentFollows && !material.accentSet) {
      const ratio = luminance(material.accent) / Math.max(1e-3, luminance(material.color));
      m.accent = color.map(c => clamp01(c * ratio));
    }
    if (m.emissive && material && !material.emissiveSet) m.emissive = color.slice();
    m.color = color.slice();
  }
  if (roughness !== null && roughness !== undefined) m.roughness = clamp01(roughness);
  if (metallic !== null && metallic !== undefined) m.metallic = clamp01(metallic);
  m.key = materialKey(m);
  return m;
}

/** What makes two materials' textures identical (the cache and GLB sharing key). */
export function materialKey(m) {
  const r3 = v => Math.round(v * 1000) / 1000;
  return JSON.stringify([m.pattern, m.color.map(r3), m.accent.map(r3), r3(m.roughness), r3(m.metallic), r3(m.depth * 1e4), r3(m.scale), r3(m.wear), m.rotate, m.pattern === 'plain' ? 0 : m.seed]);
}
