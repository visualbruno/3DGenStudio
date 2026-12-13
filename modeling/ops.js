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
// APPEARANCE fields (name / color / roughness / metallic / output). A shape no
// other op uses is an output PART of the model; `output` overrides that.
import {
  AXES, PROFILE_VIEWS, VIEW_BASES, add, alignZ, applyPoint, axisFromZ, basisMatrix, dedupePoints,
  determinant3, dot, isIdentity, length, multiply, normalize, pathFrames, placement,
  rotation, signedVolume, smoothCurve, sub, translation
} from './geom.js';

// ---- field types ------------------------------------------------------------

const isNumLike = v => (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.trim() !== '');
const isVec = (v, n) => Array.isArray(v) && v.length === n && v.every(isNumLike);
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
  color: { doc: '"#rrggbb" or [r, g, b] 0..1', check: v => (typeof v === 'string' && /^#?[0-9a-f]{6}$/i.test(v.trim())) || (Array.isArray(v) && v.length === 3 && v.every(x => typeof x === 'number')) },
  ref: { doc: 'op id', check: v => typeof v === 'string' && v.trim() !== '' },
  refs: { doc: '[op id, ...]', check: v => Array.isArray(v) && v.length > 0 && v.every(x => typeof x === 'string' && x.trim() !== '') },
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
  color: opt('color', null, 'base colour of this part'),
  roughness: opt('number', 0.6, 'roughness 0..1'),
  metallic: opt('number', 0, 'metalness 0..1'),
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

export function shapeOf(solids = [], surfaces = []) {
  return { kind: 'shape', solids: solids.filter(Boolean), surfaces: surfaces.filter(Boolean) };
}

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
  return shapeOf(shape.solids.map(s => s.transform(m)), shape.surfaces.map(s => transformSurface(s, m)));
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
  for (const m of matrices) {
    const copy = transformShape(shape, m);
    solids.push(...copy.solids);
    surfaces.push(...copy.surfaces);
  }
  return shapeOf([unionSolids(k, solids)], surfaces);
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
  { id: 'deform', title: 'Deform', blurb: 'Bend, twist, taper and smooth a shape.' }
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
    ...PLACE_FIELDS, ...LOOK_FIELDS
  },
  build(a) {
    if (!(a.depth > 0)) throw new Error('depth must be positive');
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
op('tube', {
  family: 'solids', makes: 'shape', place: true,
  summary: 'round tube along a path or through points (pipes, cables, handles, legs, rails); radius may change per point',
  fields: {
    path: opt('ref', null, 'path id', { kinds: ['path'] }),
    points: opt('points3', null, '[[x, y, z], ...] instead of a path'),
    smooth: opt('bool', false, 'curve through the points'),
    closed: opt('bool', false, 'loop back to the first point (a ring)'),
    samples: opt('int', 8, 'curve points per span when smooth'),
    radius: req('numbers', 'radius, or one radius per path point'),
    segments: opt('int', 16, 'segments around the tube'),
    ...PLACE_FIELDS, ...LOOK_FIELDS
  },
  build(a, k, ctx) {
    const path = resolvePath(ctx, a);
    const pts = path.points;
    if (pts.length < 2) throw new Error('a tube needs at least 2 path points');
    const radii = Array.isArray(a.radius)
      ? pts.map((_, i) => a.radius[Math.min(a.radius.length - 1, Math.round(i * (a.radius.length - 1) / Math.max(1, pts.length - 1)))])
      : pts.map(() => a.radius);
    if (radii.some(r => !(r > 0))) throw new Error('radius must be positive');
    const n = Math.max(3, a.segments);
    const frames = pathFrames(pts, path.closed);
    const rings = frames.map((f, i) => {
      const ring = [];
      for (let j = 0; j < n; j += 1) {
        const ang = (2 * Math.PI * j) / n;
        ring.push(add(f.p, add(f.n.map(x => x * Math.cos(ang) * radii[i]), f.b.map(x => x * Math.sin(ang) * radii[i]))));
      }
      return ring;
    });
    const edges = [];
    const triangles = [];
    for (let j = 0; j < n; j += 1) edges.push([j, (j + 1) % n]);
    for (let j = 1; j < n - 1; j += 1) triangles.push([0, j, j + 1]);
    return shapeOf([sweepRings(k, rings, path.closed, { edges, triangles }, 'the tube')]);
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
  summary: 'box of full size [x, y, z] centred on the origin; radius rounds every edge and corner',
  fields: { size: req('vec3', '[width x, height y, depth z]'), radius: opt('number', 0, 'edge rounding radius'), segments: opt('int', 16, 'segments in a full circle of the rounding'), ...PLACE_FIELDS, ...LOOK_FIELDS },
  build(a, k) {
    const [x, y, z] = a.size;
    if (!(x > 0 && y > 0 && z > 0)) throw new Error('size must be positive');
    if (!(a.radius > 0)) return shapeOf([k.Manifold.cube([x, y, z], true)]);
    const r = Math.min(a.radius, x / 2, y / 2, z / 2) * 0.999;
    const ball = k.Manifold.sphere(r, Math.max(8, a.segments));
    const corners = [];
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
      corners.push(ball.translate([sx * (x / 2 - r), sy * (y / 2 - r), sz * (z / 2 - r)]));
    }
    return shapeOf([k.Manifold.hull(corners)]);
  }
});
const cylinderBuild = (defaultTop) => (a, k) => {
  if (!(a.radius > 0)) throw new Error('radius must be positive');
  const top = a.radius_top ?? defaultTop ?? a.radius;
  if (top < 0) throw new Error('radius_top cannot be negative');
  const seg = axisSegment(a, a.height);
  return shapeOf([k.Manifold.cylinder(seg.length, a.radius, top, Math.max(3, a.segments), true).transform(seg.matrix)]);
};
op('cylinder', {
  family: 'primitives', makes: 'shape', place: true,
  summary: 'cylinder centred on the origin along an axis, or from one point to another; radius_top makes a frustum',
  fields: {
    radius: req('number', 'radius'), height: opt('number', null, 'height (not needed with from/to)'),
    radius_top: opt('number', null, 'radius at the top end'), axis: AXIS, segments: SEGMENTS,
    from: opt('vec3', null, 'centre of one end'), to: opt('vec3', null, 'centre of the other end'),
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
    return shapeOf([k.Manifold.sphere(a.radius, Math.max(8, a.segments))]);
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
    return shapeOf([k.Manifold.hull([k.Manifold.sphere(a.radius, seg).translate(p0), k.Manifold.sphere(r2, seg).translate(p1)])]);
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
    return shapeOf([ring.revolve(Math.max(3, a.segments), a.angle).transform(axisFromZ(a.axis))]);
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
    return shapeOf([unionSolids(k, a.of.flatMap(solidsOf))], a.of.flatMap(s => s.surfaces));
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
  build(a) { return shapeOf(a.of.flatMap(s => s.solids), a.of.flatMap(s => s.surfaces)); }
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
    const mirrored = shapeOf(a.of.solids.map(x => x.mirror(AXES[a.axis]).translate(t)), a.of.surfaces.map(x => transformSurface(x, m)));
    if (!a.keep) return mirrored;
    return shapeOf([unionSolids(k, [...solidsOf(a.of), ...solidsOf(mirrored)])], [...a.of.surfaces, ...mirrored.surfaces]);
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
