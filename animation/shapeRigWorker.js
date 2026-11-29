// Worker-thread entry for analyze_shape / build_rig (see runShapeRigTask).
//
// Rigging a 300k-triangle generated mesh is seconds of synchronous work -
// perception, weight binding with visibility rays, the bend test, the images.
// Over /mcp and for the in-app "Animate with AI" agent these tools run INSIDE
// the app's backend process, so on the main thread they would freeze every
// request it serves; they also outlived the backend's 5 s keep-alive, so the
// save that followed was written into a socket the server had closed
// (ECONNABORTED). Everything CPU-bound runs here; the tool only does I/O.
import { Buffer } from 'node:buffer';
import { parentPort, workerData } from 'node:worker_threads';
import { analyzeShapeMesh, branchTable, buildShapeRig, renderShapeAnalysis } from './shapeRig.js';
import { openRig, renderRigViews, inspectRig } from './index.js';
import { restJointWorlds } from './gltfRig.js';
import { readMeshSoup, computeParts, describeParts, editParts, resolvePartBones, checkPartIds } from './meshParts.js';
import { bindRigid } from './rigEdit.js';
import { readStaticMesh, soupGlb } from './rigid.js';

const toBuffer = bytes => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function analyze({ buffer, payload, options, numberAll }) {
  const a = analyzeShapeMesh(toBuffer(buffer), payload, options);
  const d = a.pass.description;
  const png = renderShapeAnalysis(a.mesh, a.table, d, { shape: a.shape, numberAll, numberDetails: numberAll });
  return {
    png,
    table: a.table,
    template: a.template,
    collapsed: Boolean(a.shape.core?.collapsed),
    detached: a.shape.detached.length,
    loopsCut: a.shape.cut.length,
    description: { bodyPlan: d.bodyPlan, forward: d.frame.forward, forwardReason: d.frame.forwardReason, size: d.size }
  };
}

// Parts bound to ONE bone after the build: { id: "rigid" | "auto" | bone | chain }.
// ("exclude" parts are only left out of the shape reading.)
function bindBuiltParts(source, built, parts, reading) {
  const assign = Object.fromEntries(Object.entries(parts || {}).filter(([, v]) => v && v !== 'exclude'));
  if (!Object.keys(assign).length) return null;
  const soup = readMeshSoup(source);
  const info = computeParts(soup, reading || {});
  const groups = resolvePartBones(soup, info, assign, openRig(built.buffer, built.profile));
  const result = bindRigid(built.buffer, groups, soup.ranges);
  built.buffer = result.buffer;
  return result.bound;
}

function build({ buffer, payload, options, parts, reading }) {
  const source = toBuffer(buffer);
  const built = buildShapeRig(source, payload, options);
  const partsBound = parts ? bindBuiltParts(source, built, parts, reading) : null;
  const { rig, description } = openRig(built.buffer, built.profile);
  const report = inspectRig(rig, description, { deformation: true });
  // Name the two ends of the body on the image: a head on the tail is the
  // mistake to catch at a glance (it also swaps every left and right).
  const P = restJointWorlds(rig).map(m => [m.elements[12], m.elements[13], m.elements[14]]);
  const ends = description.chains.filter(c => c.kind === 'head' || c.kind === 'tail').map(c => ({
    p: P[rig.jointByName.get(c.bones[c.bones.length - 1])], text: c.kind, colour: [255, 255, 255]
  }));
  const rendered = renderRigViews(rig, description, { skeleton: true, labels: ends });
  return {
    buffer: built.buffer,
    profile: built.profile,
    template: built.template,
    naming: built.naming,
    bones: built.bones,
    chains: built.chains,
    weights: built.weights,
    notes: built.notes,
    collapsed: Boolean(built.analysis.shape.core?.collapsed),
    table: branchTable(built.analysis.shape, built.analysis.pass),
    png: rendered.png,
    legend: rendered.legend,
    report: { verdict: report.verdict, issues: report.issues, stats: report.stats },
    description: { bodyPlan: description.bodyPlan, forward: description.frame.forward },
    ...(partsBound ? { partsBound } : {})
  };
}

// The shape soup WITHOUT some parts, for the shape skeleton (build_rig parts).
function partsMask({ buffer, reading, exclude }) {
  const source = toBuffer(buffer);
  const soup = readMeshSoup(source);
  const info = computeParts(soup, reading || {});
  checkPartIds(info, exclude);
  const drop = new Set(exclude);
  const mesh = readStaticMesh(source);
  if (mesh.triCount !== soup.triCount) throw new Error('The part reading and the shape reading disagree on the triangle count.');
  const kept = [];
  for (let t = 0; t < soup.triCount; t += 1) if (!drop.has(info.partOfTri[t])) kept.push(t);
  if (kept.length < 0.05 * soup.triCount) throw new Error('Leaving those parts out leaves almost nothing to read as a body.');
  const indices = new Uint32Array(kept.length * 3);
  kept.forEach((t, i) => {
    indices[i * 3] = mesh.indices[t * 3]; indices[i * 3 + 1] = mesh.indices[t * 3 + 1]; indices[i * 3 + 2] = mesh.indices[t * 3 + 2];
  });
  return { glb: soupGlb({ ...mesh, indices, triCount: kept.length }) };
}

function rigOf(buffer, profile) {
  try { return openRig(buffer, profile || null); } catch { return null; }
}

function describe({ buffer, reading, profile, highlight }) {
  const source = toBuffer(buffer);
  const opened = rigOf(source, profile);
  return describeParts(source, { ...(reading || {}), rig: opened, frame: opened?.description.frame.vectors || null, highlight });
}

function edit({ buffer, reading, ops, profile }) {
  const { buffer: out, report } = editParts(toBuffer(buffer), reading || {}, ops || {});
  const opened = rigOf(out, profile);
  // The parts AFTER the edit, renumbered: what the next call has to address.
  const after = describeParts(out, { ...(reading || {}), rig: opened, frame: opened?.description.frame.vectors || null });
  return { buffer: out, report, after };
}

function bindParts({ buffer, reading, assign, profile }) {
  const source = toBuffer(buffer);
  const soup = readMeshSoup(source);
  const info = computeParts(soup, reading || {});
  const groups = resolvePartBones(soup, info, assign, openRig(source, profile || null));
  const result = bindRigid(source, groups, soup.ranges);
  return { buffer: result.buffer, bound: result.bound, skipped: result.skipped };
}

const TASKS = { build, analyze, partsMask, describe, edit, bindParts };

try {
  const run = TASKS[workerData.task];
  if (!run) throw new Error(`Unknown rigging task "${workerData.task}".`);
  const result = run(workerData);
  parentPort.postMessage({ type: 'done', result });
} catch (err) {
  parentPort.postMessage({ type: 'error', message: err?.message || String(err) });
}
