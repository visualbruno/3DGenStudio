// The model document: what an AI edits, what is stored with a draft and in the
// saved GLB, and what compiles to the mesh.
//
//   {
//     format: 'genstudio.model/1',
//     name: 'Skateboard',
//     params: { LENGTH: 0.8 },                  // named sizes, used as "$LENGTH"
//     references: [{ assetId: 12, view: 'front' }],
//     notes: '...',                              // the AI's own plan / reminders
//     ops: [{ id: 'deck', op: 'box', size: ['$LENGTH', 0.02, 0.2] }, ...]
//   }
//
// Data, not code: every op is validated against the vocabulary (ops.js), and
// a bad op is refused with a message that names it - nothing is executed.
import { OPS, OP_NAMES, TYPES } from './ops.js';

export const MODEL_FORMAT = 'genstudio.model/1';
export const REFERENCE_VIEWS = ['front', 'back', 'left', 'right', 'top'];
const ID_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const PARAM_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const MAX_OPS = 600;

export function emptyModel({ name = 'Model', references = [] } = {}) {
  return { format: MODEL_FORMAT, name: String(name || 'Model').slice(0, 120), params: {}, references: normalizeReferences(references), notes: '', ops: [] };
}

export function normalizeReferences(list) {
  const out = [];
  const seen = new Set();
  for (const r of Array.isArray(list) ? list : []) {
    const assetId = Number(r?.assetId);
    const view = String(r?.view || '').toLowerCase();
    if (!Number.isInteger(assetId) || assetId <= 0 || !REFERENCE_VIEWS.includes(view) || seen.has(view)) continue;
    seen.add(view);
    out.push({ assetId, view });
  }
  return out;
}

/** A stored or incoming document, made well-formed (unknown keys dropped). */
export function normalizeModel(raw) {
  const doc = emptyModel({ name: raw?.name, references: raw?.references });
  if (raw?.params && typeof raw.params === 'object') {
    for (const [k, v] of Object.entries(raw.params)) {
      if (PARAM_PATTERN.test(k) && typeof v === 'number' && Number.isFinite(v)) doc.params[k] = v;
    }
  }
  if (typeof raw?.notes === 'string') doc.notes = raw.notes.slice(0, 4000);
  if (Array.isArray(raw?.ops)) {
    for (const o of raw.ops) {
      if (o && typeof o === 'object' && typeof o.id === 'string' && typeof o.op === 'string') doc.ops.push({ ...o });
    }
  }
  return doc;
}

// ---- suggestions ------------------------------------------------------------

function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j += 1) dp[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length][b.length];
}

export function closest(word, candidates) {
  let best = null, bestD = Infinity;
  for (const c of candidates) {
    const d = editDistance(String(word).toLowerCase(), c.toLowerCase());
    if (d < bestD) { bestD = d; best = c; }
  }
  return bestD <= Math.max(2, Math.floor(String(word).length / 3)) ? best : null;
}

// Names an AI reaches for that mean an existing op or field.
const OP_ALIASES = {
  cube: 'box', cuboid: 'box', ball: 'sphere', revolve: 'lathe', subtract: 'cut', difference: 'cut', boolean_difference: 'cut',
  merge: 'union', combine: 'union', join: 'group', assembly: 'group', copy: 'place', move: 'place', transform: 'place',
  square: 'rect', rectangle: 'rect', cyl: 'cylinder', pipe: 'tube', bisect: 'trim', subdivide: 'smooth', subsurf: 'smooth',
  linear_array: 'array', radial_array: 'polar', circular_array: 'polar', skin: 'loft',
  metaball: 'blend', metaballs: 'blend', smooth_union: 'blend', soft_union: 'blend', sdf: 'blend',
  brush: 'sculpt', strokes: 'sculpt', hands: 'hand', fingers: 'hand', eyes: 'eye',
  eyeball: 'eye', hairstyle: 'hair', locks: 'hair', strands: 'hair'
};
const FIELD_ALIASES = {
  position: 'at', pos: 'at', translate: 'at', location: 'at', offset_by: 'at', rotation: 'rotate', rot: 'rotate',
  dimensions: 'size', dims: 'size', r: 'radius', h: 'height', len: 'length', colour: 'color', target: 'of', source: 'of',
  shapes: 'of', items: 'of', parts: 'of', base: 'from', body: 'from', tools: 'with', subtract: 'with', segs: 'segments'
};

/**
 * Check one incoming op against the vocabulary. Returns a list of problems
 * (empty = valid). References are checked at compile time, not here.
 */
export function validateOp(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ['an op must be an object like {"id": "seat", "op": "box", ...}'];
  const problems = [];
  if (typeof raw.id !== 'string' || !ID_PATTERN.test(raw.id)) problems.push(`id must be a short name of letters, digits, _ or - (got ${JSON.stringify(raw.id)})`);
  const spec = OPS[raw.op];
  if (!spec) {
    const alias = OP_ALIASES[String(raw.op).toLowerCase()];
    const hint = alias ? ` - use "${alias}"` : (alias === null ? ' (not available yet)' : (closest(raw.op, OP_NAMES) ? ` - did you mean "${closest(raw.op, OP_NAMES)}"?` : ''));
    problems.push(`unknown op ${JSON.stringify(raw.op)}${hint}. Call modeling_guide for the vocabulary.`);
    return problems;
  }
  const fieldNames = Object.keys(spec.fields);
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'id' || key === 'op') continue;
    const f = spec.fields[key];
    if (!f) {
      const alias = FIELD_ALIASES[key.toLowerCase()];
      const guess = alias && spec.fields[alias] ? alias : closest(key, fieldNames);
      problems.push(`${raw.op} has no field "${key}"${guess ? ` - did you mean "${guess}"?` : ''} (fields: ${fieldNames.join(', ')})`);
      continue;
    }
    if (value === null || value === undefined) continue;
    if (f.type === 'enum') {
      if (!f.values.includes(value)) problems.push(`${key} must be one of ${f.values.map(v => JSON.stringify(v)).join(', ')} (got ${JSON.stringify(value)})`);
    } else if (!TYPES[f.type].check(value)) {
      problems.push(`${key} must be ${TYPES[f.type].doc} (got ${JSON.stringify(value).slice(0, 80)})`);
    }
  }
  for (const [key, f] of Object.entries(spec.fields)) {
    if (f.required && (raw[key] === undefined || raw[key] === null)) problems.push(`${raw.op} needs "${key}" (${f.desc})`);
  }
  return problems;
}

/**
 * Apply one batch of edits to a document (returns a NEW document):
 *   ops     add or replace by id (a replaced op keeps its place; new ones append)
 *   remove  ids to delete
 *   params  merged into params; a null value deletes a param
 *   notes / name   replaced when given
 * Invalid ops are refused individually and reported; the rest still apply.
 */
export function applyEdits(doc, { ops = [], remove = [], params = null, notes, name } = {}) {
  const next = normalizeModel(doc);
  const rejected = [];
  const accepted = [];
  const removed = [];

  for (const id of Array.isArray(remove) ? remove : []) {
    const i = next.ops.findIndex(o => o.id === id);
    if (i >= 0) { next.ops.splice(i, 1); removed.push(id); } else rejected.push({ id, problems: [`remove: no op "${id}"`] });
  }
  for (const raw of Array.isArray(ops) ? ops : []) {
    const problems = validateOp(raw);
    if (problems.length) { rejected.push({ id: raw?.id ?? null, op: raw?.op ?? null, problems }); continue; }
    const clean = {};
    for (const [k, v] of Object.entries(raw)) if (v !== null && v !== undefined) clean[k] = v;
    const i = next.ops.findIndex(o => o.id === clean.id);
    if (i >= 0) next.ops[i] = clean; else next.ops.push(clean);
    accepted.push(clean.id);
  }
  if (next.ops.length > MAX_OPS) {
    const dropped = next.ops.splice(MAX_OPS);
    rejected.push({ id: null, problems: [`a model holds at most ${MAX_OPS} ops; ${dropped.length} not added`] });
  }
  if (params && typeof params === 'object') {
    for (const [k, v] of Object.entries(params)) {
      if (!PARAM_PATTERN.test(k)) { rejected.push({ id: null, problems: [`param name "${k}" must be letters, digits and _`] }); continue; }
      if (v === null) delete next.params[k];
      else if (typeof v === 'number' && Number.isFinite(v)) next.params[k] = v;
      else rejected.push({ id: null, problems: [`param ${k} must be a number (got ${JSON.stringify(v)})`] });
    }
  }
  if (typeof notes === 'string') next.notes = notes.slice(0, 4000);
  if (typeof name === 'string' && name.trim()) next.name = name.trim().slice(0, 120);
  return { doc: next, accepted, removed, rejected };
}
