// Compile a model document into parts: one triangle mesh per output shape,
// with crease-angle normals, plus a per-op report the AI reads to fix its
// mistakes.
//
// Ops are evaluated in DEPENDENCY order, not list order: an op may refer to one
// added later, and replacing an early op re-evaluates everything downstream.
// A failing op is reported and everything that depends on it fails with a
// message pointing back at it; independent ops still build, so one typo never
// blanks the whole model.
import { OPS, opRefs, placeShape, shapeBounds } from './ops.js';
import { resolveNumber } from './expr.js';
import { withKernel } from './kernel.js';
import { normalizeModel } from './doc.js';
import { applyPoint, placement } from './geom.js';
import { MATERIALS, MATERIAL_NAMES, materialFromSettings, partMaterial } from './materials.js';

const DEFAULT_COLOR = [0.78, 0.8, 0.84];
export const CREASE_ANGLE = 40;

function parseColor(value) {
  if (Array.isArray(value)) return value.map(v => Math.max(0, Math.min(1, Number(v) || 0)));
  let hex = String(value).trim().replace('#', '');
  if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
  return [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
}

function resolveValue(type, value, params) {
  const num = v => resolveNumber(v, params);
  switch (type) {
    case 'number': return num(value);
    case 'int': return Math.round(num(value));
    case 'vec2': case 'vec3': return value.map(num);
    case 'at': return Array.isArray(value[0]) ? value.map(p => p.map(num)) : value.map(num);
    case 'scale': case 'scale2': return Array.isArray(value) ? value.map(num) : num(value);
    case 'points2': case 'points3': return value.map(p => p.map(num));
    case 'numbers': return Array.isArray(value) ? value.map(num) : num(value);
    case 'color': return parseColor(value);
    case 'sections': return value.map(sec => ({
      at: sec.at.map(num),
      size: sec.size ? sec.size.map(num) : [2 * num(sec.radius), 2 * num(sec.radius)],
      square: sec.square === undefined ? 0 : num(sec.square),
      rotate: sec.rotate === undefined ? 0 : num(sec.rotate)
    }));
    case 'strokes': return value.map(st => ({
      brush: st.brush,
      points: st.points.map(p => p.map(num)),
      radius: num(st.radius),
      ...(st.amount === undefined ? {} : { amount: num(st.amount) }),
      ...(st.strength === undefined ? {} : { strength: num(st.strength) }),
      smooth: st.smooth !== false,
      taper: st.taper === true
    }));
    default: return value;
  }
}

/** Resolve one op's fields: defaults, numbers / expressions, references. */
function resolveArgs(spec, raw, params, values) {
  const a = {};
  for (const [field, f] of Object.entries(spec.fields)) {
    const value = raw[field];
    if (value === undefined || value === null) {
      a[field] = Array.isArray(f.default) ? f.default.slice() : (f.default ?? null);
      continue;
    }
    if (f.type === 'ref' || f.type === 'refs') {
      const ids = f.type === 'ref' ? [value] : value;
      const resolved = ids.map((id) => {
        const entry = values.get(id);
        if (!entry) throw new Error(`${field}: there is no op "${id}"`);
        if (!entry.ok) throw new Error(`${field}: "${id}" failed (fix it first)`);
        if (f.kinds && !f.kinds.includes(entry.value.kind)) {
          throw new Error(`${field}: "${id}" is a ${entry.value.kind}, ${spec.name} needs a ${f.kinds.join(' or ')}`);
        }
        // A profile is handed to the op as the CrossSection itself.
        return entry.value.kind === 'profile' ? entry.value.cs : entry.value;
      });
      a[field] = f.type === 'ref' ? resolved[0] : resolved;
      continue;
    }
    try {
      a[field] = resolveValue(f.type, value, params);
    } catch (err) {
      throw new Error(`${field}: ${err.message}`);
    }
  }
  return a;
}

/** Evaluation order: dependencies first, list order otherwise. Ops in a cycle come back in `cyclic`. */
function evaluationOrder(ops) {
  const ids = new Set(ops.map(o => o.id));
  const done = new Set();
  const order = [];
  const pending = ops.slice();
  let progress = true;
  while (pending.length && progress) {
    progress = false;
    for (let i = 0; i < pending.length; i += 1) {
      const deps = opRefs(pending[i]).filter(id => ids.has(id) && id !== pending[i].id);
      if (deps.every(id => done.has(id))) {
        done.add(pending[i].id);
        order.push(pending[i]);
        pending.splice(i, 1);
        progress = true;
        break;
      }
    }
  }
  return { order, cyclic: pending };
}

// ---- mesh extraction ------------------------------------------------------------

function meshArrays(solid) {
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

function concatMeshes(list) {
  let nv = 0, ni = 0;
  for (const m of list) { nv += m.positions.length; ni += m.indices.length; }
  const positions = new Float64Array(nv);
  const indices = new Uint32Array(ni);
  let vo = 0, io = 0;
  for (const m of list) {
    positions.set(m.positions, vo);
    const base = vo / 3;
    for (let i = 0; i < m.indices.length; i += 1) indices[io + i] = m.indices[i] + base;
    vo += m.positions.length;
    io += m.indices.length;
  }
  return { positions, indices };
}

/**
 * Split vertices where faces meet at more than `angleDeg`, average the normals
 * elsewhere: smooth cylinders and spheres, crisp box edges.
 */
export function creaseNormals(positions, indices, angleDeg = CREASE_ANGLE) {
  const triCount = indices.length / 3;
  const vertCount = positions.length / 3;
  const fn = new Float64Array(triCount * 3);
  for (let t = 0; t < triCount; t += 1) {
    const a = indices[t * 3] * 3, b = indices[t * 3 + 1] * 3, c = indices[t * 3 + 2] * 3;
    const e1 = [positions[b] - positions[a], positions[b + 1] - positions[a + 1], positions[b + 2] - positions[a + 2]];
    const e2 = [positions[c] - positions[a], positions[c + 1] - positions[a + 1], positions[c + 2] - positions[a + 2]];
    fn[t * 3] = e1[1] * e2[2] - e1[2] * e2[1];
    fn[t * 3 + 1] = e1[2] * e2[0] - e1[0] * e2[2];
    fn[t * 3 + 2] = e1[0] * e2[1] - e1[1] * e2[0];
  }
  const unit = (t) => {
    const x = fn[t * 3], y = fn[t * 3 + 1], z = fn[t * 3 + 2];
    const n = Math.hypot(x, y, z) || 1;
    return [x / n, y / n, z / n];
  };
  // vertex -> incident triangle corners
  const start = new Uint32Array(vertCount + 1);
  for (let i = 0; i < indices.length; i += 1) start[indices[i] + 1] += 1;
  for (let v = 0; v < vertCount; v += 1) start[v + 1] += start[v];
  const fill = start.slice(0, vertCount);
  const corners = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i += 1) corners[fill[indices[i]]++] = i;

  const cosA = Math.cos(angleDeg * Math.PI / 180);
  const outPos = [];
  const outNrm = [];
  const outIdx = new Uint32Array(indices.length);
  for (let v = 0; v < vertCount; v += 1) {
    const clusters = []; // { sum: [x,y,z], dir: unit, corners: [] }
    for (let k = start[v]; k < start[v + 1]; k += 1) {
      const corner = corners[k];
      const t = Math.floor(corner / 3);
      const n = unit(t);
      let target = null;
      for (const c of clusters) {
        if (c.dir[0] * n[0] + c.dir[1] * n[1] + c.dir[2] * n[2] >= cosA) { target = c; break; }
      }
      if (!target) { target = { sum: [0, 0, 0], dir: n, corners: [] }; clusters.push(target); }
      target.sum[0] += fn[t * 3]; target.sum[1] += fn[t * 3 + 1]; target.sum[2] += fn[t * 3 + 2];
      const len = Math.hypot(...target.sum) || 1;
      target.dir = target.sum.map(x => x / len);
      target.corners.push(corner);
    }
    for (const c of clusters) {
      const id = outPos.length / 3;
      outPos.push(positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]);
      outNrm.push(...c.dir);
      for (const corner of c.corners) outIdx[corner] = id;
    }
  }
  return { positions: Float32Array.from(outPos), normals: Float32Array.from(outNrm), indices: outIdx };
}

function boundsOfPositions(positions) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    for (let c = 0; c < 3; c += 1) {
      if (positions[i + c] < min[c]) min[c] = positions[i + c];
      if (positions[i + c] > max[c]) max[c] = positions[i + c];
    }
  }
  return Number.isFinite(min[0]) ? { min, max } : null;
}

const round = (v, d = 4) => Math.round(v * 10 ** d) / 10 ** d;
export const roundVec = (v, d = 4) => v.map(x => round(x, d));

function extractShape(shape) {
  const solidMeshes = shape.solids.filter(s => !s.isEmpty()).map(meshArrays);
  const surfaces = shape.surfaces || [];
  const solid = solidMeshes.length ? concatMeshes(solidMeshes) : null;
  const surface = surfaces.length ? concatMeshes(surfaces) : null;
  const primitives = [];
  if (solid && solid.indices.length) primitives.push({ ...creaseNormals(solid.positions, solid.indices), doubleSided: false });
  if (surface && surface.indices.length) primitives.push({ ...creaseNormals(surface.positions, surface.indices), doubleSided: true });
  return primitives;
}

/**
 * Compile a document. Options:
 *   inspect  also measure gaps between parts (floating / touching)
 *   show     op ids whose results to extract too (helpers, for a debug view)
 */
export async function compileModel(rawDoc, { inspect = false, show = [] } = {}) {
  const doc = normalizeModel(rawDoc);
  const started = Date.now();
  return withKernel(async (k) => {
    const values = new Map();
    const report = [];
    const seen = new Set();
    const duplicates = [];
    const ops = [];
    for (const o of doc.ops) {
      if (seen.has(o.id)) { duplicates.push(o.id); continue; }
      seen.add(o.id);
      ops.push(o);
    }
    // Materials first: they depend on nothing, and shapes name them.
    const { order, cyclic } = evaluationOrder([...ops.filter(o => o.op === 'material'), ...ops.filter(o => o.op !== 'material')]);
    const presetMaterials = new Map();
    const findMaterial = (name) => {
      if (typeof name !== 'string' || !name.trim()) throw new Error('material: give a preset name or a material op id');
      const id = name.trim();
      const entry = values.get(id);
      if (entry) {
        if (entry.op !== 'material') throw new Error(`material: "${id}" is a ${entry.op} op, not a material op`);
        if (!entry.ok) throw new Error(`material: "${id}" failed (fix it first)`);
        entry.usedBy += 1;
        return { material: entry.material, name: id };
      }
      if (MATERIALS[id]) {
        if (!presetMaterials.has(id)) presetMaterials.set(id, materialFromSettings(id, { preset: id }));
        return { material: presetMaterials.get(id), name: id };
      }
      throw new Error(`material: "${id}" is neither a preset (${MATERIAL_NAMES.join(', ')}) nor a material op id`);
    };
    for (const raw of order) {
      const spec = OPS[raw.op];
      const entry = { id: raw.id, op: raw.op, ok: false, warnings: [] };
      const opStarted = Date.now();
      if (!spec) {
        entry.error = `unknown op "${raw.op}"`;
        values.set(raw.id, entry);
        report.push(entry);
        continue;
      }
      try {
        const a = resolveArgs(spec, raw, doc.params, values);
        const material = spec.makes === 'shape' && a.material ? findMaterial(a.material) : null;
        const ctx = {
          warn: msg => entry.warnings.push(msg),
          note: info => Object.assign(entry, info),
          refName: (field, index = 0) => (Array.isArray(raw[field]) ? raw[field][index] : raw[field]),
          params: doc.params,
          // The appearance fields of an op that built (a script's inputs carry it in).
          lookOf: id => (values.get(id)?.ok ? values.get(id).look || null : null),
          // A material by name when there is one (a preset or a material op
          // that built), else null - a script's own material names.
          material: (name) => {
            const id = typeof name === 'string' ? name.trim() : '';
            if (!id) return null;
            const known = values.get(id);
            if ((known && known.op === 'material' && known.ok) || (!known && MATERIALS[id])) return findMaterial(id);
            return null;
          }
        };
        let value = spec.build(a, k, ctx);
        // A few ops (round_edges) work on a worker thread: their build is async.
        if (value && typeof value.then === 'function') value = await value;
        if (spec.makes === 'profile') {
          let cs = value;
          if (a.scale !== null && a.scale !== undefined) cs = cs.scale(Array.isArray(a.scale) ? a.scale : [a.scale, a.scale]);
          if (a.rotate) cs = cs.rotate(a.rotate);
          if (a.at) cs = cs.translate(a.at);
          value = { kind: 'profile', cs };
          const b = cs.bounds();
          entry.size = roundVec([b.max[0] - b.min[0], b.max[1] - b.min[1]]);
          entry.area = round(cs.area(), 6);
        } else if (spec.makes === 'path') {
          if (a.at || a.rotate || (a.scale !== null && a.scale !== undefined)) {
            const m = placement({ at: a.at, rotate: a.rotate, scale: a.scale });
            value = { ...value, points: value.points.map(p => applyPoint(m, p)) };
          }
          entry.points = value.points.length;
        } else if (spec.makes === 'check') {
          // Passed (a failure throws): nothing to build or show.
        } else if (spec.makes === 'look') {
          entry.settings = value.settings;
        } else if (spec.makes === 'material') {
          entry.material = materialFromSettings(raw.id, value.settings);
          entry.usedBy = 0;
        } else {
          if (spec.place) value = placeShape(k, value, a);
          const b = shapeBounds(value);
          if (!b) throw new Error('the result is empty');
          entry.bounds = { min: roundVec(b.min), max: roundVec(b.max) };
          entry.size = roundVec(b.max.map((v, i) => v - b.min[i]));
          entry.look = { name: a.name, color: a.color, roughness: a.roughness, metallic: a.metallic, output: a.output, material };
        }
        entry.kind = value.kind;
        entry.value = value;
        entry.ok = true;
      } catch (err) {
        entry.error = String(err?.message || err);
      }
      entry.ms = Date.now() - opStarted;
      values.set(raw.id, entry);
      report.push(entry);
    }
    for (const e of report) if (e.ok && e.op === 'material' && !e.usedBy) e.warnings.push(`no part uses it: give shapes "material": "${e.id}"`);
    // The look: the last look op that built (an earlier one is ignored, say so).
    const looks = report.filter(e => e.ok && e.kind === 'look');
    for (const e of looks.slice(0, -1)) e.warnings.push(`ignored: the look op "${looks[looks.length - 1].id}" comes later and is the one used`);
    const lookSettings = looks.length ? looks[looks.length - 1].settings : null;
    for (const raw of cyclic) {
      const entry = { id: raw.id, op: raw.op, ok: false, warnings: [], error: `circular reference: ${raw.id} depends (through ${opRefs(raw).join(', ')}) on itself` };
      values.set(raw.id, entry);
      report.push(entry);
    }

    // Parts: shapes nothing else uses, unless `output` says otherwise. Only
    // ops that BUILT consume their inputs: when a cut fails, its body and
    // tools stay visible, which shows what went wrong.
    // A piece op does not consume its source: it moves the objects it takes
    // out of it, and the source's other objects stay parts.
    const consumed = new Set();
    const taken = new Map();
    for (const raw of ops) {
      const built = values.get(raw.id);
      if (!built?.ok) continue;
      if (raw.op === 'check') continue; // checks look at shapes, they do not use them up
      if (raw.op === 'piece' && built.taken) {
        const set = taken.get(built.taken.from) || new Set();
        for (const s of built.taken.suffixes) set.add(s);
        taken.set(built.taken.from, set);
        continue;
      }
      for (const id of opRefs(raw)) if (id !== raw.id) consumed.add(id);
    }
    const parts = [];
    // A part's material: its op's (a preset or a material op) with the op's
    // own colour / roughness / metalness on top; plain in its colour otherwise.
    // A piece may bring its own: a material ({material, name}; null = plain),
    // roughness, metalness (a script object's Blender material).
    const look = (entry, color, own = null) => {
      const mat = own && own.material !== undefined ? own.material : entry.look?.material;
      const m = partMaterial(mat?.material || null, {
        color: color || (mat ? null : DEFAULT_COLOR),
        roughness: own?.roughness ?? entry.look?.roughness ?? null,
        metallic: own?.metallic ?? entry.look?.metallic ?? null,
        id: entry.id
      });
      return { color: m.color, roughness: m.roughness, metallic: m.metallic, material: m, materialName: mat?.name || 'plain' };
    };
    for (const entry of report) {
      if (!entry.ok || entry.kind !== 'shape') continue;
      const out = entry.look?.output;
      if (out === false || (out !== true && consumed.has(entry.id))) continue;
      if (entry.value.pieces) {
        // One part per coloured piece (an eye's white, iris, pupil, lids);
        // copies of the same piece (two mirrored eyes) share a part.
        const bySuffix = new Map();
        const gone = taken.get(entry.id);
        for (const pc of entry.value.pieces) {
          if (gone?.has(pc.suffix)) continue;
          const slot = bySuffix.get(pc.suffix) || { color: pc.color, own: pc, solids: [], surfaces: [] };
          slot.solids.push(...pc.solids.filter(s => !s.isEmpty()));
          slot.surfaces.push(...(pc.surfaces || []));
          bySuffix.set(pc.suffix, slot);
        }
        for (const [suffix, slot] of bySuffix) {
          const primitives = extractShape({ solids: slot.solids, surfaces: slot.surfaces });
          if (!primitives.length) continue;
          let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
          for (const s of slot.solids) {
            const b = s.boundingBox();
            min = min.map((v, c) => Math.min(v, b.min[c]));
            max = max.map((v, c) => Math.max(v, b.max[c]));
          }
          for (const sf of slot.surfaces) {
            const b = boundsOfPositions(sf.positions);
            if (!b) continue;
            min = min.map((v, c) => Math.min(v, b.min[c]));
            max = max.map((v, c) => Math.max(v, b.max[c]));
          }
          parts.push({
            id: `${entry.id}_${suffix}`,
            name: `${entry.look?.name || entry.id}_${suffix}`,
            source: entry.id,
            ...look(entry, slot.color || entry.look?.color, slot.own),
            primitives,
            triangles: primitives.reduce((sum, pr) => sum + pr.indices.length / 3, 0),
            bounds: { min: roundVec(min), max: roundVec(max) },
            size: roundVec(max.map((v, c) => v - min[c])),
            volume: round(slot.solids.reduce((sum, x) => sum + x.volume(), 0), 6),
            open: slot.surfaces.length > 0,
            pieces: inspect ? slot.solids.reduce((n, x) => n + x.decompose().length, 0) + slot.surfaces.length : undefined,
            _solids: inspect ? slot.solids : null
          });
        }
        continue;
      }
      const primitives = extractShape(entry.value);
      if (!primitives.length) continue;
      const solids = entry.value.solids.filter(s => !s.isEmpty());
      parts.push({
        id: entry.id,
        name: entry.look?.name || entry.id,
        ...look(entry, entry.look?.color),
        primitives,
        triangles: primitives.reduce((s, p) => s + p.indices.length / 3, 0),
        bounds: entry.bounds,
        size: entry.size,
        volume: round(solids.reduce((s, x) => s + x.volume(), 0), 6),
        open: entry.value.surfaces.length > 0,
        pieces: inspect ? solids.reduce((n, x) => n + x.decompose().length, 0) + entry.value.surfaces.length : undefined,
        _solids: inspect ? solids : null
      });
    }

    if (inspect) {
      // Contact between parts: only pairs whose boxes come within `near`, and
      // a short search - "do these touch?" is the question, not the exact
      // distance across the model (a long search made this the slow step).
      let maxDim = 0;
      for (const p of parts) maxDim = Math.max(maxDim, ...p.size);
      const near = Math.max(0.002, maxDim * 0.02);
      const boxGap = (a, b) => Math.max(0, ...[0, 1, 2].map(i => Math.max(a.min[i] - b.max[i], b.min[i] - a.max[i])));
      for (const part of parts) part.gaps = [];
      for (let i = 0; i < parts.length; i += 1) {
        for (let j = i + 1; j < parts.length; j += 1) {
          const a = parts[i], b = parts[j];
          if (!a._solids?.length || !b._solids?.length || boxGap(a.bounds, b.bounds) > near) continue;
          let gap = near;
          for (const sa of a._solids) for (const sb of b._solids) gap = Math.min(gap, sa.minGap(sb, near));
          if (gap < near) {
            a.gaps.push({ id: b.id, gap: round(gap, 5) });
            b.gaps.push({ id: a.id, gap: round(gap, 5) });
          }
        }
      }
      for (const part of parts) part.near = near;
    }
    for (const part of parts) delete part._solids;

    const extras = [];
    for (const id of show || []) {
      const entry = values.get(id);
      if (entry?.ok && entry.kind === 'shape') extras.push({ id, primitives: extractShape(entry.value), bounds: entry.bounds });
    }

    // The report without the live WASM values.
    const opsReport = report.map((e) => {
      const r = { id: e.id, op: e.op, ok: e.ok };
      if (e.kind) r.kind = e.kind;
      if (e.error) r.error = e.error;
      if (e.warnings.length) r.warnings = e.warnings;
      if (e.size) r.size = e.size;
      if (e.bounds) r.bounds = e.bounds;
      if (e.area !== undefined) r.area = e.area;
      if (e.points !== undefined) r.points = e.points;
      if (e.detail !== undefined) r.detail = e.detail;
      if (e.objects) r.objects = e.objects;
      if (e.log) r.log = e.log;
      if (e.script_seconds) r.script_seconds = e.script_seconds;
      if (e.ok && e.kind === 'shape') r.part = parts.some(p => p.id === e.id || p.source === e.id);
      if (e.ok && e.kind === 'look') r.used = e.settings === lookSettings;
      if (e.ms > 250) r.ms = e.ms;
      return r;
    });
    if (duplicates.length) opsReport.push({ id: duplicates[0], ok: false, error: `duplicate op id(s): ${duplicates.join(', ')} - only the first is used` });

    const allPositions = parts.flatMap(p => p.primitives.map(pr => pr.positions));
    let bounds = null;
    for (const pos of allPositions) {
      const b = boundsOfPositions(pos);
      if (!b) continue;
      bounds = bounds ? { min: bounds.min.map((v, i) => Math.min(v, b.min[i])), max: bounds.max.map((v, i) => Math.max(v, b.max[i])) } : b;
    }
    return {
      doc,
      ops: opsReport,
      parts,
      extras,
      look: lookSettings,
      failed: opsReport.filter(r => !r.ok).length,
      triangles: parts.reduce((s, p) => s + p.triangles, 0),
      bounds: bounds ? { min: roundVec(bounds.min), max: roundVec(bounds.max) } : null,
      size: bounds ? roundVec(bounds.max.map((v, i) => v - bounds.min[i])) : null,
      ms: Date.now() - started
    };
  });
}
