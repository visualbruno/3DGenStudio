// The modeling vocabulary: every op ("word") an AI can put in a model
// document, with its fields and how it builds geometry.
//
// One table is the single source of truth: validation (doc.js), the compiler
// (compile.js) and the reference the AI reads (guide.js) are all generated
// from it, so the documentation cannot drift from the behaviour.
//
// Value kinds an op makes:
//   profile  a 2-D region (u, v) - outlines, holes - extruded, revolved, swept
//   path     a 3-D polyline - tubes and sweeps follow it
//   shape    3-D geometry: closed solids (booleans work) and open surfaces
// Shape ops also take the PLACEMENT fields (at / rotate / scale: scale, then
// rotate, then move; `at` may list several points = one copy at each) and the
// APPEARANCE fields (name / material / color / roughness / metallic / output). A shape no
// other op uses is an output PART of the model; `output` overrides that.
import {
  AXES, PROFILE_VIEWS, VIEW_BASES, add, alignZ, applyPoint, axisFromZ, basisMatrix, cross, dedupePoints,
  determinant3, dot, isIdentity, length, multiply, normalize, pathFrames, placement,
  rotation, signedVolume, smoothCurve, sub, translation
} from './geom.js';
import {
  blendField, closestSurfacePoint, extractSurface, fieldNormal, lazyField, meshDistanceField, sculptField,
  sdfCappedCone, sdfForest, sdfRoundBox, sdfRoundCone, sdfSphere, sdfStroke, sdfTorusZ, sdfTransform, sdfTube, sdfUnion,
  traceRay
} from './sdf.js';
import { HAND_POSES, handFields, hairFields } from './character.js';
import { SKIES, SKY_NAMES } from './render.js';
import { MATERIALS, MATERIAL_NAMES } from './materials.js';
import { bevelCorners, bevelExtrusion } from './bevel.js';
import { cells3, fbm3, ridged3 } from './noise.js';
import { Worker } from 'node:worker_threads';
import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';

// ---- field types ------------------------------------------------------------

const isNumLike = v => (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.trim() !== '');
const isVec = (v, n) => Array.isArray(v) && v.length === n && v.every(isNumLike);
export const SECTION_KEYS = ['at', 'size', 'radius', 'square', 'rotate'];
export const BRUSHES = ['add', 'carve', 'inflate', 'flatten', 'smooth'];
export const STROKE_KEYS = ['brush', 'points', 'radius', 'amount', 'strength', 'smooth', 'taper'];
const isPoints = (v, n, min) => Array.isArray(v) && v.length >= min && v.every(p => isVec(p, n));

export const TYPES = {
  number: { doc: 'number', check: isNumLike },
  int: { doc: 'integer', check: isNumLike },
  bool: { doc: 'true|false', check: v => typeof v === 'boolean' },
  string: { doc: 'text', check: v => typeof v === 'string' },
  vec2: { doc: '[u, v]', check: v => isVec(v, 2) },
  vec3: { doc: '[x, y, z]', check: v => isVec(v, 3) },
  at: { doc: '[x, y, z] or a list of points', check: v => isVec(v, 3) || isPoints(v, 3, 1) },
  scale: { doc: 'number or [x, y, z]', check: v => isNumLike(v) || isVec(v, 3) },
  scale2: { doc: 'number or [u, v]', check: v => isNumLike(v) || isVec(v, 2) },
  points2: { doc: '[[u, v], ...]', check: v => isPoints(v, 2, 2) },
  points3: { doc: '[[x, y, z], ...]', check: v => isPoints(v, 3, 2) },
  numbers: { doc: 'number or [number per point]', check: v => isNumLike(v) || (Array.isArray(v) && v.length > 0 && v.every(isNumLike)) },
  faces: { doc: '[[i, j, k(, l...)], ...]', check: v => Array.isArray(v) && v.length > 0 && v.every(f => Array.isArray(f) && f.length >= 3 && f.every(i => Number.isInteger(i) && i >= 0)) },
  color: { doc: '"#rrggbb" or [r, g, b] 0..1', check: v => (typeof v === 'string' && /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.test(v.trim())) || (Array.isArray(v) && v.length === 3 && v.every(x => typeof x === 'number')) },
  ref: { doc: 'op id', check: v => typeof v === 'string' && v.trim() !== '' },
  refs: { doc: '[op id, ...]', check: v => Array.isArray(v) && v.length > 0 && v.every(x => typeof x === 'string' && x.trim() !== '') },
  sections: {
    doc: '[{"at": [x, y, z], "size": [w, d]} or {"at": [x, y, z], "radius": r}, ...] - 2 or more; each may add "square" 0..1 and "rotate" degrees',
    check: v => Array.isArray(v) && v.length >= 2 && v.every(sec => sec && typeof sec === 'object' && !Array.isArray(sec)
      && isVec(sec.at, 3) && (isVec(sec.size, 2) || isNumLike(sec.radius))
      && Object.keys(sec).every(key => SECTION_KEYS.includes(key))
      && (sec.square === undefined || isNumLike(sec.square)) && (sec.rotate === undefined || isNumLike(sec.rotate)))
  },
  strokes: {
    doc: '[{"brush": "carve", "points": [[x, y], ...], "radius": r}, ...] - brush add|carve|inflate|flatten|smooth; points in the view\'s two world coordinates (or [x, y, z]); may add "amount" (metres: ridge height, groove depth, swell), "strength" 0..1 (flatten, smooth), "smooth" (default true) and "taper" (thin ends)',
    check: v => Array.isArray(v) && v.length > 0 && v.length <= 200 && v.every(st => st && typeof st === 'object' && !Array.isArray(st)
      && BRUSHES.includes(st.brush) && isNumLike(st.radius)
      && Array.isArray(st.points) && st.points.length >= 1 && st.points.length <= 400
      && (st.points.every(p => isVec(p, 2)) || st.points.every(p => isVec(p, 3)))
      && Object.keys(st).every(key => STROKE_KEYS.includes(key))
      && (st.amount === undefined || isNumLike(st.amount)) && (st.strength === undefined || isNumLike(st.strength))
      && (st.smooth === undefined || typeof st.smooth === 'boolean') && (st.taper === undefined || typeof st.taper === 'boolean'))
  },
  enum: { doc: '', check: () => true }
};

const req = (type, desc, extra = {}) => ({ type, required: true, desc, ...extra });
const opt = (type, def, desc, extra = {}) => ({ type, default: def, desc, ...extra });
const oneOf = (values, def, desc, required = false) => ({ type: 'enum', values, default: def, required, desc });

const SEGMENTS = opt('int', 32, 'segments in a full circle (smoothness of round parts)');
const AXIS = oneOf(['x', 'y', 'z'], 'y', 'axis');
const DIRECTIONS = ['x', 'y', 'z', '-x', '-y', '-z'];

// Placement and appearance, shared by every shape op.
export const PLACE_FIELDS = {
  at: opt('at', null, 'move to this point; a list of points = one copy at each'),
  rotate: opt('vec3', null, 'Euler degrees [x, y, z], X first'),
  scale: opt('scale', null, 'scale factor (before rotate and at)')
};
export const LOOK_FIELDS = {
  name: opt('string', null, 'part name in the saved model (default: the op id)'),
  material: opt('string', null, 'a material preset name or the id of a material op (default: plain, in "color")'),
  color: opt('color', null, 'base colour of this part (tints its material)'),
  roughness: opt('number', null, 'roughness 0..1 (default: the material\'s, plain 0.6)'),
  metallic: opt('number', null, 'metalness 0..1 (default: the material\'s, plain 0)'),
  output: opt('bool', null, 'force this shape to be a part (true) or hide it (false); default: a shape no other op uses is a part')
};
// Profiles have their own 2-D placement.
const PROFILE_PLACE = {
  at: opt('vec2', null, 'move the profile by [u, v]'),
  rotate: opt('number', null, 'turn the profile, degrees counter-clockwise'),
  scale: opt('scale2', null, 'scale the profile')
};
const PATH_PLACE = {
  at: opt('vec3', null, 'move the path'),
  rotate: opt('vec3', null, 'Euler degrees [x, y, z]'),
  scale: opt('scale', null, 'scale the path')
};

// ---- shape values -------------------------------------------------------------

// `pieces` (optional): differently coloured sub-parts of one shape - an eye's
// white, iris, pupil and lids, a script's objects. The shape's solids (and
// surfaces) hold all of them (other ops see one shape); as an output it
// becomes one part per piece. Placement, copies, mirror and group keep the
// pieces; booleans and blends merge them. A piece: {suffix, solids,
// surfaces?, color, material? ({material, name}, or null = plain),
// roughness?, metallic?, object?}.
export function shapeOf(solids = [], surfaces = [], field = null, pieces = null) {
  return { kind: 'shape', solids: solids.filter(Boolean), surfaces: surfaces.filter(Boolean), field, pieces: pieces && pieces.length ? pieces : null };
}

const piecesOf = shapes => shapes.flatMap(sh => sh.pieces || []);
const mapPieces = (shape, fn, surfaceFn) => (shape.pieces
  ? shape.pieces.map(pc => ({ ...pc, solids: pc.solids.map(fn), ...(pc.surfaces ? { surfaces: pc.surfaces.map(surfaceFn) } : {}) }))
  : null);

// A shape may carry an exact distance FIELD (sdf.js) next to its mesh:
// primitives make one, and placement, mirror, copies and unions keep it. blend
// uses it instead of querying the mesh (~40x cheaper). Any op that reshapes
// geometry (cut, smooth, taper...) simply makes a shape without one.
const fieldOf = (shapes) => (shapes.every(sh => sh.field && !sh.surfaces.length) && shapes.length ? sdfUnion(shapes.map(sh => sh.field)) : null);

function transformSurface(surface, m) {
  const p = surface.positions;
  const out = new Float64Array(p.length);
  for (let i = 0; i < p.length; i += 3) {
    const q = applyPoint(m, [p[i], p[i + 1], p[i + 2]]);
    out[i] = q[0]; out[i + 1] = q[1]; out[i + 2] = q[2];
  }
  let indices = surface.indices;
  if (determinant3(m) < 0) {
    indices = Uint32Array.from(indices);
    for (let i = 0; i < indices.length; i += 3) { const t = indices[i + 1]; indices[i + 1] = indices[i + 2]; indices[i + 2] = t; }
  }
  return { positions: out, indices };
}

export function transformShape(shape, m) {
  if (isIdentity(m)) return shape;
  return shapeOf(shape.solids.map(s => s.transform(m)), shape.surfaces.map(s => transformSurface(s, m)), shape.field ? sdfTransform(shape.field, m) : null, mapPieces(shape, s => s.transform(m), s => transformSurface(s, m)));
}

function unionSolids(k, solids) {
  const list = solids.filter(s => s && !s.isEmpty());
  if (!list.length) return null;
  if (list.length === 1) return list[0];
  return k.Manifold.union(list);
}

/** Copies of a shape at each placement matrix: solids unioned, surfaces joined. */
function copiesOf(k, shape, matrices) {
  if (matrices.length === 1) return transformShape(shape, matrices[0]);
  const solids = [];
  const surfaces = [];
  const copies = [];
  for (const m of matrices) {
    const copy = transformShape(shape, m);
    solids.push(...copy.solids);
    surfaces.push(...copy.surfaces);
    copies.push(copy);
  }
  return shapeOf([unionSolids(k, solids)], surfaces, fieldOf(copies), piecesOf(copies));
}

/** Apply the PLACE_FIELDS of an op. */
export function placeShape(k, shape, { at, rotate, scale }) {
  if (!at && !rotate && (scale === null || scale === undefined)) return shape;
  const points = Array.isArray(at) && Array.isArray(at[0]) ? at : [at || null];
  return copiesOf(k, shape, points.map(p => placement({ at: p, rotate, scale })));
}

/** One closed manifold from raw positions + triangles, fixing an inside-out winding. */
function solidFromTriangles(k, positions, indices, what) {
  let tris = indices;
  if (signedVolume(positions, indices) < 0) {
    tris = Uint32Array.from(indices);
    for (let i = 0; i < tris.length; i += 3) { const t = tris[i + 1]; tris[i + 1] = tris[i + 2]; tris[i + 2] = t; }
  }
  const mesh = new k.Mesh({ numProp: 3, vertProperties: Float32Array.from(positions), triVerts: Uint32Array.from(tris) });
  mesh.merge();
  try {
    return k.newManifold(mesh);
  } catch (err) {
    throw new Error(`${what} is not a closed solid (${err?.message || err})`);
  }
}

const solidsOf = shape => shape.solids.filter(s => !s.isEmpty());

function requireSolid(k, shape, id, opName) {
  const solid = unionSolids(k, solidsOf(shape));
  if (!solid) throw new Error(`"${id}" has no closed solid to ${opName} (open surfaces and empty results cannot be used in booleans)`);
  return solid;
}

/** Bounding box of a shape: { min, max } or null when empty. */
export function shapeBounds(shape) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const s of shape.solids) {
    if (s.isEmpty()) continue;
    const b = s.boundingBox();
    for (let c = 0; c < 3; c += 1) { min[c] = Math.min(min[c], b.min[c]); max[c] = Math.max(max[c], b.max[c]); }
  }
  for (const s of shape.surfaces) {
    for (let i = 0; i < s.positions.length; i += 3) {
      for (let c = 0; c < 3; c += 1) { min[c] = Math.min(min[c], s.positions[i + c]); max[c] = Math.max(max[c], s.positions[i + c]); }
    }
  }
  return Number.isFinite(min[0]) ? { min, max } : null;
}

function directionVector(name) {
  const neg = name.startsWith('-');
  const v = AXES[name.replace('-', '')];
  return neg ? v.map(x => -x) : v.slice();
}

/** A shape warped point by point, after refining so a coarse box can bend. */
function warpShape(k, shape, divisions, axisVec, fn) {
  const b = shapeBounds(shape);
  if (!b) return shape;
  const extent = Math.abs(dot(sub(b.max, b.min), axisVec)) || 1;
  const step = extent / Math.max(1, divisions);
  const solids = shape.solids.map(s => s.refineToLength(step).warp(fn));
  const surfaces = shape.surfaces.map((s) => {
    const p = Float64Array.from(s.positions);
    for (let i = 0; i < p.length; i += 3) {
      const v = [p[i], p[i + 1], p[i + 2]];
      fn(v);
      p[i] = v[0]; p[i + 1] = v[1]; p[i + 2] = v[2];
    }
    return { positions: p, indices: s.indices };
  });
  return shapeOf(solids, surfaces);
}

// Closed tube / sweep mesh: rings of cross-section points along a path.
function sweepRings(k, rings, closed, capPolygons, what) {
  const ringSize = rings[0].length;
  const positions = [];
  for (const ring of rings) for (const p of ring) positions.push(p[0], p[1], p[2]);
  const indices = [];
  const count = rings.length;
  const spans = closed ? count : count - 1;
  for (let i = 0; i < spans; i += 1) {
    const a = i * ringSize, b = ((i + 1) % count) * ringSize;
    for (const [s, e] of capPolygons.edges) {
      indices.push(a + s, b + s, b + e, a + s, b + e, a + e);
    }
  }
  if (!closed) {
    // Caps wound to agree with the sides (a tube's sides come out inward, a
    // sweep's outward - either way the caps match them, and the final winding
    // is fixed globally by solidFromTriangles).
    const last = (count - 1) * ringSize;
    for (const [x, y, z] of capPolygons.triangles) {
      indices.push(x, y, z);
      indices.push(last + x, last + z, last + y);
    }
  }
  return solidFromTriangles(k, positions, Uint32Array.from(indices), what);
}

/** Contours of a profile, each a closed loop of [u, v], plus cap triangles over all of them. */
function profileContours(k, cs) {
  const polys = cs.toPolygons().map(poly => poly.map(p => [p[0], p[1]]));
  if (!polys.length) throw new Error('the profile is empty');
  const flat = [];
  const edges = [];
  for (const poly of polys) {
    const start = flat.length;
    poly.forEach((p, i) => {
      flat.push(p);
      edges.push([start + i, start + ((i + 1) % poly.length)]);
    });
  }
  const triangles = k.triangulate(polys).map(t => [t[0], t[1], t[2]]);
  return { points: flat, edges, triangles };
}

function resolvePath(ctx, a) {
  if (a.path) return a.path;
  if (a.points) {
    let pts = a.points;
    if (a.smooth) pts = smoothCurve(pts, { closed: Boolean(a.closed), samples: a.samples || 8 });
    return { kind: 'path', points: dedupePoints(pts, Boolean(a.closed)), closed: Boolean(a.closed) };
  }
  throw new Error('give either `path` (a path op id) or `points`');
}

// ---- the vocabulary -------------------------------------------------------------

export const FAMILIES = [
  { id: 'profiles', title: '2-D profiles', blurb: 'Flat outlines in (u, v). Extrude, lathe or sweep them into solids. Inner loops are holes.' },
  { id: 'paths', title: '3-D paths', blurb: 'Polylines in space for tube and sweep.' },
  { id: 'solids', title: 'Profile to solid', blurb: 'Turn a profile (or a path) into a closed solid.' },
  { id: 'primitives', title: 'Primitives', blurb: 'Ready-made solids, centred on the origin unless placed.' },
  { id: 'combine', title: 'Combine, repeat', blurb: 'Booleans, copies and symmetry. Booleans need closed solids.' },
  { id: 'deform', title: 'Deform, surface detail', blurb: 'Bend, twist, taper and smooth a shape; round_edges and displace add surface detail (see DETAIL).' },
  { id: 'organic', title: 'Organic', blurb: 'Creatures, characters, cloth: blend melts shapes into one smooth body like clay; loft skins a stack of cross-sections (torsos, sleeves, robes, boots).' },
  { id: 'character', title: 'Characters', blurb: 'Detail for creatures and characters: sculpt draws brush strokes on a surface (faces, folds, creases); hand, eye and hair build those parts whole from a few settings - never a sphere for a hand.' },
  { id: 'script', title: 'Blender scripts', blurb: 'Blender Python for what the other ops cannot make: smooth subdivided forms, modifiers (array, curve, solidify, screw), curves with depth, long procedural repeats. Each mesh object the script leaves becomes a part (see SCRIPT). Only when the user allowed scripts in Settings.' },
  { id: 'check', title: 'Checks', blurb: 'Statements the model must keep true while you edit it: parts that must touch, stand on the ground, keep a clearance, or have a size. A failed check is a problem in every report until it holds again. Builds no geometry and uses up nothing.' },
  { id: 'look', title: 'Look', blurb: 'How the model is lit and presented in render_shot, the lit views and the Workspace viewer. Builds no geometry.' },
  { id: 'material', title: 'Materials', blurb: `What each part is made of: textures (colour, roughness, metalness, relief) that tile at a real-world size. A shape takes "material": a preset name, or the id of a material op that changes a preset. Presets: ${MATERIAL_NAMES.join(', ')}. Builds no geometry.` }
];

export const OPS = {};
function op(name, spec) {
  OPS[name] = { name, ...spec };
}

// -- 2-D profiles --
op('rect', {
  family: 'profiles', makes: 'profile',
  summary: 'rectangle centred on the origin; radius rounds the corners',
  fields: { size: req('vec2', '[width, height]'), radius: opt('number', 0, 'corner radius'), segments: SEGMENTS, ...PROFILE_PLACE },
  build(a, k) {
    const [w, h] = a.size;
    if (!(w > 0 && h > 0)) throw new Error('size must be positive');
    if (!(a.radius > 0)) return k.CrossSection.square([w, h], true);
    const r = Math.min(a.radius, w / 2, h / 2) * 0.999;
    return k.CrossSection.square([Math.max(w - 2 * r, 1e-6), Math.max(h - 2 * r, 1e-6)], true).offset(r, 'Round', 2, a.segments);
  }
});
op('circle', {
  family: 'profiles', makes: 'profile',
  summary: 'circle (a regular polygon of `segments` sides)',
  fields: { radius: req('number', 'radius'), segments: SEGMENTS, ...PROFILE_PLACE },
  build(a, k) {
    if (!(a.radius > 0)) throw new Error('radius must be positive');
    return k.CrossSection.circle(a.radius, a.segments);
  }
});
op('ellipse', {
  family: 'profiles', makes: 'profile',
  summary: 'ellipse of radii [ru, rv]',
  fields: { radii: req('vec2', '[radius along u, radius along v]'), segments: SEGMENTS, ...PROFILE_PLACE },
  build(a, k) {
    if (!(a.radii[0] > 0 && a.radii[1] > 0)) throw new Error('radii must be positive');
    return k.CrossSection.circle(1, a.segments).scale(a.radii);
  }
});
op('polygon', {
  family: 'profiles', makes: 'profile',
  summary: 'closed outline through the points. symmetric: give only the right half (u >= 0), top to bottom, and it is mirrored across u = 0 - ideal for tracing a front silhouette. smooth: a curve through the points instead of straight edges',
  fields: {
    points: req('points2', '[[u, v], ...] in order'),
    symmetric: opt('bool', false, 'mirror the points across u = 0'),
    smooth: opt('bool', false, 'round curve through the points'),
    samples: opt('int', 8, 'curve points per span when smooth'),
    ...PROFILE_PLACE
  },
  build(a, k) {
    let pts = a.points.map(p => p.slice());
    if (a.symmetric) {
      const half = pts.map(p => [Math.abs(p[0]), p[1]]);
      const mirrored = half.slice().reverse().map(p => [-p[0], p[1]]).filter(p => Math.abs(p[0]) > 1e-9);
      pts = [...half, ...mirrored];
    }
    if (a.smooth) pts = smoothCurve(pts, { closed: true, samples: Math.max(1, a.samples) });
    pts = dedupePoints(pts, true);
    if (pts.length < 3) throw new Error('a polygon needs at least 3 distinct points');
    const cs = k.CrossSection.nonZero([pts]);
    if (cs.isEmpty()) throw new Error('the outline encloses no area (points collinear?)');
    return cs;
  }
});
op('offset', {
  family: 'profiles', makes: 'profile',
  summary: 'grow (distance > 0) or shrink (< 0) a profile',
  fields: { profile: req('ref', 'profile id', { kinds: ['profile'] }), distance: req('number', 'offset distance'), join: oneOf(['round', 'miter', 'square'], 'round', 'corner style'), segments: SEGMENTS, ...PROFILE_PLACE },
  build(a) {
    const join = { round: 'Round', miter: 'Miter', square: 'Square' }[a.join];
    const out = a.profile.offset(a.distance, join, 2, a.segments);
    if (out.isEmpty()) throw new Error('the offset removed the whole profile');
    return out;
  }
});
op('round_corners', {
  family: 'profiles', makes: 'profile',
  summary: 'round every corner of a profile (convex and concave) with this radius',
  fields: { profile: req('ref', 'profile id', { kinds: ['profile'] }), radius: req('number', 'corner radius'), segments: SEGMENTS, ...PROFILE_PLACE },
  build(a) {
    const r = Math.abs(a.radius);
    const out = a.profile.offset(-r, 'Round', 2, a.segments).offset(r, 'Round', 2, a.segments)
      .offset(r, 'Round', 2, a.segments).offset(-r, 'Round', 2, a.segments);
    if (out.isEmpty()) throw new Error('the radius is larger than the profile');
    return out;
  }
});
op('union2d', {
  family: 'profiles', makes: 'profile',
  summary: 'merge profiles into one region',
  fields: { of: req('refs', 'profile ids', { kinds: ['profile'] }), ...PROFILE_PLACE },
  build(a, k) { return k.CrossSection.union(a.of); }
});
op('cut2d', {
  family: 'profiles', makes: 'profile',
  summary: 'profile `from` minus the `with` profiles (make holes and notches)',
  fields: { from: req('ref', 'profile id', { kinds: ['profile'] }), with: req('refs', 'profile ids to remove', { kinds: ['profile'] }), ...PROFILE_PLACE },
  build(a, k) {
    const out = a.from.subtract(k.CrossSection.union(a.with));
    if (out.isEmpty()) throw new Error('nothing is left after the cut');
    return out;
  }
});
op('intersect2d', {
  family: 'profiles', makes: 'profile',
  summary: 'the region common to all the profiles',
  fields: { of: req('refs', 'profile ids (2 or more)', { kinds: ['profile'] }), ...PROFILE_PLACE },
  build(a) {
    let out = a.of[0];
    for (const p of a.of.slice(1)) out = out.intersect(p);
    if (out.isEmpty()) throw new Error('the profiles do not overlap');
    return out;
  }
});
op('hull2d', {
  family: 'profiles', makes: 'profile',
  summary: 'convex outline around the profiles',
  fields: { of: req('refs', 'profile ids', { kinds: ['profile'] }), ...PROFILE_PLACE },
  build(a, k) { return k.CrossSection.hull(a.of); }
});

// -- 3-D paths --
op('path', {
  family: 'paths', makes: 'path',
  summary: 'polyline through points; smooth makes a curve through them',
  fields: {
    points: req('points3', '[[x, y, z], ...]'),
    smooth: opt('bool', false, 'curve through the points'),
    samples: opt('int', 8, 'curve points per span when smooth'),
    closed: opt('bool', false, 'loop back to the first point'),
    ...PATH_PLACE
  },
  build(a) {
    let pts = a.points;
    if (a.smooth) pts = smoothCurve(pts, { closed: a.closed, samples: Math.max(1, a.samples) });
    pts = dedupePoints(pts, a.closed);
    if (pts.length < 2) throw new Error('a path needs at least 2 distinct points');
    return { kind: 'path', points: pts, closed: a.closed };
  }
});
op('helix', {
  family: 'paths', makes: 'path',
  summary: 'spiral around an axis through the origin (springs, threads, coils)',
  fields: {
    radius: req('number', 'radius'),
    pitch: req('number', 'rise per turn'),
    turns: req('number', 'number of turns'),
    radius_end: opt('number', null, 'radius at the end (a conical spiral)'),
    axis: AXIS,
    segments: opt('int', 32, 'points per turn'),
    ...PATH_PLACE
  },
  build(a) {
    const steps = Math.max(2, Math.ceil(Math.abs(a.turns) * Math.max(3, a.segments)));
    const rEnd = a.radius_end ?? a.radius;
    const pts = [];
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      const ang = 2 * Math.PI * a.turns * t;
      const r = a.radius + (rEnd - a.radius) * t;
      const h = a.pitch * a.turns * t - (a.pitch * a.turns) / 2;
      const local = [r * Math.cos(ang), r * Math.sin(ang), h];
      pts.push(applyPoint(axisFromZ(a.axis), local));
    }
    return { kind: 'path', points: pts, closed: false };
  }
});

// -- profile to solid --
const BEVEL = opt('number', 0, 'edge bevel size in metres (0.002-0.01 for most objects): edges catch the light instead of being razor sharp');
const BEVEL_SEGMENTS = opt('int', 1, 'bevel steps: 1 = a flat chamfer, 3-4 = a rounded edge');
op('extrude', {
  family: 'solids', makes: 'shape', place: true,
  summary: 'give a profile depth. view says where the profile is drawn as SEEN from: "front" = (u, v) are screen right and up when looking at the front, so trace a front reference directly; the depth goes along the view axis, centred on the origin unless center is false (then it grows toward the viewer)',
  fields: {
    profile: req('ref', 'profile id', { kinds: ['profile'] }),
    depth: req('number', 'thickness along the view axis'),
    view: oneOf(PROFILE_VIEWS, 'front', 'the view the profile is drawn in'),
    center: opt('bool', true, 'centre the depth on the origin'),
    taper: opt('scale2', 1, 'scale of the far end (1 = straight walls, 0 = a point)'),
    twist: opt('number', 0, 'degrees the far end turns'),
    divisions: opt('int', 0, 'extra slices along the depth (needed for twist)'),
    bevel: BEVEL, bevel_segments: BEVEL_SEGMENTS,
    bevel_sides: oneOf(['both', 'front', 'back'], 'both', 'which rims to bevel: front = the side toward the viewer of the view'),
    ...PLACE_FIELDS, ...LOOK_FIELDS
  },
  build(a, k) {
    if (!(a.depth > 0)) throw new Error('depth must be positive');
    if (a.bevel > 0) {
      const straight = (Array.isArray(a.taper) ? a.taper.every(t => t === 1) : a.taper === 1) && !a.twist;
      if (!straight) throw new Error('bevel works on straight extrusions (no taper or twist)');
      const z0 = a.center ? -a.depth / 2 : 0;
      const mesh = bevelExtrusion(k, a.profile.toPolygons(), z0, z0 + a.depth, a.bevel, Math.max(1, Math.round(a.bevel_segments)),
        { back: a.bevel_sides !== 'front', front: a.bevel_sides !== 'back' });
      const b = VIEW_BASES[a.view];
      return shapeOf([solidFromTriangles(k, mesh.positions, mesh.indices, 'the bevelled extrusion').transform(basisMatrix(b.right, b.up, b.toward))]);
    }
    const divisions = a.twist && !a.divisions ? Math.ceil(Math.abs(a.twist) / 10) : a.divisions;
    const taper = Array.isArray(a.taper) ? a.taper : [a.taper, a.taper];
    const local = a.profile.extrude(a.depth, divisions, a.twist, taper, a.center);
    const b = VIEW_BASES[a.view];
    return shapeOf([local.transform(basisMatrix(b.right, b.up, b.toward))]);
  }
});
op('lathe', {
  family: 'solids', makes: 'shape', place: true,
  summary: 'revolve a profile around an axis (vases, bottles, wheels, lamp posts). The profile is (u = distance from the axis >= 0, v = height along the axis)',
  fields: {
    profile: req('ref', 'profile id', { kinds: ['profile'] }),
    axis: AXIS,
    angle: opt('number', 360, 'degrees to revolve'),
    segments: opt('int', 48, 'segments in a full turn'),
    ...PLACE_FIELDS, ...LOOK_FIELDS
  },
  build(a, k, ctx) {
    if (a.profile.bounds().min[0] < -1e-6) ctx.warn('the part of the profile with u < 0 is ignored by lathe');
    const local = a.profile.revolve(a.segments, a.angle);
    if (local.isEmpty()) throw new Error('nothing to revolve: the profile must lie at u >= 0');
    return shapeOf([local.transform(axisFromZ(a.axis))]);
  }
});
/**
 * One value per path point from a number or a list, interpolated linearly by
 * distance ALONG the path. `controls` = the indices of the given points in a
 * smoothed path (one value per given point); otherwise the list is spread over
 * the whole length (or used as is when it has one value per point).
 */
function perPoint(value, pts, controls = null) {
  const count = pts.length;
  if (!Array.isArray(value)) return Array.from({ length: count }, () => value);
  if (value.length === 1 || count === 1) return Array.from({ length: count }, () => value[0]);
  if (value.length === count) return value.slice();
  const along = [0];
  for (let i = 1; i < count; i += 1) along.push(along[i - 1] + length(sub(pts[i], pts[i - 1])));
  const knots = controls && controls.length === value.length
    ? controls.map(i => along[Math.min(count - 1, i)])
    : value.map((_, m) => (along[count - 1] * m) / (value.length - 1));
  return along.map((d) => {
    let m = 0;
    while (m < knots.length - 2 && d > knots[m + 1]) m += 1;
    const span = knots[m + 1] - knots[m];
    const f = span > 1e-12 ? Math.max(0, Math.min(1, (d - knots[m]) / span)) : 0;
    return value[m] + (value[m + 1] - value[m]) * f;
  });
}

op('tube', {
  family: 'solids', makes: 'shape', place: true,
  summary: 'tube along a path or through points (pipes, cables, handles, limbs, tails, horns); radius may change per point, aspect flattens it to an oval',
  fields: {
    path: opt('ref', null, 'path id', { kinds: ['path'] }),
    points: opt('points3', null, '[[x, y, z], ...] instead of a path'),
    smooth: opt('bool', false, 'curve through the points'),
    closed: opt('bool', false, 'loop back to the first point (a ring)'),
    samples: opt('int', 8, 'curve points per span when smooth'),
    radius: req('numbers', 'radius, or one radius per given point (blended smoothly between them)'),
    aspect: opt('numbers', 1, 'oval cross-section: its height / width, or one per given point. The height runs along world up (front-to-back for a vertical tube): 0.5 = a tube flattened top to bottom'),
    roll: opt('number', 0, 'turn the oval around the path, degrees'),
    segments: opt('int', 16, 'segments around the tube'),
    ...PLACE_FIELDS, ...LOOK_FIELDS
  },
  build(a, k, ctx) {
    const path = resolvePath(ctx, a);
    const pts = path.points;
    if (pts.length < 2) throw new Error('a tube needs at least 2 path points');
    // A smoothed path keeps the given points at every `samples`-th index.
    const controls = a.points && a.smooth && !a.path ? a.points.map((_, m) => m * Math.max(1, a.samples || 8)) : null;
    const radii = perPoint(a.radius, pts, controls);
    const aspects = perPoint(a.aspect, pts, controls);
    if (radii.some(r => !(r > 0))) throw new Error('radius must be positive');
    if (aspects.some(r => !(r > 0))) throw new Error('aspect must be positive');
    const n = Math.max(3, a.segments);
    const roll = (a.roll || 0) * Math.PI / 180;
    const frames = pathFrames(pts, path.closed);
    const rings = frames.map((f, i) => {
      const ring = [];
      for (let j = 0; j < n; j += 1) {
        const ang = (2 * Math.PI * j) / n;
        // (u, v) on the oval: u across (b), v along the frame normal (n, ~up).
        const u0 = Math.sin(ang) * radii[i], v0 = Math.cos(ang) * radii[i] * aspects[i];
        const u = u0 * Math.cos(roll) - v0 * Math.sin(roll), v = u0 * Math.sin(roll) + v0 * Math.cos(roll);
        ring.push(add(f.p, add(f.n.map(x => x * v), f.b.map(x => x * u))));
      }
      return ring;
    });
    const edges = [];
    const triangles = [];
    for (let j = 0; j < n; j += 1) edges.push([j, (j + 1) % n]);
    for (let j = 1; j < n - 1; j += 1) triangles.push([0, j, j + 1]);
    const round = aspects.every(v => Math.abs(v - 1) < 1e-9);
    return shapeOf([sweepRings(k, rings, path.closed, { edges, triangles }, 'the tube')], [], round ? sdfTube(pts, radii, path.closed) : null);
  }
});
op('sweep', {
  family: 'solids', makes: 'shape', place: true,
  summary: 'move a profile along a path (mouldings, rails, frames, rims). The profile u axis points sideways and v up at the start of the path',
  fields: {
    profile: req('ref', 'profile id', { kinds: ['profile'] }),
    path: opt('ref', null, 'path id', { kinds: ['path'] }),
    points: opt('points3', null, '[[x, y, z], ...] instead of a path'),
    smooth: opt('bool', false, 'curve through the points'),
    closed: opt('bool', false, 'loop back to the first point'),
    samples: opt('int', 8, 'curve points per span when smooth'),
    scale_end: opt('number', 1, 'profile scale at the end of the path'),
    twist: opt('number', 0, 'degrees the profile turns along the path'),
    ...PLACE_FIELDS, ...LOOK_FIELDS
  },
  build(a, k, ctx) {
    const path = resolvePath(ctx, a);
    if (path.points.length < 2) throw new Error('a sweep needs at least 2 path points');
    const contour = profileContours(k, a.profile);
    const frames = pathFrames(path.points, path.closed);
    const count = frames.length;
    const rings = frames.map((f, i) => {
      const t = count > 1 ? i / (count - 1) : 0;
      const s = 1 + (a.scale_end - 1) * t;
      const ang = (a.twist * t) * Math.PI / 180;
      const c = Math.cos(ang), sn = Math.sin(ang);
      // u along the side vector (b), v along the frame normal (n, upright at the start).
      return contour.points.map(([u0, v0]) => {
        const u = (u0 * c - v0 * sn) * s, v = (u0 * sn + v0 * c) * s;
        return add(f.p, add(f.b.map(x => x * u), f.n.map(x => x * v)));
      });
    });
    return shapeOf([sweepRings(k, rings, path.closed, contour, 'the sweep')]);
  }
});

// -- primitives --
function axisSegment(a, defaultLength) {
  if (a.from && a.to) {
    const d = sub(a.to, a.from);
    const len = length(d);
    if (!(len > 1e-9)) throw new Error('from and to are the same point');
    return { length: len, matrix: multiply(translation(a.from.map((v, i) => (v + a.to[i]) / 2)), alignZ(d)) };
  }
  if (a.from || a.to) throw new Error('give both from and to');
  if (!(defaultLength > 0)) throw new Error('height/length must be positive (or give from and to)');
  return { length: defaultLength, matrix: axisFromZ(a.axis) };
}

op('box', {
  family: 'primitives', makes: 'shape', place: true,
  summary: 'box of full size [x, y, z] centred on the origin; bevel chamfers or rounds its edges, radius rounds edges and corners into a soft block',
  fields: { size: req('vec3', '[width x, height y, depth z]'), bevel: BEVEL, bevel_segments: BEVEL_SEGMENTS, radius: opt('number', 0, 'edge rounding radius (round corners too; same as bevel with several segments)'), segments: opt('int', 16, 'segments in a full circle of the rounding'), ...PLACE_FIELDS, ...LOOK_FIELDS },
  build(a, k, ctx) {
    const [x, y, z] = a.size;
    if (!(x > 0 && y > 0 && z > 0)) throw new Error('size must be positive');
    if (a.bevel > 0 && !(a.radius > 0)) {
      const b = Math.min(a.bevel, Math.min(x, y, z) / 2 * 0.98);
      if (b < a.bevel) ctx.warn(`bevel ${a.bevel} is more than half the box: used ${b.toFixed(4)}`);
      if (Math.round(a.bevel_segments) > 1) {
        a = { ...a, radius: b, segments: Math.max(8, 4 * Math.round(a.bevel_segments)) };
      } else {
        // A chamfered box: the hull of three boxes, each pulled in on two axes.
        const parts = [[x, y - 2 * b, z - 2 * b], [x - 2 * b, y, z - 2 * b], [x - 2 * b, y - 2 * b, z]].map(sz => k.Manifold.cube(sz, true));
        return shapeOf([k.Manifold.hull(parts)], [], sdfRoundBox([x / 2, y / 2, z / 2], 0));
      }
    }
    if (!(a.radius > 0)) return shapeOf([k.Manifold.cube([x, y, z], true)], [], sdfRoundBox([x / 2, y / 2, z / 2], 0));
    const r = Math.min(a.radius, x / 2, y / 2, z / 2) * 0.999;
    const ball = k.Manifold.sphere(r, Math.max(8, a.segments));
    const corners = [];
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
      corners.push(ball.translate([sx * (x / 2 - r), sy * (y / 2 - r), sz * (z / 2 - r)]));
    }
    return shapeOf([k.Manifold.hull(corners)], [], sdfRoundBox([x / 2, y / 2, z / 2], r));
  }
});
const cylinderBuild = (defaultTop) => (a, k, ctx) => {
  if (!(a.radius > 0)) throw new Error('radius must be positive');
  const top = a.radius_top ?? defaultTop ?? a.radius;
  if (top < 0) throw new Error('radius_top cannot be negative');
  const seg = axisSegment(a, a.height);
  const field = sdfTransform(sdfCappedCone([0, 0, -seg.length / 2], [0, 0, seg.length / 2], a.radius, Math.max(top, 1e-6)), seg.matrix);
  if (a.bevel > 0) {
    // The rim profile (u = radius, v = along the axis), bevelled, revolved.
    const h = seg.length / 2;
    const ends = a.bevel_ends || 'both';
    const limit = Math.min(seg.length / (ends === 'both' ? 2 : 1), Math.max(a.radius, top)) * 0.98;
    const b = Math.min(a.bevel, limit);
    if (b < a.bevel) ctx.warn(`bevel ${a.bevel} does not fit: used ${b.toFixed(4)}`);
    const pts = [[0, -h], [a.radius, -h], [top, h], [0, h]];
    const which = [];
    if (ends !== 'top' && a.radius > 1e-9) which.push(1);
    if (ends !== 'bottom' && top > 1e-9) which.push(2);
    const outline = bevelCorners(pts, which, b, Math.max(1, Math.round(a.bevel_segments)));
    const solid = k.newCrossSection([outline]).revolve(Math.max(3, a.segments), 360);
    return shapeOf([solid.transform(seg.matrix)], [], field);
  }
  return shapeOf([k.Manifold.cylinder(seg.length, a.radius, top, Math.max(3, a.segments), true).transform(seg.matrix)], [], field);
};
const BEVEL_ENDS = oneOf(['both', 'top', 'bottom'], 'both', 'which rims to bevel (top = the "to" / +axis end)');
op('cylinder', {
  family: 'primitives', makes: 'shape', place: true,
  summary: 'cylinder centred on the origin along an axis, or from one point to another; radius_top makes a frustum',
  fields: {
    radius: req('number', 'radius'), height: opt('number', null, 'height (not needed with from/to)'),
    radius_top: opt('number', null, 'radius at the top end'), axis: AXIS, segments: SEGMENTS,
    from: opt('vec3', null, 'centre of one end'), to: opt('vec3', null, 'centre of the other end'),
    bevel: BEVEL, bevel_segments: BEVEL_SEGMENTS, bevel_ends: BEVEL_ENDS,
    ...PLACE_FIELDS, ...LOOK_FIELDS
  },
  build: cylinderBuild(null)
});
op('cone', {
  family: 'primitives', makes: 'shape', place: true,
  summary: 'cone (a cylinder whose top radius defaults to 0)',
  fields: {
    radius: req('number', 'base radius'), height: opt('number', null, 'height (not needed with from/to)'),
    radius_top: opt('number', 0, 'top radius'), axis: AXIS, segments: SEGMENTS,
    from: opt('vec3', null, 'centre of the base'), to: opt('vec3', null, 'tip'),
    bevel: BEVEL, bevel_segments: BEVEL_SEGMENTS, bevel_ends: BEVEL_ENDS,
    ...PLACE_FIELDS, ...LOOK_FIELDS
  },
  build: cylinderBuild(0)
});
op('sphere', {
  family: 'primitives', makes: 'shape', place: true,
  summary: 'sphere centred on the origin (scale it for an ellipsoid)',
  fields: { radius: req('number', 'radius'), segments: SEGMENTS, ...PLACE_FIELDS, ...LOOK_FIELDS },
  build(a, k) {
    if (!(a.radius > 0)) throw new Error('radius must be positive');
    return shapeOf([k.Manifold.sphere(a.radius, Math.max(8, a.segments))], [], sdfSphere(a.radius));
  }
});
op('capsule', {
  family: 'primitives', makes: 'shape', place: true,
  summary: 'rounded cylinder; length is tip to tip. With from/to, those points are the centres of the two round ends (a limb between two joints)',
  fields: {
    radius: req('number', 'radius'), length: opt('number', null, 'total length, tip to tip'),
    radius_end: opt('number', null, 'radius of the second end (tapered)'), axis: AXIS, segments: opt('int', 24, 'segments in a full circle'),
    from: opt('vec3', null, 'centre of one end'), to: opt('vec3', null, 'centre of the other end'),
    ...PLACE_FIELDS, ...LOOK_FIELDS
  },
  build(a, k) {
    if (!(a.radius > 0)) throw new Error('radius must be positive');
    const r2 = a.radius_end ?? a.radius;
    let p0, p1;
    if (a.from && a.to) { p0 = a.from; p1 = a.to; } else {
      if (a.from || a.to) throw new Error('give both from and to');
      if (!(a.length > 0)) throw new Error('length must be positive (or give from and to)');
      const half = Math.max(0, a.length / 2 - Math.max(a.radius, r2));
      const dir = AXES[a.axis];
      p0 = dir.map(v => -v * half); p1 = dir.map(v => v * half);
    }
    const seg = Math.max(8, a.segments);
    return shapeOf([k.Manifold.hull([k.Manifold.sphere(a.radius, seg).translate(p0), k.Manifold.sphere(r2, seg).translate(p1)])], [], sdfRoundCone(p0, p1, a.radius, r2));
  }
});
op('torus', {
  family: 'primitives', makes: 'shape', place: true,
  summary: 'ring around an axis through the origin',
  fields: {
    radius: req('number', 'ring radius (centre of the tube)'), tube: req('number', 'tube radius'), axis: AXIS,
    angle: opt('number', 360, 'degrees of ring (less = an arc)'),
    segments: opt('int', 48, 'segments around the ring'), tube_segments: opt('int', 16, 'segments around the tube'),
    ...PLACE_FIELDS, ...LOOK_FIELDS
  },
  build(a, k) {
    if (!(a.tube > 0 && a.radius > a.tube)) throw new Error('need 0 < tube < radius');
    const ring = k.CrossSection.circle(a.tube, Math.max(3, a.tube_segments)).translate([a.radius, 0]);
    const full = Math.abs(Math.abs(a.angle) - 360) < 1e-6;
    return shapeOf([ring.revolve(Math.max(3, a.segments), a.angle).transform(axisFromZ(a.axis))], [], full ? sdfTransform(sdfTorusZ(a.radius, a.tube), axisFromZ(a.axis)) : null);
  }
});
op('plane', {
  family: 'primitives', makes: 'shape', place: true,
  summary: 'flat two-sided rectangle (an open SURFACE: no booleans) facing the axis',
  fields: { size: req('vec2', '[width, depth]'), axis: AXIS, ...PLACE_FIELDS, ...LOOK_FIELDS },
  build(a) {
    const [w, d] = a.size.map(v => v / 2);
    const local = [-w, -d, 0, w, -d, 0, w, d, 0, -w, d, 0];
    const m = axisFromZ(a.axis);
    const positions = new Float64Array(12);
    for (let i = 0; i < 4; i += 1) positions.set(applyPoint(m, local.slice(i * 3, i * 3 + 3)), i * 3);
    return shapeOf([], [{ positions, indices: Uint32Array.from([0, 1, 2, 0, 2, 3]) }]);
  }
});
op('mesh', {
  family: 'primitives', makes: 'shape', place: true,
  summary: 'raw vertices and faces, for small hand-made shapes. Faces are vertex index loops (convex polygons are fanned into triangles). Closed = a solid, otherwise an open surface',
  fields: { vertices: req('points3', '[[x, y, z], ...]'), faces: req('faces', '[[i, j, k], ...]'), ...PLACE_FIELDS, ...LOOK_FIELDS },
  build(a, k, ctx) {
    const nv = a.vertices.length;
    const positions = new Float64Array(nv * 3);
    a.vertices.forEach((v, i) => positions.set(v, i * 3));
    const tris = [];
    for (const f of a.faces) {
      if (f.some(i => i >= nv)) throw new Error(`face [${f.join(', ')}] uses a vertex index >= ${nv}`);
      for (let j = 1; j < f.length - 1; j += 1) tris.push(f[0], f[j], f[j + 1]);
    }
    const indices = Uint32Array.from(tris);
    try {
      return shapeOf([solidFromTriangles(k, positions, indices, 'the mesh')]);
    } catch {
      ctx.warn('the mesh is not closed: kept as an open surface (it cannot be used in booleans)');
      return shapeOf([], [{ positions, indices }]);
    }
  }
});

// -- combine, repeat --
op('union', {
  family: 'combine', makes: 'shape', place: true,
  summary: 'merge shapes into one solid',
  fields: { of: req('refs', 'shape ids', { kinds: ['shape'] }), ...PLACE_FIELDS, ...LOOK_FIELDS },
  build(a, k) {
    return shapeOf([unionSolids(k, a.of.flatMap(solidsOf))], a.of.flatMap(s => s.surfaces), fieldOf(a.of));
  }
});
op('cut', {
  family: 'combine', makes: 'shape', place: true,
  summary: 'shape `from` minus the `with` shapes (holes, slots, hollows, windows)',
  fields: { from: req('ref', 'shape id', { kinds: ['shape'] }), with: req('refs', 'shape ids to remove', { kinds: ['shape'] }), ...PLACE_FIELDS, ...LOOK_FIELDS },
  build(a, k, ctx) {
    const body = requireSolid(k, a.from, ctx.refName('from'), 'cut');
    const tools = unionSolids(k, a.with.flatMap(solidsOf));
    if (!tools) throw new Error('the `with` shapes have no closed solid');
    const out = body.subtract(tools);
    if (out.isEmpty()) throw new Error('nothing is left after the cut');
    if (out.volume() > body.volume() - 1e-12) ctx.warn('the cut removed nothing: the `with` shapes do not overlap `from`');
    return shapeOf([out], a.from.surfaces);
  }
});
op('intersect', {
  family: 'combine', makes: 'shape', place: true,
  summary: 'the volume common to all the shapes',
  fields: { of: req('refs', 'shape ids (2 or more)', { kinds: ['shape'] }), ...PLACE_FIELDS, ...LOOK_FIELDS },
  build(a, k, ctx) {
    if (a.of.length < 2) throw new Error('intersect needs at least 2 shapes');
    let out = requireSolid(k, a.of[0], ctx.refName('of', 0), 'intersect');
    a.of.slice(1).forEach((s, i) => { out = out.intersect(requireSolid(k, s, ctx.refName('of', i + 1), 'intersect')); });
    if (out.isEmpty()) throw new Error('the shapes do not overlap');
    return shapeOf([out]);
  }
});
op('hull', {
  family: 'combine', makes: 'shape', place: true,
  summary: 'convex hull around shapes (blends a few spheres or boxes into one smooth mass)',
  fields: { of: req('refs', 'shape ids', { kinds: ['shape'] }), ...PLACE_FIELDS, ...LOOK_FIELDS },
  build(a, k) {
    const items = a.of.flatMap(solidsOf);
    for (const s of a.of.flatMap(sh => sh.surfaces)) {
      for (let i = 0; i < s.positions.length; i += 3) items.push([s.positions[i], s.positions[i + 1], s.positions[i + 2]]);
    }
    if (!items.length) throw new Error('nothing to hull');
    return shapeOf([k.Manifold.hull(items)]);
  }
});
op('group', {
  family: 'combine', makes: 'shape', place: true,
  summary: 'keep shapes together as one part without merging them (no boolean)',
  fields: { of: req('refs', 'shape ids', { kinds: ['shape'] }), ...PLACE_FIELDS, ...LOOK_FIELDS },
  build(a) { return shapeOf(a.of.flatMap(s => s.solids), a.of.flatMap(s => s.surfaces), fieldOf(a.of), piecesOf(a.of)); }
});
op('place', {
  family: 'combine', makes: 'shape', place: true,
  summary: 'a moved / rotated / scaled copy of a shape (at may list several points)',
  fields: { of: req('ref', 'shape id', { kinds: ['shape'] }), ...PLACE_FIELDS, ...LOOK_FIELDS },
  build(a) { return a.of; }
});
op('mirror', {
  family: 'combine', makes: 'shape', place: true,
  summary: 'mirror a shape across the plane perpendicular to axis at offset; keep adds the original (model one side of a symmetric object, then mirror x)',
  fields: {
    of: req('ref', 'shape id', { kinds: ['shape'] }), axis: oneOf(['x', 'y', 'z'], 'x', 'the axis the mirror plane is perpendicular to'),
    offset: opt('number', 0, 'position of the mirror plane on that axis'), keep: opt('bool', true, 'keep the original too'),
    ...PLACE_FIELDS, ...LOOK_FIELDS
  },
  build(a, k) {
    const s = [1, 1, 1];
    s['xyz'.indexOf(a.axis)] = -1;
    const t = [0, 0, 0];
    t['xyz'.indexOf(a.axis)] = 2 * a.offset;
    const m = multiply(translation(t), [s[0], 0, 0, 0, 0, s[1], 0, 0, 0, 0, s[2], 0, 0, 0, 0, 1]);
    const mirrored = shapeOf(a.of.solids.map(x => x.mirror(AXES[a.axis]).translate(t)), a.of.surfaces.map(x => transformSurface(x, m)), a.of.field ? sdfTransform(a.of.field, m) : null, mapPieces(a.of, x => x.mirror(AXES[a.axis]).translate(t), x => transformSurface(x, m)));
    if (!a.keep) return mirrored;
    return shapeOf([unionSolids(k, [...solidsOf(a.of), ...solidsOf(mirrored)])], [...a.of.surfaces, ...mirrored.surfaces], fieldOf([a.of, mirrored]), piecesOf([a.of, mirrored]));
  }
});
op('array', {
  family: 'combine', makes: 'shape', place: true,
  summary: 'count copies in a row, copy i moved by i * step (fence posts, steps, slats)',
  fields: { of: req('ref', 'shape id', { kinds: ['shape'] }), count: req('int', 'number of copies'), step: req('vec3', 'offset between copies'), ...PLACE_FIELDS, ...LOOK_FIELDS },
  build(a, k) {
    const n = Math.round(a.count);
    if (n < 1 || n > 500) throw new Error('count must be 1..500');
    return copiesOf(k, a.of, Array.from({ length: n }, (_, i) => translation(a.step.map(v => v * i))));
  }
});
op('polar', {
  family: 'combine', makes: 'shape', place: true,
  summary: 'count copies turned around an axis (spokes, petals, bolts on a circle, chair legs on a round base)',
  fields: {
    of: req('ref', 'shape id', { kinds: ['shape'] }), count: req('int', 'number of copies'), axis: AXIS,
    angle: opt('number', 360, 'total angle (360 = evenly around)'), center: opt('vec3', [0, 0, 0], 'a point on the axis'),
    ...PLACE_FIELDS, ...LOOK_FIELDS
  },
  build(a, k) {
    const n = Math.round(a.count);
    if (n < 1 || n > 500) throw new Error('count must be 1..500');
    const full = Math.abs(Math.abs(a.angle) - 360) < 1e-6;
    const stepDeg = full ? a.angle / n : (n > 1 ? a.angle / (n - 1) : 0);
    const mats = Array.from({ length: n }, (_, i) => {
      const r = [0, 0, 0];
      r['xyz'.indexOf(a.axis)] = stepDeg * i;
      return multiply(translation(a.center), multiply(rotation(r), translation(a.center.map(v => -v))));
    });
    return copiesOf(k, a.of, mats);
  }
});
op('trim', {
  family: 'combine', makes: 'shape', place: true,
  summary: 'cut a shape with a plane and keep the side the normal points to (flatten a bottom, halve a shape)',
  fields: { of: req('ref', 'shape id', { kinds: ['shape'] }), normal: req('vec3', 'the kept side'), point: opt('vec3', [0, 0, 0], 'a point on the plane'), ...PLACE_FIELDS, ...LOOK_FIELDS },
  build(a, k, ctx) {
    const nrm = normalize(a.normal, null);
    if (!nrm) throw new Error('normal cannot be zero');
    const solid = requireSolid(k, a.of, ctx.refName('of'), 'trim');
    const out = solid.trimByPlane(nrm, dot(nrm, a.point));
    if (out.isEmpty()) throw new Error('the plane removed the whole shape');
    if (a.of.surfaces.length) ctx.warn('open surfaces are not trimmed');
    return shapeOf([out]);
  }
});

// -- deform --
op('taper', {
  family: 'deform', makes: 'shape', place: true,
  summary: 'narrow (or widen) a shape along an axis: scale goes from 1 at its low end to `scale` at its high end',
  fields: { of: req('ref', 'shape id', { kinds: ['shape'] }), axis: AXIS, scale: req('scale2', 'scale at the high end (number or [across 1, across 2])'), divisions: opt('int', 12, 'slices along the axis'), ...PLACE_FIELDS, ...LOOK_FIELDS },
  build(a, k) {
    const ai = 'xyz'.indexOf(a.axis);
    const others = [0, 1, 2].filter(i => i !== ai);
    const b = shapeBounds(a.of);
    if (!b) return a.of;
    const lo = b.min[ai], span = (b.max[ai] - lo) || 1;
    const centre = others.map(i => (b.min[i] + b.max[i]) / 2);
    const target = Array.isArray(a.scale) ? a.scale : [a.scale, a.scale];
    return warpShape(k, a.of, a.divisions, AXES[a.axis], (v) => {
      const t = (v[ai] - lo) / span;
      others.forEach((i, j) => { v[i] = centre[j] + (v[i] - centre[j]) * (1 + (target[j] - 1) * t); });
    });
  }
});
op('twist', {
  family: 'deform', makes: 'shape', place: true,
  summary: 'twist a shape around an axis by angle degrees from its low end to its high end',
  fields: { of: req('ref', 'shape id', { kinds: ['shape'] }), axis: AXIS, angle: req('number', 'degrees'), divisions: opt('int', 24, 'slices along the axis'), ...PLACE_FIELDS, ...LOOK_FIELDS },
  build(a, k) {
    const ai = 'xyz'.indexOf(a.axis);
    const [i1, i2] = [0, 1, 2].filter(i => i !== ai);
    const b = shapeBounds(a.of);
    if (!b) return a.of;
    const lo = b.min[ai], span = (b.max[ai] - lo) || 1;
    const c1 = (b.min[i1] + b.max[i1]) / 2, c2 = (b.min[i2] + b.max[i2]) / 2;
    return warpShape(k, a.of, a.divisions, AXES[a.axis], (v) => {
      const ang = (a.angle * Math.PI / 180) * ((v[ai] - lo) / span);
      const x = v[i1] - c1, y = v[i2] - c2;
      v[i1] = c1 + x * Math.cos(ang) - y * Math.sin(ang);
      v[i2] = c2 + x * Math.sin(ang) + y * Math.cos(ang);
    });
  }
});
op('bend', {
  family: 'deform', makes: 'shape', place: true,
  summary: 'bend a shape that runs along `axis` so its high end curves toward `toward` by angle degrees (arches, horns, curved handles)',
  fields: {
    of: req('ref', 'shape id', { kinds: ['shape'] }), axis: AXIS, toward: oneOf(DIRECTIONS, 'z', 'direction the far end curves to'),
    angle: req('number', 'degrees of bend over the whole length'), divisions: opt('int', 32, 'slices along the axis'),
    ...PLACE_FIELDS, ...LOOK_FIELDS
  },
  build(a, k) {
    const ax = AXES[a.axis];
    const to = directionVector(a.toward);
    if (Math.abs(dot(ax, to)) > 1e-6) throw new Error('toward must be perpendicular to axis');
    const theta = a.angle * Math.PI / 180;
    if (Math.abs(theta) < 1e-9) return a.of;
    const b = shapeBounds(a.of);
    if (!b) return a.of;
    const lo = Math.min(dot(b.min, ax), dot(b.max, ax));
    const L = Math.abs(dot(sub(b.max, b.min), ax)) || 1;
    const centre = [0, 1, 2].map(i => (b.min[i] + b.max[i]) / 2);
    const base = dot(centre, to);
    const R = L / theta;
    return warpShape(k, a.of, a.divisions, ax, (v) => {
      const s = dot(v, ax) - lo;
      const t = dot(v, to) - base;
      const phi = theta * (s / L);
      const sNew = (R - t) * Math.sin(phi);
      const tNew = R - (R - t) * Math.cos(phi);
      const keep = sub(v, add(ax.map(x => x * dot(v, ax)), to.map(x => x * dot(v, to))));
      const out = add(keep, add(ax.map(x => x * (lo + sNew)), to.map(x => x * (base + tNew))));
      v[0] = out[0]; v[1] = out[1]; v[2] = out[2];
    });
  }
});
op('smooth', {
  family: 'deform', makes: 'shape', place: true,
  summary: 'subdivide and round off a solid (a blocky box becomes a soft pebble): soft, organic or worn forms. Edges whose angle exceeds sharp_angle stay crisp (180 = round everything)',
  fields: { of: req('ref', 'shape id', { kinds: ['shape'] }), level: opt('int', 4, 'subdivision (2..6)'), sharp_angle: opt('number', 180, 'edges sharper than this (degrees) stay sharp'), ...PLACE_FIELDS, ...LOOK_FIELDS },
  build(a, k, ctx) {
    const level = Math.max(1, Math.min(6, Math.round(a.level)));
    const solids = solidsOf(a.of).map((s) => {
      const b = s.boundingBox();
      const size = b.max.map((v, i) => v - b.min[i]);
      const edge = Math.max(...size) / (6 * level);
      let out = s.calculateNormals(a.sharp_angle).smoothByNormals().refineToLength(edge)
        .setProperties(3, (o, pos) => { o[0] = pos[0]; o[1] = pos[1]; o[2] = pos[2]; });
      // Smoothing interpolates through the corners, so a box swells into a
      // ball bigger than the box. Fit it back into the original bounds: the
      // sizes the AI chose stay true.
      const nb = out.boundingBox();
      const nsize = nb.max.map((v, i) => v - nb.min[i]);
      const k3 = size.map((v, i) => (nsize[i] > 1e-9 ? v / nsize[i] : 1));
      const c0 = b.min.map((v, i) => (v + b.max[i]) / 2), c1 = nb.min.map((v, i) => (v + nb.max[i]) / 2);
      out = out.translate(c1.map(v => -v)).scale(k3).translate(c0);
      return out;
    });
    if (!solids.length) throw new Error(`"${ctx.refName('of')}" has no solid to smooth`);
    return shapeOf(solids, a.of.surfaces);
  }
});

// round_edges and displace remesh their input: cached by the input's mesh
// and settings (every model_ops call recompiles the whole document).
const DETAIL_CACHE = new Map();
function remember(key, arrays) {
  DETAIL_CACHE.delete(key);
  if (DETAIL_CACHE.size >= 24) DETAIL_CACHE.delete(DETAIL_CACHE.keys().next().value);
  DETAIL_CACHE.set(key, arrays);
  return arrays;
}
function recall(key) {
  const hit = DETAIL_CACHE.get(key);
  if (hit) remember(key, hit);
  return hit;
}
function cachedSolid(k, key, what, make) {
  const hit = recall(key) || remember(key, make());
  return solidFromTriangles(k, hit.positions, hit.indices, what);
}

/** The Minkowski opening of round_edges, on a worker thread (roundWorker.js). */
const ROUND_EDGES_TIMEOUT_MS = 90000;
function roundOnWorker(arrays, radius, segments, concave, element = 'ball') {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./roundWorker.js', import.meta.url), { workerData: { positions: arrays.positions, indices: arrays.indices, radius, segments, concave, element } });
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {});
      fn(value);
    };
    const timer = setTimeout(() => settle(reject, new Error(`took over ${ROUND_EDGES_TIMEOUT_MS / 1000} s: round fewer triangles (lower segments of the inputs, or bevel them instead)`)), ROUND_EDGES_TIMEOUT_MS);
    worker.on('message', (m) => {
      if (m?.type === 'done') settle(resolve, m.result);
      else if (m?.type === 'error') settle(reject, new Error(m.message));
    });
    worker.on('error', err => settle(reject, err));
    worker.on('exit', code => settle(reject, new Error(`the rounding worker stopped (exit code ${code})`)));
  });
}

const ROUND_EDGES_MAX_TRIANGLES = 6000;
const EDGE_SELECTORS = ['all', 'vertical', 'horizontal', 'top', 'bottom', 'sharp'];
const ROUND_EDGES_MAX_SELECTED = 1500;

/**
 * The feature edges of a solid's mesh that a selector picks: edges whose two
 * faces meet at more than `angle` degrees (flat faces split into triangles
 * and the facets of a curved side are not edges), then by direction (Y up):
 * vertical, horizontal, top (a face beside it looks up), bottom, or every
 * sharp edge. Returns [[p, q], ...].
 */
function selectEdges(arrays, mode, angleDeg) {
  const { positions: P, indices: I } = arrays;
  const normal = (t) => {
    const a = I[t * 3] * 3, b = I[t * 3 + 1] * 3, c = I[t * 3 + 2] * 3;
    const n = cross([P[b] - P[a], P[b + 1] - P[a + 1], P[b + 2] - P[a + 2]], [P[c] - P[a], P[c + 1] - P[a + 1], P[c + 2] - P[a + 2]]);
    const l = Math.hypot(n[0], n[1], n[2]) || 1;
    return [n[0] / l, n[1] / l, n[2] / l];
  };
  const faces = new Map();
  const tris = I.length / 3;
  const normals = new Array(tris);
  for (let t = 0; t < tris; t += 1) {
    normals[t] = normal(t);
    for (let e = 0; e < 3; e += 1) {
      const u = I[t * 3 + e], v = I[t * 3 + ((e + 1) % 3)];
      const key = u < v ? `${u},${v}` : `${v},${u}`;
      const list = faces.get(key);
      if (list) list.push(t); else faces.set(key, [t]);
    }
  }
  const cosA = Math.cos((angleDeg * Math.PI) / 180);
  const vertical = Math.cos((20 * Math.PI) / 180);
  const horizontal = Math.sin((20 * Math.PI) / 180);
  const out = [];
  for (const [key, list] of faces) {
    if (list.length !== 2) continue;
    const n1 = normals[list[0]], n2 = normals[list[1]];
    if (dot(n1, n2) > cosA) continue;
    const [u, v] = key.split(',').map(Number);
    const p = [P[u * 3], P[u * 3 + 1], P[u * 3 + 2]], q = [P[v * 3], P[v * 3 + 1], P[v * 3 + 2]];
    const len = Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]) || 1;
    const dy = Math.abs(q[1] - p[1]) / len;
    const keep = mode === 'sharp'
      || (mode === 'vertical' && dy > vertical)
      || (mode === 'horizontal' && dy < horizontal)
      || (mode === 'top' && Math.max(n1[1], n2[1]) > 0.9)
      || (mode === 'bottom' && Math.min(n1[1], n2[1]) < -0.9);
    if (keep) out.push([p, q]);
  }
  return out;
}

/** The region a selective rounding may change: a capsule of `reach` around every chosen edge. */
function edgeMask(k, segments, reach) {
  const ball = k.Manifold.sphere(reach, 8);
  return unionSolids(k, segments.map(([p, q]) => k.Manifold.hull([ball.translate(p), ball.translate(q)])));
}

op('round_edges', {
  family: 'deform', makes: 'shape', place: true,
  summary: 'round the edges of ANY solid (cuts, booleans, extrusions) by radius: it is shrunk by the radius and grown back with a ball. Anything thinner than 2 x radius disappears. edges picks which edges (vertical, top rim...) and within limits it to a helper shape; concave also fills inner corners. For simple shapes prefer the bevel field (box, cylinder, extrude): instant',
  fields: {
    of: req('ref', 'shape id', { kinds: ['shape'] }),
    radius: req('number', 'rounding radius in metres (small: 0.002-0.02)'),
    edges: oneOf(EDGE_SELECTORS, 'all', 'which edges: all = every outer edge; vertical = edges running up (a box\'s corners), horizontal, top = the rims of faces looking up (a tabletop, a lid, hole rims on top), bottom, sharp = every edge sharper than angle'),
    angle: opt('number', 30, 'with edges: only edges whose faces meet at more than this many degrees (curved sides are not edges)'),
    within: opt('ref', null, 'only round inside this helper shape (one corner, the front of a part)', { kinds: ['shape'] }),
    concave: opt('bool', false, 'also round the inner corners (fillets), twice as slow'),
    segments: opt('int', 12, 'segments of the rounding ball'),
    ...PLACE_FIELDS, ...LOOK_FIELDS
  },
  async build(a, k, ctx) {
    if (!(a.radius > 0)) throw new Error('radius must be positive');
    const seg = Math.max(6, Math.min(24, Math.round(a.segments)));
    const sources = solidsOf(a.of);
    if (!sources.length) throw new Error(`"${ctx.refName('of')}" has no solid to round`);
    const solids = [];
    for (const solid of sources) {
      const tris = solid.numTri();
      if (tris > ROUND_EDGES_MAX_TRIANGLES) {
        throw new Error(`"${ctx.refName('of')}" has ${tris} triangles: round_edges takes up to ${ROUND_EDGES_MAX_TRIANGLES} (it is slow on dense meshes). Bevel the box / cylinder / extrude inputs instead, lower their segments, or use smooth`);
      }
      const arrays = solidArrays(solid);
      const before = solid.volume();
      // The chosen edges first: nothing to round is said before a slow rounding.
      let picked = null;
      if (a.edges !== 'all') {
        picked = selectEdges(arrays, a.edges, a.angle);
        if (!picked.length) throw new Error(`"${ctx.refName('of')}" has no ${a.edges} edges sharper than ${a.angle} degrees: lower angle, or pick other edges`);
        if (picked.length > ROUND_EDGES_MAX_SELECTED) throw new Error(`edges "${a.edges}" picks ${picked.length} edges (at most ${ROUND_EDGES_MAX_SELECTED}): raise angle, use within, or fewer segments on the input`);
        ctx.note({ edges_rounded: picked.length });
      }
      // Flat discs round only the edges at right angles to them, so the
      // direction selectors never touch the other edges: vertical = a
      // horizontal disc (exact); horizontal, top, bottom = two upright discs
      // (edges along X, edges along Z). all and sharp round with a ball.
      const elements = a.edges === 'vertical' ? ['disc_y']
        : ['horizontal', 'top', 'bottom'].includes(a.edges) ? ['disc_x', 'disc_z'] : ['ball'];
      const rounded = [];
      for (const element of elements) {
        const key = `round|${fingerprint(arrays)}|${a.radius}|${a.concave}|${seg}|${element}`;
        let hit = recall(key);
        if (!hit) {
          const t0 = Date.now();
          hit = await roundOnWorker(arrays, a.radius, seg, a.concave, element);
          if (!hit.indices.length) throw new Error(`everything in "${ctx.refName('of')}" is thinner than 2 x radius (${2 * a.radius}): use a smaller radius`);
          remember(key, hit);
          ctx.note({ ms_rounding: Date.now() - t0 });
        }
        rounded.push(solidFromTriangles(k, hit.positions, hit.indices, 'the rounded shape'));
      }
      // top / bottom / sharp keep the rounding near the chosen edges only;
      // within keeps it inside the helper shape.
      let mask = picked && ['top', 'bottom', 'sharp'].includes(a.edges) ? edgeMask(k, picked, a.radius * 2) : null;
      if (a.within) {
        const region = unionSolids(k, solidsOf(a.within));
        if (!region) throw new Error('within: the shape has no solid');
        mask = mask ? mask.intersect(region) : region;
      }
      let out;
      if (rounded.length === 1 && !mask) {
        out = rounded[0];
      } else {
        // The solid, minus what any rounding removes (inside the mask), plus
        // what any fills with concave.
        let removed = unionSolids(k, rounded.map(r => solid.subtract(r)));
        let added = a.concave ? unionSolids(k, rounded.map(r => r.subtract(solid))) : null;
        if (mask) {
          removed = removed && removed.intersect(mask);
          added = added && added.intersect(mask);
        }
        out = removed ? solid.subtract(removed) : solid;
        if (added) out = out.add(added);
      }
      if (out.volume() < before * 0.8) ctx.warn(`lost ${Math.round((1 - out.volume() / before) * 100)}% of its volume: parts thinner than 2 x radius (${2 * a.radius} m) were removed or thinned - use a smaller radius`);
      solids.push(out);
    }
    return shapeOf(solids, a.of.surfaces);
  }
});

const DISPLACE_MAX_TRIANGLES = 250000;
op('displace', {
  family: 'deform', makes: 'shape', place: true,
  summary: 'roughen a solid\'s SURFACE: rock, bark, hammered metal, worn stone, lumpy clay. The surface is subdivided finely, then every point moves in or out along its normal by a noise pattern. Keep amount small next to size',
  fields: {
    of: req('ref', 'shape id', { kinds: ['shape'] }),
    amount: req('number', 'how far the surface moves in metres, at most (a rock 0.02-0.1, hammered metal 0.001-0.003)'),
    size: opt('number', null, 'size of the bumps in metres (default: a tenth of the shape)'),
    pattern: oneOf(['noise', 'rock', 'cells', 'streaks'], 'noise', 'noise = smooth lumps; rock = ridges and cracks; cells = a dome per cell (hammered metal, scales, cobbles); streaks = grooves along axis (bark, wood, fibres)'),
    axis: AXIS,
    octaves: opt('int', 4, 'layers of finer detail (1 = smooth large lumps, 6 = gritty)'),
    detail: opt('number', null, 'triangle edge length after subdividing (default size / 6): smaller = finer and heavier'),
    within: opt('ref', null, 'only displace the surface inside this shape (a helper box or sphere: a worn corner, a rough base)', { kinds: ['shape'] }),
    fade: opt('number', null, 'distance over which the effect fades out at the edge of within (default: size)'),
    seed: opt('int', 0, 'another number = another pattern'),
    ...PLACE_FIELDS, ...LOOK_FIELDS
  },
  build(a, k, ctx) {
    if (!(a.amount > 0)) throw new Error('amount must be positive');
    const sources = solidsOf(a.of);
    if (!sources.length) throw new Error(`"${ctx.refName('of')}" has no solid to displace`);
    let region = null;
    if (a.within) {
      const ws = solidsOf(a.within);
      if (!ws.length) throw new Error('within: the shape has no solid');
      if (a.within.field && !a.within.surfaces.length) region = a.within.field;
      else {
        const arr = solidArrays(unionSolids(k, ws));
        region = meshDistanceField(arr.positions, arr.indices);
      }
    }
    const solids = sources.map((solid) => {
      const b = solid.boundingBox();
      const longest = Math.max(...b.max.map((v, i) => v - b.min[i]));
      const size = a.size > 0 ? a.size : longest / 10;
      if (a.amount > size) ctx.warn(`amount ${a.amount} is more than the bump size ${size}: the surface may fold through itself`);
      let edge = a.detail > 0 ? a.detail : size / 6;
      const area = solid.surfaceArea();
      const estimate = area / (0.43 * edge * edge);
      if (estimate > DISPLACE_MAX_TRIANGLES) {
        edge = Math.sqrt(area / (0.43 * DISPLACE_MAX_TRIANGLES));
        ctx.warn(`too fine for this shape: detail raised to ${edge.toFixed(4)} m (${DISPLACE_MAX_TRIANGLES} triangles at most)`);
      }
      const arrays = solidArrays(solid);
      const fade = a.fade > 0 ? a.fade : size;
      const key = `displace|${fingerprint(arrays)}|${a.amount}|${size}|${a.pattern}|${a.axis}|${a.octaves}|${edge}|${a.seed}|${a.within ? ctx.refName('within') + fade : ''}`;
      return cachedSolid(k, key, 'the displaced shape', () => {
        const fine = solidArrays(solid.refineToLength(edge).setProperties(3, (o, pos) => { o[0] = pos[0]; o[1] = pos[1]; o[2] = pos[2]; }));
        const P = fine.positions, I = fine.indices;
        // Area-weighted vertex normals.
        const N = new Float64Array(P.length);
        for (let t = 0; t < I.length; t += 3) {
          const i0 = I[t] * 3, i1 = I[t + 1] * 3, i2 = I[t + 2] * 3;
          const ux = P[i1] - P[i0], uy = P[i1 + 1] - P[i0 + 1], uz = P[i1 + 2] - P[i0 + 2];
          const vx = P[i2] - P[i0], vy = P[i2 + 1] - P[i0 + 1], vz = P[i2 + 2] - P[i0 + 2];
          const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
          for (const i of [i0, i1, i2]) { N[i] += nx; N[i + 1] += ny; N[i + 2] += nz; }
        }
        const octaves = Math.max(1, Math.min(8, Math.round(a.octaves)));
        const along = { x: 0, y: 1, z: 2 }[a.axis];
        const out = new Float64Array(P.length);
        for (let i = 0; i < P.length; i += 3) {
          const x = P[i], y = P[i + 1], z = P[i + 2];
          let w = 1;
          if (region) {
            const d = region.distance(x, y, z);
            w = d <= -fade ? 1 : d >= 0 ? 0 : -d / fade;
            w = w * w * (3 - 2 * w);
          }
          let h = 0;
          if (w > 0) {
            const sx = x / size, sy = y / size, sz = z / size;
            if (a.pattern === 'rock') h = ridged3(sx, sy, sz, octaves, a.seed);
            else if (a.pattern === 'cells') { const c = cells3(sx, sy, sz, a.seed); h = (1 - (1 - c) * (1 - c)) * 2 - 1; }
            else if (a.pattern === 'streaks') {
              const q = [sx * 4, sy * 4, sz * 4];
              q[along] = [sx, sy, sz][along] * 0.25;
              h = -Math.abs(fbm3(q[0], q[1], q[2], octaves, a.seed)) * 2 + 0.5;
            } else h = fbm3(sx, sy, sz, octaves, a.seed);
          }
          const nl = Math.hypot(N[i], N[i + 1], N[i + 2]) || 1;
          const m = a.amount * w * Math.max(-1, Math.min(1, h));
          out[i] = x + (N[i] / nl) * m; out[i + 1] = y + (N[i + 1] / nl) * m; out[i + 2] = z + (N[i + 2] / nl) * m;
        }
        return { positions: out, indices: I };
      });
    });
    return shapeOf(solids, a.of.surfaces);
  }
});

// -- organic --

/** Triangle arrays of a closed solid. */
function solidArrays(solid) {
  const mesh = solid.getMesh();
  const stride = mesh.numProp;
  const count = mesh.vertProperties.length / stride;
  const positions = new Float64Array(count * 3);
  for (let i = 0; i < count; i += 1) {
    positions[i * 3] = mesh.vertProperties[i * stride];
    positions[i * 3 + 1] = mesh.vertProperties[i * stride + 1];
    positions[i * 3 + 2] = mesh.vertProperties[i * stride + 2];
  }
  return { positions, indices: Uint32Array.from(mesh.triVerts) };
}

/** A cheap fingerprint of triangle arrays (FNV-1a over float bits and indices). */
function fingerprint(arrays) {
  let h = 0x811c9dc5;
  const mix = (v) => { h ^= v; h = Math.imul(h, 0x01000193) >>> 0; };
  const bits = new Uint32Array(Float32Array.from(arrays.positions).buffer);
  mix(bits.length); mix(arrays.indices.length);
  for (let i = 0; i < bits.length; i += 1) mix(bits[i]);
  for (let i = 0; i < arrays.indices.length; i += 1) mix(arrays.indices[i]);
  return h.toString(36);
}

// Blends are the slow op (~0.5-2 s): every model_ops call recompiles the whole
// document, so a field mesh whose inputs and settings did not change is reused.
// Blend, sculpt, hand and hair share the cache.
const BLEND_CACHE = new Map();
const BLEND_CACHE_SIZE = 32;

/**
 * Mesh a distance field into one closed solid, cached under `key`. A surface
 * too big for its detail is retried coarser (with a warning, replayed on
 * cache hits). Returns { solid, cell }.
 */
function meshField(k, ctx, { key, makeField, cell, what }) {
  let cached = BLEND_CACHE.get(key);
  if (cached) {
    BLEND_CACHE.delete(key); // refresh its place in the LRU order
  } else {
    const field = makeField();
    const warnings = [...(field.warnings || [])];
    let c = cell;
    let surface;
    for (let attempt = 0; ; attempt += 1) {
      try {
        surface = extractSurface(field, { cell: c, maxCells: 300000, lipschitz: field.lipschitz || 1 });
        break;
      } catch (err) {
        if (attempt >= 3 || !/more than/.test(err.message)) throw err;
        c *= 1.6;
        warnings.push(`${what} was too big for its detail: coarsened to ${c.toFixed(4)} m`);
      }
    }
    if (!surface.indices.length) throw new Error(`${what} is empty (are the inputs thinner than the detail?)`);
    // A plain grid surface carries many tiny triangles on flat stretches;
    // simplifying within a tenth of a cell keeps the shape and drops ~80%.
    const solid = solidFromTriangles(k, surface.positions, surface.indices, what).simplify(c * 0.1);
    cached = { ...solidArrays(solid), cell: c, warnings };
    if (BLEND_CACHE.size >= BLEND_CACHE_SIZE) BLEND_CACHE.delete(BLEND_CACHE.keys().next().value);
  }
  BLEND_CACHE.set(key, cached);
  for (const w of cached.warnings) ctx.warn(w);
  ctx.note?.({ detail: Number(cached.cell.toFixed(4)) });
  return { solid: solidFromTriangles(k, cached.positions, cached.indices, what), cell: cached.cell };
}

/** The grid size for a field mesh: asked for, or `auto`; never finer than longest / 600. */
function detailFor(ctx, longest, asked, auto) {
  const floor = longest / 600;
  if (asked > 0) {
    if (asked < floor) {
      ctx.warn(`detail ${asked} is too fine for a ${longest.toFixed(2)} m shape: used ${floor.toFixed(4)}`);
      return floor;
    }
    return asked;
  }
  return Math.min(0.03, Math.max(0.0008, floor, auto));
}

op('blend', {
  family: 'organic', makes: 'shape', place: true,
  summary: 'melt shapes together like clay into ONE smooth solid: the joins round over `radius` (a body from capsules, spheres, tubes and lofts; limbs flowing into a torso, a muzzle into a head, fingers into a hand). Inputs are any closed solids. carve digs shapes out smoothly (eye sockets, mouth, navel). Blend the big masses; keep thin details (antlers, straps, buttons) as separate parts, or blend them separately with a finer detail',
  fields: {
    of: req('refs', 'shape ids to melt together', { kinds: ['shape'] }),
    radius: opt('number', 0.02, 'how far the blending reaches, metres. About half the thinner joined radius looks natural (an arm of radius 0.04 into a torso: 0.02-0.03); 0 = a plain union'),
    carve: opt('refs', null, 'shape ids dug out smoothly', { kinds: ['shape'] }),
    carve_radius: opt('number', null, 'rounding of the carved edges (default: radius)'),
    detail: opt('number', null, 'surface grid size, metres (default: longest side / 160). Smaller = finer and slower; a part thinner than 2x detail breaks up'),
    ...PLACE_FIELDS, ...LOOK_FIELDS
  },
  build(a, k, ctx) {
    const radius = Math.max(0, a.radius || 0);
    const carveRadius = Math.max(0, a.carve_radius ?? radius);
    const describe = (shape, field, i) => {
      const solid = requireSolid(k, shape, ctx.refName(field, i), field === 'of' ? 'blend' : 'carve');
      const area = solid.surfaceArea();
      return {
        id: ctx.refName(field, i),
        arrays: solidArrays(solid),
        box: solid.boundingBox(),
        // ~ the thickness of the part: 2r for a long tube, 1.33r for a ball.
        thickness: area > 0 ? (4 * solid.volume()) / area : 0,
        field: shape.field && !shape.surfaces.length ? shape.field : null
      };
    };
    const inputs = a.of.map((shape, i) => describe(shape, 'of', i));
    const carves = (a.carve || []).map((shape, i) => describe(shape, 'carve', i));
    let longest = 0;
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (const inp of inputs) {
      for (let c = 0; c < 3; c += 1) { min[c] = Math.min(min[c], inp.box.min[c]); max[c] = Math.max(max[c], inp.box.max[c]); }
    }
    for (let c = 0; c < 3; c += 1) longest = Math.max(longest, max[c] - min[c]);
    const cell = detailFor(ctx, longest, a.detail, Math.max(0.0015, longest / 160));
    for (const inp of inputs) {
      if (inp.thickness < 2 * cell) ctx.warn(`"${inp.id}" (~${inp.thickness.toFixed(3)} m thick) is thinner than 2x detail (${(2 * cell).toFixed(3)} m): it may break up - lower detail or keep it out of the blend`);
    }
    const fieldFor = inp => inp.field || meshDistanceField(inp.arrays.positions, inp.arrays.indices);
    const makeField = () => blendField(inputs.map(fieldFor), radius, carves.map(fieldFor), carveRadius);
    const key = ['blend', radius, carveRadius, cell, ...inputs.map(inp => fingerprint(inp.arrays)), '|', ...carves.map(c => fingerprint(c.arrays))].join(',');
    const { solid } = meshField(k, ctx, { key, makeField, cell, what: 'the blend' });
    // Its own exact field, so a blend can melt into a bigger blend (a hand
    // made fine, then blended into the arm) without a mesh query.
    const b = solid.boundingBox();
    return shapeOf([solid], [], lazyField({ min: b.min, max: b.max }, makeField));
  }
});

/** Centripetal Catmull-Rom through packed vectors; the first 3 numbers (a position) set the spacing. */
function interpolateStations(values, samples, smooth) {
  const n = values.length;
  const dim = values[0].length;
  const out = [];
  const at = i => values[Math.max(0, Math.min(n - 1, i))];
  const dist = (p, q) => Math.max(Math.sqrt(Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2])), 1e-6);
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = at(i - 1), p1 = at(i), p2 = at(i + 1), p3 = at(i + 2);
    for (let s = 0; s < samples; s += 1) {
      const f = s / samples;
      if (!smooth || n < 3) {
        out.push(p1.map((v, c) => v + (p2[c] - v) * f));
        continue;
      }
      const t0 = 0, t1 = dist(p0, p1), t2 = t1 + dist(p1, p2), t3 = t2 + dist(p2, p3);
      const t = t1 + (t2 - t1) * f;
      const point = [];
      for (let c = 0; c < dim; c += 1) {
        const a1 = ((t1 - t) * p0[c] + (t - t0) * p1[c]) / (t1 - t0);
        const a2 = ((t2 - t) * p1[c] + (t - t1) * p2[c]) / (t2 - t1);
        const a3 = ((t3 - t) * p2[c] + (t - t2) * p3[c]) / (t3 - t2);
        const b1 = ((t2 - t) * a1 + (t - t0) * a2) / (t2 - t0);
        const b2 = ((t3 - t) * a2 + (t - t1) * a3) / (t3 - t1);
        point.push(((t2 - t) * b1 + (t - t1) * b2) / (t2 - t1));
      }
      out.push(point);
    }
  }
  out.push(values[n - 1].slice());
  return out;
}

/** A unit outline (fits [-0.5, 0.5]^2) from a profile: its largest loop, resampled counter-clockwise from angle 0. */
function unitOutline(cs, count, ctx) {
  const polys = cs.toPolygons();
  if (!polys.length) throw new Error('the profile is empty');
  const area = poly => poly.reduce((s, p, i) => { const q = poly[(i + 1) % poly.length]; return s + p[0] * q[1] - q[0] * p[1]; }, 0) / 2;
  let loop = polys.reduce((best, p) => (Math.abs(area(p)) > Math.abs(area(best)) ? p : best), polys[0]).map(p => [p[0], p[1]]);
  if (polys.length > 1) ctx.warn('loft uses only the outer outline of the profile (holes and extra loops are ignored)');
  if (area(loop) < 0) loop = loop.reverse();
  const b = cs.bounds();
  const cu = (b.min[0] + b.max[0]) / 2, cv = (b.min[1] + b.max[1]) / 2;
  const su = (b.max[0] - b.min[0]) || 1, sv = (b.max[1] - b.min[1]) || 1;
  loop = loop.map(([u, v]) => [(u - cu) / su, (v - cv) / sv]);
  // Start at the point nearest angle 0 (+u), so every section lines up.
  let start = 0;
  let bestAng = Infinity;
  loop.forEach(([u, v], i) => { const ang = Math.abs(Math.atan2(v, u)); if (ang < bestAng) { bestAng = ang; start = i; } });
  loop = [...loop.slice(start), ...loop.slice(0, start)];
  const lengths = [0];
  for (let i = 1; i <= loop.length; i += 1) {
    const p = loop[i - 1], q = loop[i % loop.length];
    lengths.push(lengths[i - 1] + Math.hypot(q[0] - p[0], q[1] - p[1]));
  }
  const total = lengths[lengths.length - 1];
  const out = [];
  let seg = 0;
  for (let j = 0; j < count; j += 1) {
    const d = (total * j) / count;
    while (seg < loop.length - 1 && lengths[seg + 1] < d) seg += 1;
    const p = loop[seg], q = loop[(seg + 1) % loop.length];
    const f = (d - lengths[seg]) / ((lengths[seg + 1] - lengths[seg]) || 1);
    out.push([p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f]);
  }
  return out;
}

/** Closed ring mesh: side quads between consecutive rings plus a cap at each end. */
function loftSolid(k, rings, startCap, endCap, what) {
  const n = rings[0].length;
  const positions = [];
  for (const ring of rings) for (const p of ring) positions.push(p[0], p[1], p[2]);
  const indices = [];
  for (let i = 0; i < rings.length - 1; i += 1) {
    const a = i * n, b = (i + 1) * n;
    for (let j = 0; j < n; j += 1) {
      const s = j, e = (j + 1) % n;
      indices.push(a + s, b + s, b + e, a + s, b + e, a + e);
    }
  }
  const last = (rings.length - 1) * n;
  for (const [x, y, z] of startCap) indices.push(x, y, z);
  for (const [x, y, z] of endCap) indices.push(last + x, last + z, last + y);
  return solidFromTriangles(k, positions, Uint32Array.from(indices), what);
}

op('loft', {
  family: 'organic', makes: 'shape', place: true,
  summary: 'a smooth skin through a stack of cross-sections, in order (torsos, necks, bottles, boots, bell sleeves, skirts, robes, horns). Each section is an oval of size [w, d] (or radius) centred at `at`; square rounds it toward a box. Sections lie perpendicular to the line through their centres, so a bent stack makes a bent limb; axis "y" keeps them flat (a skirt). w runs horizontally; d is front-to-back for an upright loft, up-down for a sideways one. hollow makes a thin open shell: cloth',
  fields: {
    sections: req('sections', 'the cross-sections, in order along the shape'),
    axis: oneOf(['path', 'x', 'y', 'z'], 'path', 'sections perpendicular to the line through their centres (path), or lying flat across a world axis'),
    profile: opt('ref', null, 'a profile used as every section\'s outline instead of an oval (scaled to each size)', { kinds: ['profile'] }),
    smooth: opt('bool', true, 'curve through the sections (false = straight between them)'),
    hollow: opt('number', 0, 'wall thickness: a thin shell, open at the ends named by `open` (sleeves, skirts, robes, cups, boots)'),
    open: oneOf(['both', 'start', 'end'], 'both', 'with hollow: which ends are open'),
    segments: opt('int', 32, 'points around each section'),
    samples: opt('int', 6, 'in-between sections per gap when smooth'),
    ...PLACE_FIELDS, ...LOOK_FIELDS
  },
  build(a, k, ctx) {
    const n = Math.max(6, Math.min(256, a.segments));
    const outline = a.profile ? unitOutline(a.profile, n, ctx) : null;
    const stations = interpolateStations(
      a.sections.map(sec => [...sec.at, sec.size[0], sec.size[1], sec.square, sec.rotate]),
      Math.max(1, Math.min(32, a.samples)),
      a.smooth
    );
    const centers = stations.map(st => st.slice(0, 3));
    for (let i = 1; i < centers.length; i += 1) {
      if (length(sub(centers[i], centers[i - 1])) < 1e-9) throw new Error('two sections share the same centre: give each its own `at`');
    }
    let frames;
    if (a.axis === 'path') {
      frames = pathFrames(centers, false);
    } else {
      const t = AXES[a.axis];
      const nrm = a.axis === 'y' ? [0, 0, 1] : [0, 1, 0];
      const b = cross(t, nrm);
      frames = centers.map(p => ({ p, t, n: nrm, b }));
    }
    // 2-D outline of one station, counter-clockwise in (u = along b, v = along n).
    const shape2d = (st, inset) => {
      const w = Math.max(1e-4, st[3] - 2 * inset), d = Math.max(1e-4, st[4] - 2 * inset);
      const sq = Math.max(0, Math.min(1, st[5]));
      const rot = st[6] * Math.PI / 180;
      const pts = [];
      for (let j = 0; j < n; j += 1) {
        let u, v;
        if (outline) {
          [u, v] = outline[j];
        } else {
          const ang = (2 * Math.PI * j) / n;
          const e = 2 / (2 + 8 * sq); // superellipse: square 0 = oval, 1 = rounded box
          const c = Math.cos(ang), s2 = Math.sin(ang);
          u = 0.5 * Math.sign(c) * Math.abs(c) ** e;
          v = 0.5 * Math.sign(s2) * Math.abs(s2) ** e;
        }
        u *= w; v *= d;
        pts.push([u * Math.cos(rot) - v * Math.sin(rot), u * Math.sin(rot) + v * Math.cos(rot)]);
      }
      return pts;
    };
    const ringsOf = (inset, shift = {}) => stations.map((st, i) => {
      const f = frames[i];
      let p = f.p;
      if (i === 0 && shift.start) p = add(p, f.t.map(x => x * shift.start));
      if (i === stations.length - 1 && shift.end) p = add(p, f.t.map(x => x * shift.end));
      return shape2d(st, inset).map(([u, v]) => add(p, add(f.b.map(x => x * u), f.n.map(x => x * v))));
    });
    const capOf = (st, inset) => k.triangulate([shape2d(st, inset)]).map(tri => [tri[0], tri[1], tri[2]]);
    const first = stations[0], lastSt = stations[stations.length - 1];
    const outer = loftSolid(k, ringsOf(0), capOf(first, 0), capOf(lastSt, 0), 'the loft');
    if (!(a.hollow > 0)) return shapeOf([outer]);
    // Shell = outer minus an inner loft inset by the wall: pushed past the open
    // ends (so they cut through), pulled back by the wall at a closed end.
    const wall = a.hollow;
    const openStart = a.open === 'both' || a.open === 'start';
    const openEnd = a.open === 'both' || a.open === 'end';
    const inner = loftSolid(
      k,
      ringsOf(wall, { start: openStart ? -2 * wall - 1e-3 : wall, end: openEnd ? 2 * wall + 1e-3 : -wall }),
      capOf(first, wall), capOf(lastSt, wall), 'the inside of the loft'
    );
    const shell = outer.subtract(inner);
    if (shell.isEmpty()) throw new Error('hollow is thicker than the sections: nothing is left');
    return shapeOf([shell]);
  }
});

// -- characters --

// The two world coordinates a view shows (screen right, screen up): front / back
// [x, y], left / right [z, y], top / bottom [x, z]. The third is the depth.
export const VIEW_PLANES = { front: [0, 1], back: [0, 1], left: [2, 1], right: [2, 1], top: [0, 2], bottom: [0, 2] };

/** Points along a polyline about every `step` (the ends kept). */
function resample(points, step) {
  if (points.length < 2) return points.map(p => p.slice());
  const out = [points[0].slice()];
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1], b = points[i];
    const d = Math.hypot(...a.map((v, c) => b[c] - v));
    const n = Math.max(1, Math.ceil(d / step));
    for (let j = 1; j <= n; j += 1) out.push(a.map((v, c) => v + ((b[c] - v) * j) / n));
  }
  return out;
}

const clamp01 = v => Math.max(0, Math.min(1, v));
const meanOf = list => list.reduce((acc, p) => acc.map((v, c) => v + p[c] / list.length), [0, 0, 0]);

/**
 * Sculpt strokes -> field brushes: every stroke point is projected onto the
 * surface along the view (2-D points) or pulled onto it (3-D points), then the
 * brush is built around those surface points and their normals.
 */
function strokeBrushes(base, strokes, view, box, cell) {
  const basis = VIEW_BASES[view];
  const [ui, vi] = VIEW_PLANES[view];
  const di = 3 - ui - vi;
  const sign = basis.toward[di] > 0 ? 1 : -1;
  const longest = Math.max(...box.max.map((v, i) => v - box.min[i]));
  const margin = 0.05 * longest + 4 * cell;
  const start = sign > 0 ? box.max[di] + margin : box.min[di] - margin;
  const dir = [0, 0, 0];
  dir[di] = -sign;
  const maxT = box.max[di] - box.min[di] + 2 * margin;
  const h = cell * 0.5;
  const brushes = [];
  const warnings = [];
  strokes.forEach((st, si) => {
    const r = st.radius;
    if (!(r > 0)) throw new Error(`stroke ${si + 1}: radius must be positive`);
    const is3d = st.points[0].length === 3;
    let ctrl = st.points;
    if (st.smooth && ctrl.length >= 3) ctrl = smoothCurve(ctrl, { closed: false, samples: 6 });
    const samples = resample(ctrl, Math.max(cell, r * 0.4));
    const pts = [], nrm = [], along = [];
    let missed = 0;
    samples.forEach((q, j) => {
      let S;
      if (is3d) S = closestSurfacePoint(base, q, h);
      else {
        const o = [0, 0, 0];
        o[ui] = q[0]; o[vi] = q[1]; o[di] = start;
        const hit = traceRay(base, o, dir, maxT, cell * 0.05);
        if (hit.hit) S = hit.point;
        else if (hit.distance < r) S = closestSurfacePoint(base, hit.point, h);
        else { missed += 1; return; }
      }
      const n = fieldNormal(base, S, h);
      if (!n) { missed += 1; return; }
      pts.push(S); nrm.push(n); along.push(samples.length > 1 ? j / (samples.length - 1) : 0.5);
    });
    if (missed) warnings.push(`stroke ${si + 1} (${st.brush}): ${missed} of ${samples.length} points miss the shape seen from the ${view} and were skipped - check them against the compare_to_reference grid`);
    if (!pts.length) return;
    const radii = along.map(u => (st.taper && pts.length > 1 ? r * (0.25 + 0.75 * Math.sin(Math.PI * u)) : r));
    if (st.brush === 'add' || st.brush === 'carve') {
      // A tube of the brush radius, sunk so it rises `amount` above the surface
      // (add), or held above it so it digs `amount` deep (carve).
      const amount = st.amount ?? r * 0.5;
      const out = st.brush === 'add' ? -1 : 1;
      const centres = pts.map((p, j) => add(p, nrm[j].map(x => x * out * (radii[j] - (amount * radii[j]) / r))));
      brushes.push({ type: st.brush, tool: sdfStroke(centres, radii), k: r * (st.brush === 'add' ? 0.5 : 0.35) });
    } else {
      const area = sdfStroke(pts, radii);
      if (st.brush === 'inflate') brushes.push({ type: 'inflate', area, radius: r, amount: st.amount ?? r * 0.3 });
      else if (st.brush === 'smooth') brushes.push({ type: 'smooth', area, radius: r, strength: clamp01(st.strength ?? 0.6) });
      else {
        const P = meanOf(pts);
        const N = normalize(meanOf(nrm));
        const spread = Math.max(...pts.map(p => Math.abs(dot(sub(p, P), N))));
        brushes.push({ type: 'flatten', area, radius: r, strength: clamp01(st.strength ?? 1), plane: [...P, ...N], spread });
      }
    }
  });
  if (!brushes.length) throw new Error(`no stroke touches the shape seen from the ${view} (check the points against the compare_to_reference grid)`);
  return { brushes, warnings };
}

op('sculpt', {
  family: 'character', makes: 'shape', place: true,
  summary: 'brush strokes on a shape, like clay: add raises a ridge (one point: a bump), carve digs a groove (one point: a dent), inflate swells an area (negative amount: deflates), flatten planes it, smooth softens it. A stroke is DRAWN IN A VIEW: its points are the two world coordinates that view shows ([x, y] front/back, [z, y] left/right, [x, z] top/bottom) - read them off the grid of compare_to_reference - and are projected onto the surface from that side, so depth is never needed. For faces (mouth line, lips, eyelid creases, brows, nostrils, cheekbones), muscles, knuckles, cloth folds, cracks, strands in a hair mass. Strokes apply in order; the result is one smooth solid. Sculpt the shape that is the part (a body blend, a head): sculpting it again replaces nothing - add strokes to the same op',
  fields: {
    of: req('ref', 'the shape to sculpt (any closed solid: a blend, a head, a loft)', { kinds: ['shape'] }),
    view: oneOf(PROFILE_VIEWS, 'front', 'the side the strokes are drawn from (they land on the surface facing it)'),
    strokes: req('strokes', 'the brush strokes, in order'),
    detail: opt('number', null, 'surface grid size, metres (default: from the smallest brush radius). Smaller = finer and slower'),
    ...PLACE_FIELDS, ...LOOK_FIELDS
  },
  build(a, k, ctx) {
    const solid = requireSolid(k, a.of, ctx.refName('of'), 'sculpt');
    const arrays = solidArrays(solid);
    const box = solid.boundingBox();
    const longest = Math.max(...box.max.map((v, i) => v - box.min[i]));
    const minR = Math.min(...a.strokes.map(st => st.radius));
    if (!(minR > 0)) throw new Error('every stroke needs a positive radius');
    const cell = detailFor(ctx, longest, a.detail, Math.min(longest / 160, minR / 1.6));
    if (minR < 1.5 * cell) ctx.warn(`a stroke radius of ${minR} is under 1.5x the detail (${cell.toFixed(4)} m): it may barely show - widen the stroke or lower detail`);
    const baseField = a.of.field && !a.of.surfaces.length ? a.of.field : null;
    const makeField = () => {
      const base = baseField || meshDistanceField(arrays.positions, arrays.indices);
      const { brushes, warnings } = strokeBrushes(base, a.strokes, a.view, box, cell);
      return { ...sculptField(base, brushes), warnings };
    };
    const key = ['sculpt', a.view, cell, fingerprint(arrays), JSON.stringify(a.strokes)].join(',');
    const { solid: out } = meshField(k, ctx, { key, makeField, cell, what: 'the sculpt' });
    const b = out.boundingBox();
    return shapeOf([out], [], lazyField({ min: b.min, max: b.max }, makeField));
  }
});

op('hand', {
  family: 'character', makes: 'shape', place: true,
  summary: 'a whole hand - palm, jointed fingers and an opposable thumb - as one smooth solid, the WRIST at the origin (at = the wrist point). pose sets the gesture; curl, spread and thumb fine-tune it; direction and palm turn it (fingers on a knee: direction [0, -0.6, 1], palm [0, -1, 0]). Model the left hand (+X side) and mirror x for the right. Keep it a separate part overlapping the forearm (a sleeve or bracer hides the join): a coarse body blend would melt the fingers',
  fields: {
    side: oneOf(['left', 'right'], 'left', 'the character\'s own side (decides where the thumb is)'),
    pose: oneOf(Object.keys(HAND_POSES), 'relaxed', 'the gesture: relaxed, open, flat, fist, point, grip (round a handle) or rest (lying on a knee or a table)'),
    length: opt('number', 0.19, 'wrist to the tip of the middle finger (an adult ~0.19 m)'),
    width: opt('number', null, 'across the knuckles (default 0.45 x length)'),
    thickness: opt('number', null, 'palm thickness (default 0.33 x width)'),
    fingers: opt('int', 4, 'fingers besides the thumb (3 for a cartoon hand)'),
    curl: opt('numbers', null, 'bend 0 (straight) .. 1 (fist): one number, or [thumb, index, middle, ring, little]; overrides the pose'),
    spread: opt('number', null, 'degrees between neighbouring fingers; overrides the pose'),
    thumb: opt('number', null, 'thumb opening 0 (along the palm) .. 1 (wide open); overrides the pose'),
    direction: opt('vec3', [0, -1, 0], 'where the fingers point (default down: a hanging arm)'),
    palm: opt('vec3', null, 'the way the palm faces (default toward the body: -x for a left hand)'),
    finger_radius: opt('number', null, 'finger thickness (default from the width): larger for chunky, stylised hands'),
    detail: opt('number', null, 'surface grid size (default from the finger radius)'),
    ...PLACE_FIELDS, ...LOOK_FIELDS
  },
  build(a, k, ctx) {
    const pose = HAND_POSES[a.pose] || HAND_POSES.relaxed;
    if (!(a.length > 0)) throw new Error('length must be positive');
    const width = a.width > 0 ? a.width : a.length * 0.45;
    const params = {
      side: a.side, direction: a.direction, palm: a.palm || (a.side === 'right' ? [1, 0, 0] : [-1, 0, 0]),
      length: a.length, width, thickness: a.thickness > 0 ? a.thickness : width * 0.33, fingers: a.fingers,
      curl: a.curl ?? pose.curl, spread: a.spread ?? pose.spread, thumb: a.thumb ?? pose.thumb, fingerRadius: a.finger_radius
    };
    const hand = handFields(params);
    const cell = detailFor(ctx, a.length * 1.2, a.detail, hand.cell);
    const makeField = () => blendField(hand.fields, hand.radius);
    const { solid } = meshField(k, ctx, { key: ['hand', cell, JSON.stringify(params)].join(','), makeField, cell, what: 'the hand' });
    const b = solid.boundingBox();
    return shapeOf([solid], [], lazyField({ min: b.min, max: b.max }, makeField));
  }
});

const EYE_DEFAULTS = { white: [0.95, 0.94, 0.91], iris: [0.29, 0.42, 0.54], pupil: [0.05, 0.05, 0.06], lid: [0.79, 0.6, 0.48] };

op('eye', {
  family: 'character', makes: 'shape', place: true,
  summary: 'an eyeball with iris, pupil and eyelids, centred on the origin and looking toward +Z (look turns it). Each piece is its own coloured part: <id>_white, <id>_iris, <id>_pupil, <id>_lids. Sink it into the head (or into a carved socket) so only the front shows between the lids; model the left eye (+X) and mirror x. Use it for every character with visible eyes',
  fields: {
    radius: req('number', 'eyeball radius (a human ~0.012 m; stylised and creature eyes bigger)'),
    look: opt('vec3', [0, 0, 1], 'gaze direction'),
    iris: opt('number', 0.5, 'iris radius / eyeball radius (big for cartoon eyes)'),
    pupil: opt('number', 0.45, 'pupil radius / iris radius'),
    open: opt('number', 0.7, 'lid opening 0 (closed) .. 1 (wide)'),
    lids: opt('bool', true, 'add eyelids'),
    lid_thickness: opt('number', null, 'eyelid thickness (default 0.14 x radius)'),
    tilt: opt('number', 0, 'slant of the opening, degrees (positive: outer corner up, for the +X eye)'),
    iris_color: opt('color', null, 'iris colour (default blue-grey)'),
    pupil_color: opt('color', null, 'pupil colour (default near black)'),
    lid_color: opt('color', null, 'eyelid colour: the skin colour'),
    segments: opt('int', 32, 'smoothness'),
    ...PLACE_FIELDS, ...LOOK_FIELDS
  },
  build(a, k) {
    const r = a.radius;
    if (!(r > 0)) throw new Error('radius must be positive');
    const seg = Math.max(12, a.segments);
    const irisF = Math.max(0.05, Math.min(0.95, a.iris));
    const pupilF = Math.max(0.05, Math.min(0.95, a.pupil));
    const cap = (rr, frac) => k.Manifold.sphere(rr, seg).trimByPlane([0, 0, 1], rr * Math.cos(Math.asin(frac)));
    const pieces = [
      { suffix: 'white', solids: [k.Manifold.sphere(r, seg)], color: a.color || EYE_DEFAULTS.white },
      { suffix: 'iris', solids: [cap(r * 1.012, irisF)], color: a.iris_color || EYE_DEFAULTS.iris },
      { suffix: 'pupil', solids: [cap(r * 1.022, irisF * pupilF)], color: a.pupil_color || EYE_DEFAULTS.pupil }
    ];
    if (a.lids) {
      const t = a.lid_thickness > 0 ? a.lid_thickness : r * 0.14;
      const inner = r * 1.03;
      const shell = k.Manifold.sphere(inner + t, seg).subtract(k.Manifold.sphere(inner, seg));
      const open = clamp01(a.open);
      const up = (6 + 46 * open) * Math.PI / 180, lo = (4 + 34 * open) * Math.PI / 180;
      // Each lid: the shell above (below) a plane through the centre tilted
      // to the opening angle, and only the front of it.
      const upper = shell.trimByPlane([0, Math.cos(up), -Math.sin(up)], 0).trimByPlane([0, 0, 1], -0.25 * r);
      const lower = shell.trimByPlane([0, -Math.cos(lo), -Math.sin(lo)], 0).trimByPlane([0, 0, 1], -0.25 * r);
      const lids = [upper, lower].filter(x => !x.isEmpty()).map(x => (a.tilt ? x.rotate([0, 0, a.tilt]) : x));
      if (lids.length) pieces.push({ suffix: 'lids', solids: lids, color: a.lid_color || EYE_DEFAULTS.lid });
    }
    const zA = normalize(a.look, [0, 0, 1]);
    let xA = cross([0, 1, 0], zA);
    xA = length(xA) < 1e-6 ? [1, 0, 0] : normalize(xA);
    const m = basisMatrix(xA, cross(zA, xA), zA);
    const oriented = pieces.map(pc => ({ ...pc, solids: pc.solids.map(s => s.transform(m)) }));
    return shapeOf([unionSolids(k, oriented.flatMap(pc => pc.solids))], [], sdfSphere(r), oriented);
  }
});

op('hair', {
  family: 'character', makes: 'shape', place: true,
  summary: 'a head of hair made of locks: flat tapered strands grow from the skull (an ellipsoid at center with radius), flow away from the parting, hug the head, then fall; the face (toward +Z) stays clear unless fringe. One smooth solid. Long, short, wavy, with bangs; several hair ops with different settings make layered styles (a short top + long back). Give avoid the neck, shoulders and body so long hair rests on them',
  fields: {
    center: req('vec3', 'centre of the skull'),
    radius: req('scale', 'skull radius, or [x, y, z] radii (the cranium, not the jaw)'),
    length: req('numbers', 'lock length in metres: one number, or [front, sides, back]'),
    count: opt('int', 44, 'number of locks (more = finer strands; 20-90)'),
    width: opt('number', null, 'lock width at the root (default 0.42 x radius): wide locks overlap into a mass with grooves; narrow ones read as strands'),
    thickness: opt('number', 0.38, 'lock thickness / width: 1 = round, 0.3 = flat ribbons'),
    taper: opt('number', 0.35, 'width at the tip / at the root (small = pointed tips)'),
    part: oneOf(['center', 'side', 'none'], 'center', 'parting: center, side, or none (combed back from the crown)'),
    fringe: opt('number', 0, 'bang length over the forehead (0 = the locks sweep away from the face)'),
    hairline: opt('number', 0.45, 'forehead hairline height, as a fraction of the skull radius above its centre (lower = less forehead)'),
    volume: opt('number', null, 'gap between scalp and locks (default 0.06 x radius): fuller hair'),
    wave: opt('number', 0, 'side-to-side wave amplitude, metres (0 = straight; ~0.3 x width = wavy, more = curly). All locks wave together, like real wavy hair'),
    waves: opt('number', 3, 'waves along the back length'),
    spread: opt('number', 0.3, 'how far the ends fan out below the head (0..1; above 0.5 the ends separate into loose, messy strands)'),
    flip: opt('number', 0, 'the ends curl outward (+) or inward (-), metres'),
    avoid: opt('refs', null, 'shapes the locks stay outside of (neck, shoulders, body)', { kinds: ['shape'] }),
    cap: opt('bool', true, 'a smooth shell over the scalp under the locks'),
    merge: opt('number', null, 'how much neighbouring locks melt together (default 0.12 x width = separate, readable locks; leave it unset for strands - 0.2 x width and more melts them into one lumpy mass)'),
    seed: opt('int', 1, 'another number = a different random arrangement'),
    detail: opt('number', null, 'surface grid size (default from the lock thickness)'),
    ...PLACE_FIELDS, ...LOOK_FIELDS
  },
  build(a, k, ctx) {
    const R = Array.isArray(a.radius) ? a.radius : [a.radius, a.radius, a.radius];
    if (R.some(v => !(v > 0))) throw new Error('radius must be positive');
    const rMean = (R[0] + R[1] + R[2]) / 3;
    const given = Array.isArray(a.length) ? a.length : [a.length];
    const lengths = given.length === 1 ? [given[0], given[0], given[0]]
      : given.length === 2 ? [given[0], (given[0] + given[1]) / 2, given[1]] : given.slice(0, 3);
    if (lengths.some(v => !(v >= 0)) || !lengths.some(v => v > 0)) throw new Error('length must be positive');
    const width = a.width > 0 ? a.width : rMean * 0.42;
    const thickness = Math.max(0.1, Math.min(1, a.thickness));
    const params = {
      center: a.center, radii: R, lengths, count: Math.max(4, Math.min(240, Math.round(a.count))), width, thickness,
      taper: Math.max(0.02, Math.min(1, a.taper)), part: a.part, fringe: Math.max(0, a.fringe || 0),
      hairline: Math.max(-0.6, Math.min(0.95, a.hairline)), volume: a.volume > 0 ? a.volume : rMean * 0.06,
      wave: Math.max(0, a.wave || 0), waves: a.waves, spread: clamp01(a.spread), flip: a.flip || 0, seed: a.seed, cap: a.cap
    };
    const avoidSolids = (a.avoid || []).map((sh, i) => ({ shape: sh, solid: requireSolid(k, sh, ctx.refName('avoid', i), 'avoid') }));
    const avoidArrays = avoidSolids.map(x => solidArrays(x.solid));
    const merge = a.merge ?? width * 0.12;
    const longest = Math.max(2 * Math.max(...R) + 2 * width, Math.max(...lengths) + 2 * R[1]);
    const cell = detailFor(ctx, longest, a.detail, Math.max(0.0008, (width * thickness) / 3.3));
    const makeField = () => {
      const avoid = avoidSolids.map((x, i) => (x.shape.field && !x.shape.surfaces.length ? x.shape.field : meshDistanceField(avoidArrays[i].positions, avoidArrays[i].indices)));
      const hair = hairFields({ ...params, avoid, minThickness: 2.2 * cell });
      if (!hair.groups.length) throw new Error('no lock found room on the scalp: lower hairline or lengthen the hair');
      const locks = sdfForest(hair.groups, merge);
      const field = hair.cap ? blendField([locks, hair.cap], merge) : locks;
      // The cap's hairline edge bends the field a little: skip blocks more carefully.
      return { ...field, lipschitz: 1.5 };
    };
    const key = ['hair', cell, merge, JSON.stringify(params), ...avoidArrays.map(fingerprint)].join(',');
    const { solid } = meshField(k, ctx, { key, makeField, cell, what: 'the hair' });
    const b = solid.boundingBox();
    return shapeOf([solid], [], lazyField({ min: b.min, max: b.max }, makeField));
  }
});

op('look', {
  family: 'look', makes: 'look',
  summary: 'the lighting the model is shown in: a sky preset with its sun, plus exposure, fog and the ground. One per model (if there are several, the last one in the list counts). Without one, renders use "studio"',
  fields: {
    sky: oneOf(SKY_NAMES, 'studio', `the light: ${SKY_NAMES.map(n => `${n} = ${SKIES[n].desc}`).join('; ')}`),
    sun_azimuth: opt('number', null, 'where the sun (key light) comes from, degrees: 0 = from the front (+Z), 90 = from the model\'s left (+X), -90 = from its right, 180 = from behind (default: the preset\'s)'),
    sun_elevation: opt('number', null, 'sun height above the horizon, degrees: low = long shadows and warm rim light, high = short shadows'),
    sun_color: opt('color', null, 'sun colour (default: the preset\'s)'),
    sun_strength: opt('number', 1, 'multiplies the preset\'s sun'),
    sky_strength: opt('number', 1, 'multiplies the light from the sky, which fills the shadows'),
    softness: opt('number', null, 'shadow edges: 0 = crisp, 1 = very soft (default: the preset\'s)'),
    exposure: opt('number', 0, 'brightness in stops: +1 = twice as bright, -1 = half'),
    fog: opt('number', null, 'haze 0..1 that grows with distance (depth for large scenes; default: the preset\'s)'),
    fog_color: opt('color', null, 'haze colour (default: the horizon)'),
    ground: opt('bool', true, 'show the ground (y = 0) the model stands on and casts its shadow on'),
    ground_color: opt('color', null, 'ground colour (default: the preset\'s)'),
    background: opt('color', null, 'a plain background colour instead of the sky (the lighting stays the preset\'s)')
  },
  build(a) {
    return { kind: 'look', settings: a };
  }
});

op('material', {
  family: 'material', makes: 'material',
  summary: 'a named material: a preset with your colour, size, wear... Parts use it with "material": "<this id>". Several parts can share it',
  fields: {
    preset: oneOf(MATERIAL_NAMES, 'plain', `what it starts from: ${MATERIAL_NAMES.map(n => `${n} = ${MATERIALS[n].desc}`).join('; ')}`),
    color: opt('color', null, 'main colour (default: the preset\'s; a part\'s own color tints it again)'),
    accent: opt('color', null, 'second colour: grain, gaps, mortar, rust, bare metal under paint (default: the preset\'s, or a darker shade of color)'),
    roughness: opt('number', null, 'roughness 0..1 (default: the preset\'s)'),
    metallic: opt('number', null, 'metalness 0..1 (default: the preset\'s)'),
    scale: opt('number', null, 'metres one texture repeat covers: bigger = bigger bricks, boards, grain (default: the preset\'s - see its description)'),
    wear: opt('number', null, '0..1: chipped paint, rust, stains, grime in the cavities (default: the preset\'s)'),
    bump: opt('number', 1, 'relief strength: 0 = flat, 2 = twice as deep'),
    rotate: opt('number', 0, '90 turns the pattern a quarter turn (wood grain or boards running up instead of across)'),
    emissive: opt('color', null, 'glow colour: the part gives off light (glowing preset: its colour)'),
    emissive_strength: opt('number', null, 'glow brightness (default 1; 2-4 = a bright lamp that outshines the light around it)'),
    resolution: opt('int', 1024, 'texture size in pixels: 512, 1024 or 2048 (2048 only when the user asks for it)'),
    seed: opt('int', 0, 'another number = another variation of the same pattern')
  },
  build(a) {
    return { kind: 'material', settings: a };
  }
});

// -- Blender scripts --
// The script op's Blender runs go through the backend (modeling/scriptRoute.js:
// the user's setting, loopback, approval, the disk cache); the MCP layer hands
// the way there in with setScriptRunner. Results are also kept here, so a
// model_ops call that does not touch a script does not ask for it again.
let scriptRunner = null;
/** ({code, params, paramNames, inputs}) => the worker's result ({ok, groups, log...} or {ok: false, error, line, log}). */
export function setScriptRunner(fn) {
  scriptRunner = typeof fn === 'function' ? fn : null;
}
const SCRIPT_RESULTS = new Map();
const SCRIPT_RESULTS_MAX = 12;
const scriptPieceName = name => String(name || 'object').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'object';

/** The params a script mentions (P["W"], P.W): only those key its result. */
function scriptParams(code, params) {
  const out = {};
  for (const [name, value] of Object.entries(params || {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (new RegExp(`(^|[^A-Za-z0-9_])${name.replace(/[^A-Za-z0-9_]/g, '\\$&')}($|[^A-Za-z0-9_])`).test(code)) out[name] = value;
  }
  return out;
}

const b64 = typed => Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength).toString('base64');

/**
 * A shape sent into a script's scene (its `inputs`): one welded mesh - our
 * solids share their vertices, and subdivision would tear a split mesh - with
 * the name of its material, so an object that keeps it comes back with it.
 */
function scriptInput(name, shape, look) {
  const meshes = [...solidsOf(shape).map(solidArrays), ...(shape.surfaces || [])];
  let nv = 0, ni = 0;
  for (const m of meshes) { nv += m.positions.length; ni += m.indices.length; }
  if (!ni) throw new Error(`input "${name}" is empty`);
  const positions = new Float32Array(nv);
  const indices = new Uint32Array(ni);
  let vo = 0, io = 0;
  for (const m of meshes) {
    positions.set(m.positions, vo);
    for (let i = 0; i < m.indices.length; i += 1) indices[io + i] = m.indices[i] + vo / 3;
    vo += m.positions.length;
    io += m.indices.length;
  }
  const material = look && (look.material || look.color)
    ? { name: look.material?.name || null, color: look.color || null, roughness: look.roughness ?? null, metallic: look.metallic ?? null }
    : null;
  return { name, positions_b64: b64(positions), indices_b64: b64(indices), material };
}

async function scriptResult(code, params, paramNames, inputs = []) {
  const key = crypto.createHash('sha256').update(JSON.stringify([code, params, inputs])).digest('hex');
  const hit = SCRIPT_RESULTS.get(key);
  if (hit) {
    SCRIPT_RESULTS.delete(key);
    SCRIPT_RESULTS.set(key, hit);
    return hit;
  }
  if (!scriptRunner) throw new Error('Blender scripts are not available here');
  const result = await scriptRunner({ code, params, paramNames, inputs });
  if (result?.ok) {
    result.decoded = (result.groups || []).map((g) => {
      const pos = Buffer.from(g.positions_b64 || '', 'base64');
      const ind = Buffer.from(g.indices_b64 || '', 'base64');
      // Copies: a Buffer's offset into its pool need not be 4-byte aligned.
      const positions = Float64Array.from(new Float32Array(pos.buffer.slice(pos.byteOffset, pos.byteOffset + pos.byteLength)));
      const indices = new Uint32Array(ind.buffer.slice(ind.byteOffset, ind.byteOffset + ind.byteLength));
      return { ...g, positions, indices, positions_b64: undefined, indices_b64: undefined };
    });
    result.groups = undefined;
  }
  // Only successes are kept here. A failure may depend on what this process
  // cannot see (the user's triangle limit, a later setting): the backend
  // remembers failures by all of it and answers again from its disk cache.
  if (result?.ok) {
    SCRIPT_RESULTS.set(key, result);
    if (SCRIPT_RESULTS.size > SCRIPT_RESULTS_MAX) SCRIPT_RESULTS.delete(SCRIPT_RESULTS.keys().next().value);
  }
  return result;
}

op('script', {
  family: 'script', makes: 'shape', place: true,
  summary: 'run Blender Python (bpy) in an empty scene; every visible mesh object it leaves (modifiers applied, curves with depth meshed) becomes one part, named <op id>_<object name>, coloured by its material',
  fields: {
    code: req('string', 'the Python code. Blender axes: Z is UP, the front faces -Y (converted to this model\'s axes). The model\'s params are P["NAME"]. Objects named "_..." and hidden ones are helpers, not parts. Material named after a preset or a material op = that textured material; any other = its colour, roughness, metalness'),
    inputs: opt('refs', null, 'shape ids put in the scene FIRST, as objects named after their ids with their material (bpy.data.objects["body"]): subdivide them, add modifiers, edit them with bmesh. They are used up: what the script leaves visible becomes the parts', { kinds: ['shape'] }),
    ...PLACE_FIELDS, ...LOOK_FIELDS
  },
  async build(a, k, ctx) {
    const code = String(a.code || '');
    if (!code.trim()) throw new Error('code is empty');
    const inputs = (a.inputs || []).map((shape, i) => {
      const id = ctx.refName('inputs', i);
      return scriptInput(id, shape, ctx.lookOf(id));
    });
    const result = await scriptResult(code, scriptParams(code, ctx.params), Object.keys(ctx.params || {}), inputs);
    if (!result?.ok) {
      if (result?.log) ctx.note({ log: result.log });
      throw new Error(`the script failed: ${result?.error || 'no result'}`);
    }
    const pieces = [];
    const objects = [];
    const used = new Set();
    for (const g of result.decoded) {
      let suffix = scriptPieceName(g.name);
      for (let i = 2; used.has(suffix); i += 1) suffix = `${scriptPieceName(g.name)}_${i}`;
      used.add(suffix);
      let solid = null;
      try {
        solid = solidFromTriangles(k, g.positions, g.indices, `object "${g.name}"`);
      } catch {
        solid = null;
      }
      const piece = { suffix, object: g.object, solids: solid ? [solid] : [], surfaces: solid ? [] : [{ positions: g.positions, indices: g.indices }], color: null };
      let materialName = null;
      if (g.material) {
        const known = ctx.material(g.material.name);
        if (known) {
          piece.material = known;
          materialName = known.name;
        } else {
          piece.material = null;
          piece.color = g.material.color;
          piece.roughness = g.material.roughness;
          piece.metallic = g.material.metallic;
          materialName = `${g.material.name} (plain)`;
        }
      }
      pieces.push(piece);
      objects.push({ object: suffix, triangles: g.triangles, ...(solid ? {} : { open: true }), ...(materialName ? { material: materialName } : {}) });
    }
    if (!pieces.length) throw new Error('the script left no visible mesh object in the scene (helpers start with "_"; hidden objects are skipped)');
    ctx.note({ objects, ...(result.log ? { log: result.log } : {}), ...(result.seconds ? { script_seconds: result.seconds } : {}) });
    const open = objects.filter(o => o.open).map(o => o.object);
    if (open.length) ctx.warn(`not closed, kept as open surfaces (no booleans): ${open.join(', ')}`);
    return shapeOf(pieces.flatMap(p => p.solids), pieces.flatMap(p => p.surfaces), null, pieces);
  }
});

op('piece', {
  family: 'script', makes: 'shape', place: true,
  summary: 'take one object out of a script (or one coloured piece of an eye) as a shape of its own, to cut with it, mirror it or copy it. The source keeps its other objects as parts. Without material or color here, the object keeps its own',
  fields: {
    of: req('ref', 'shape id (a script op)', { kinds: ['shape'] }),
    object: req('string', 'the object name, as the script op\'s report lists it'),
    ...PLACE_FIELDS, ...LOOK_FIELDS
  },
  build(a, k, ctx) {
    const pieces = a.of.pieces || [];
    const want = String(a.object || '');
    const found = pieces.filter(pc => pc.suffix === want || pc.object === want || pc.suffix === scriptPieceName(want));
    if (!found.length) {
      const names = [...new Set(pieces.map(pc => pc.suffix))];
      throw new Error(`"${ctx.refName('of')}" has no object "${want}" (${names.length ? `it has: ${names.join(', ')}` : 'it has no named objects'})`);
    }
    ctx.note({ taken: { from: ctx.refName('of'), suffixes: [...new Set(found.map(pc => pc.suffix))] } });
    const solids = found.flatMap(pc => pc.solids);
    const surfaces = found.flatMap(pc => pc.surfaces || []);
    if (a.material || a.color) return shapeOf(solids, surfaces);
    return shapeOf(solids, surfaces, null, found);
  }
});

// -- checks --
const extentOf = (solids) => {
  let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const s of solids) {
    const b = s.boundingBox();
    min = min.map((v, i) => Math.min(v, b.min[i]));
    max = max.map((v, i) => Math.max(v, b.max[i]));
  }
  return { min, max };
};
const mm = v => `${Math.round(v * 10000) / 10} mm`;

op('check', {
  family: 'check', makes: 'check',
  summary: 'state what must stay true about some shapes; every model_ops report re-checks it and lists a failure as a problem (with the measured value), so a later edit cannot quietly break it. Give at least one of grounded, touching, apart_from, width / height / depth',
  fields: {
    of: req('refs', 'the shapes the check is about', { kinds: ['shape'] }),
    grounded: opt('bool', null, 'true: their lowest point is on the ground (y = 0)'),
    touching: opt('refs', null, 'each shape of `of` touches (or overlaps) each of these: a wheel and its axle, a leg and the seat', { kinds: ['shape'] }),
    apart_from: opt('refs', null, 'each shape of `of` stays clear of each of these by at least clearance: a door and its frame, a moving part', { kinds: ['shape'] }),
    clearance: opt('number', 0, 'with apart_from: the smallest allowed gap in metres (0 = only no overlap)'),
    width: opt('number', null, 'expected size along X of the shapes together, metres'),
    height: opt('number', null, 'expected size along Y'),
    depth: opt('number', null, 'expected size along Z'),
    tolerance: opt('number', null, 'allowed error for sizes and the ground, metres (default 2% of the size, at least 2 mm); touching allows a 1 mm gap'),
    note: opt('string', null, 'what the check protects, repeated when it fails ("the seat rests on the legs")')
  },
  build(a, k, ctx) {
    const named = a.of.map((shape, i) => ({ name: ctx.refName('of', i), solids: solidsOf(shape) }));
    const others = (field) => (a[field] || []).map((shape, i) => ({ name: ctx.refName(field, i), solids: solidsOf(shape) }));
    const touching = others('touching');
    const apart = others('apart_from');
    const hasSize = [a.width, a.height, a.depth].some(v => v !== null && v !== undefined);
    if (!a.grounded && !touching.length && !apart.length && !hasSize) throw new Error('give at least one of grounded, touching, apart_from, width, height, depth');
    for (const n of [...named, ...touching, ...apart]) {
      if (!n.solids.length) throw new Error(`"${n.name}" has no closed solid to check (open surfaces cannot be measured)`);
    }
    const failures = [];
    const all = named.flatMap(n => n.solids);
    const box = extentOf(all);
    const sizeTol = expected => (a.tolerance ?? Math.max(0.002, Math.abs(expected) * 0.02));
    if (a.grounded) {
      const tol = a.tolerance ?? 0.002;
      if (Math.abs(box.min[1]) > tol) failures.push(`not on the ground: the lowest point is at y = ${box.min[1].toFixed(4)} (${box.min[1] > 0 ? 'floating' : 'sinking'})`);
    }
    for (const [axis, field] of [[0, 'width'], [1, 'height'], [2, 'depth']]) {
      const expected = a[field];
      if (expected === null || expected === undefined) continue;
      const got = box.max[axis] - box.min[axis];
      if (Math.abs(got - expected) > sizeTol(expected)) failures.push(`${field} is ${got.toFixed(4)} m, expected ${expected} m`);
    }
    const gapBetween = (s1, s2, search) => {
      let gap = search;
      for (const x of s1) for (const y of s2) gap = Math.min(gap, x.minGap(y, search));
      return gap;
    };
    const overlap = (s1, s2) => {
      const u1 = unionSolids(k, s1), u2 = unionSolids(k, s2);
      return u1.intersect(u2).volume();
    };
    for (const n of named) {
      for (const t of touching) {
        const gap = gapBetween(n.solids, t.solids, 0.05);
        if (gap > 0.001) failures.push(`"${n.name}" does not touch "${t.name}" (gap ${gap >= 0.05 ? 'over 50 mm' : mm(gap)})`);
      }
      for (const t of apart) {
        const inter = overlap(n.solids, t.solids);
        if (inter > 1e-9) {
          failures.push(`"${n.name}" overlaps "${t.name}" (${(inter * 1e6).toFixed(1)} cm3 in common)`);
          continue;
        }
        if (a.clearance > 0) {
          const gap = gapBetween(n.solids, t.solids, a.clearance * 2);
          if (gap < a.clearance) failures.push(`"${n.name}" is ${mm(gap)} from "${t.name}", needs ${mm(a.clearance)}`);
        }
      }
    }
    if (failures.length) throw new Error(`check failed${a.note ? ` (${a.note})` : ''}: ${failures.join('; ')}`);
    return { kind: 'check' };
  }
});

export const OP_NAMES = Object.keys(OPS);

/** Ids an op refers to (its `ref` / `refs` fields), in field order. */
export function opRefs(raw) {
  const spec = OPS[raw?.op];
  if (!spec) return [];
  const out = [];
  for (const [field, f] of Object.entries(spec.fields)) {
    const v = raw[field];
    if (v === undefined || v === null) continue;
    if (f.type === 'ref' && typeof v === 'string') out.push(v);
    if (f.type === 'refs' && Array.isArray(v)) out.push(...v.filter(x => typeof x === 'string'));
  }
  return out;
}
