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
export { compareWithReferences, decodeImage } from './reference.js';
export { modelingGuide, vocabularyLine } from './guide.js';
export { OPS, OP_NAMES, FAMILIES } from './ops.js';
export { evaluateExpression } from './expr.js';

/**
 * The compact result a tool returns after a compile: what the AI needs to
 * decide its next step, without the whole op table (inspect_model has that).
 */
export function summarizeCompile(compiled) {
  const problems = compiled.ops.filter(r => !r.ok).map(r => ({ id: r.id, op: r.op, error: r.error }));
  const warnings = compiled.ops.filter(r => r.warnings?.length).map(r => ({ id: r.id, warnings: r.warnings }));
  return {
    name: compiled.doc.name,
    ops: compiled.doc.ops.length,
    parts: compiled.parts.map(p => ({ id: p.id, name: p.name, triangles: p.triangles, size: p.size, center: p.bounds ? p.bounds.min.map((v, i) => Math.round(((v + p.bounds.max[i]) / 2) * 1e4) / 1e4) : null })),
    triangles: compiled.triangles,
    size: compiled.size,
    bounds: compiled.bounds,
    ...(problems.length ? { problems } : {}),
    ...(warnings.length ? { warnings } : {})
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
