// "Model with AI" - the modeling kernel's public face.
//
// An AI builds a mesh from reference images by editing a model DOCUMENT (a
// list of vocabulary ops, see ops.js) through the MCP `modeling` tools. This
// package validates and applies edits (doc.js), compiles them to parts with
// manifold-3d (compile.js), writes the GLB (glb.js), and gives the AI eyes:
// multi-view renders (view.js) and silhouette comparisons with the Front /
// Back / Left / Right references (reference.js).
//
// Pure JS + WASM: no GPU, no Python service, no browser. Root-level package
// like animation/ and building/, so it ships with the backend (electron-builder
// `modeling/**/*`, Dockerfile COPY, .dockerignore allowlist).
export { MODEL_FORMAT, REFERENCE_VIEWS, applyEdits, emptyModel, normalizeModel, normalizeReferences, validateOp } from './doc.js';
export { compileModel } from './compile.js';
export { writeModelGlb, readModelDoc } from './glb.js';
export { renderModel } from './view.js';
export { beautySetup, CAMERA_NAMES, CAMERAS, SKIES, SKY_NAMES, renderShots, resolveLook } from './render.js';
export { MATERIALS, MATERIAL_NAMES, TEXTURE_SIZES } from './materials.js';
export { compareWithReferences, decodeImage } from './reference.js';
export { modelingGuide, vocabularyLine } from './guide.js';
export { OPS, OP_NAMES, FAMILIES, setScriptRunner } from './ops.js';
export { evaluateExpression } from './expr.js';

/**
 * The world box around some ops or parts (for focus: zoomed views and
 * comparisons). Any shape op counts - also helpers no part shows (a hand
 * melted into a body still has its own bounds). Throws on an unknown id.
 */
export function focusBox(compiled, ids) {
  if (!ids || !ids.length) return null;
  let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  const unknown = [];
  for (const id of ids) {
    const op = compiled.ops.find(r => r.id === id && r.ok && r.bounds);
    const parts = compiled.parts.filter(pt => pt.id === id || pt.source === id);
    const boxes = op ? [op.bounds] : parts.map(pt => pt.bounds);
    if (!boxes.length) { unknown.push(id); continue; }
    for (const b of boxes) {
      min = min.map((v, c) => Math.min(v, b.min[c]));
      max = max.map((v, c) => Math.max(v, b.max[c]));
    }
  }
  if (unknown.length) throw new Error(`focus: no built shape named ${unknown.map(u => `"${u}"`).join(', ')} (use op ids or part names from the last report)`);
  return { min, max };
}

/**
 * The compact result a tool returns after a compile: what the AI needs to
 * decide its next step, without the whole op table (inspect_model has that).
 */
export function summarizeCompile(compiled) {
  const problems = compiled.ops.filter(r => !r.ok).map(r => ({ id: r.id, op: r.op, error: r.error }));
  const warnings = compiled.ops.filter(r => r.warnings?.length).map(r => ({ id: r.id, warnings: r.warnings }));
  // Blends report the grid size they used (the AI tunes `detail` from it).
  const blends = compiled.ops.filter(r => r.ok && r.detail).map(r => ({ id: r.id, detail: r.detail, ...(r.ms ? { ms: r.ms } : {}) }));
  // Scripts: the objects they made and what they printed (also when they failed).
  const scripts = compiled.ops.filter(r => r.op === 'script' && (r.objects || r.log)).map(r => ({
    id: r.id, ...(r.objects ? { objects: r.objects } : {}), ...(r.log ? { log: r.log } : {}), ...(r.script_seconds ? { seconds: r.script_seconds } : {})
  }));
  return {
    name: compiled.doc.name,
    ops: compiled.doc.ops.length,
    parts: compiled.parts.map(p => ({ id: p.id, name: p.name, material: p.materialName, triangles: p.triangles, size: p.size, center: p.bounds ? p.bounds.min.map((v, i) => Math.round(((v + p.bounds.max[i]) / 2) * 1e4) / 1e4) : null })),
    triangles: compiled.triangles,
    size: compiled.size,
    bounds: compiled.bounds,
    ...(problems.length ? { problems } : {}),
    ...(warnings.length ? { warnings } : {}),
    ...(blends.length ? { blends } : {}),
    ...(scripts.length ? { scripts } : {})
  };
}

/**
 * Model-level checks for inspect_model: floating parts, the ground, open
 * surfaces, very small or very dense parts.
 */
export function modelChecks(compiled) {
  const notes = [];
  const parts = compiled.parts;
  if (!parts.length) return ['The model has no parts yet.'];
  if (compiled.bounds) {
    const bottom = compiled.bounds.min[1];
    if (Math.abs(bottom) > Math.max(0.005, (compiled.size?.[1] || 0) * 0.02)) {
      notes.push(`The lowest point is at y = ${bottom}: ${bottom > 0 ? 'the model floats above' : 'the model sinks below'} the ground (y = 0).`);
    }
  }
  if (parts.length > 1) {
    const floating = parts.filter(p => Array.isArray(p.gaps) && !p.gaps.length && !p.open);
    if (floating.length) notes.push(`Not touching any other part: ${floating.map(p => p.id).join(', ')} (fine for a separate prop, wrong for a part that should be attached).`);
  }
  const open = parts.filter(p => p.open).map(p => p.id);
  if (open.length) notes.push(`Open surfaces (not solids): ${open.join(', ')}.`);
  const multi = parts.filter(p => p.pieces > 1).map(p => `${p.id} (${p.pieces})`);
  if (multi.length) notes.push(`Parts made of several separate pieces: ${multi.join(', ')}.`);
  if (compiled.triangles > 300000) notes.push(`${compiled.triangles} triangles is heavy: lower segments on round parts.`);
  return notes;
}
