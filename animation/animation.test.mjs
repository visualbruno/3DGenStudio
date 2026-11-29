// node animation/animation.test.mjs
//
// Plain-node tests, no harness - same convention as building/*.test.mjs.
// Fixtures are the bundled mesh2motion rigs in resources/animations (real
// skinned GLBs, one per species), so the labelling rules are checked against
// the shapes they were written for.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { loadRig, skinPositions, computeNodeWorlds } from './gltfRig.js';
import { describeRig } from './analyze.js';
import { inspectRig, deformationTest } from './inspect.js';
import { createPoseContext, buildPose } from './pose.js';
import { normalizeSpec, compileSpec, analyzeMotion, sampleChannel } from './compile.js';
import { writeClip, listClips, clipSampler, removeClip } from './glbAnimation.js';
import { openRig, renderRigViews, previewSpec, buildBase, buildLibraryDocument } from './index.js';
import { renameBones, namingScheme, addBone, splitBone, smoothWeights, rebuildWeights } from './rigEdit.js';
import { mapRigs } from './retarget.js';
import { readStaticMesh, soupGlb, islandLabels, planRigidRig, buildRigidRig } from './rigid.js';
import { analyzeShapeMesh, buildShapeRig, renderShapeAnalysis, stripSkin } from './shapeRig.js';
import { readMeshSoup, computeParts, describeParts, editParts, resolvePartBones } from './meshParts.js';
import { bindRigid } from './rigEdit.js';
import { serializeGlb } from '../meshPivot.js';
import { readAccessor } from '../meshRigTransfer.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = name => fs.readFileSync(path.join(ROOT, 'resources', 'animations', `${name}-animations.glb`));

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; }
  catch (err) { console.error(`FAIL  ${name}\n      ${err.stack || err.message}`); process.exitCode = 1; }
}

const rigs = {};
const get = (name) => {
  if (!rigs[name]) {
    const buffer = fixture(name);
    const rig = loadRig(buffer);
    rigs[name] = { buffer, rig, description: describeRig(rig) };
  }
  return rigs[name];
};
const labels = d => d.chains.map(c => c.label);
const kinds = (d, kind) => d.chains.filter(c => c.kind === kind).map(c => c.label).sort();

// ---- loading -----------------------------------------------------------------

test('rest pose re-skins onto the stored vertices (inverse binds read right)', () => {
  for (const name of ['fox', 'spider', 'dragon', 'human-base']) {
    const { rig } = get(name);
    const p = skinPositions(rig, null);
    let err = 0;
    for (let i = 0; i < p.length; i += 1) err = Math.max(err, Math.abs(p[i] - rig.geometry.positions[i]));
    assert.ok(err < 1e-4, `${name}: ${err}`);
  }
});

// ---- perception ----------------------------------------------------------------

test('fox: quadruped, four legs front/hind L/R, tail, ears on the head', () => {
  const { description: d } = get('fox');
  assert.equal(d.bodyPlan, 'quadruped');
  assert.equal(d.frame.forward, '+z');
  assert.deepEqual(kinds(d, 'leg'), ['leg_front_L', 'leg_front_R', 'leg_hind_L', 'leg_hind_R']);
  assert.ok(labels(d).includes('tail'));
  assert.ok(d.chains.find(c => c.label === 'leg_front_L').bones.includes('Front_Leg_Upper_L'), 'left is the creature\'s left');
  assert.ok(d.chains.some(c => c.kind === 'head_appendage' && c.bones.includes('Ear_L')));
});

test('spider: eight legs through the shared anchor stub, fangs on the head', () => {
  const { description: d } = get('spider');
  assert.equal(d.bodyPlan, '8-legged');
  assert.equal(kinds(d, 'leg').length, 8);
  assert.ok(d.chains.some(c => c.kind === 'head_appendage' && c.bones.includes('teeth_l')));
});

test('bird: legs close to the mid line are legs, not trunk; two wings', () => {
  const { description: d } = get('bird');
  assert.deepEqual(kinds(d, 'leg'), ['leg_L', 'leg_R']);
  assert.deepEqual(kinds(d, 'wing'), ['wing_L', 'wing_R']);
  assert.ok(d.chains.find(c => c.label === 'tail').bones.includes('tail_1'));
});

test('dragon: wings, four legs, horns are head appendages not arms', () => {
  const { description: d } = get('dragon');
  assert.equal(kinds(d, 'leg').length, 4);
  assert.equal(kinds(d, 'wing').length, 2);
  assert.equal(kinds(d, 'arm').length, 0);
  assert.ok(d.chains.some(c => c.kind === 'head_appendage' && c.bones.includes('horn_l')));
});

test('horse: a raised neck does not make it upright; the root stub does not steal the tail', () => {
  const { description: d } = get('horse');
  assert.equal(d.bodyPlan, 'quadruped');
  assert.ok(d.chains.find(c => c.label === 'tail').bones.includes('tail_1'));
});

test('human: upright biped with arms and legs', () => {
  const { description: d } = get('human-base');
  assert.equal(d.bodyPlan, 'biped (humanoid-like)');
  assert.deepEqual(kinds(d, 'arm'), ['arm_L', 'arm_R']);
  assert.ok(d.chains.find(c => c.label === 'arm_L').bones.includes('upperarm_l'));
});

test('kaiju: small front limbs off the ground are arms', () => {
  const { description: d } = get('kaiju');
  assert.deepEqual(kinds(d, 'arm'), ['arm_L', 'arm_R']);
  assert.deepEqual(kinds(d, 'leg'), ['leg_L', 'leg_R']);
});

test('snake: limbless', () => {
  assert.match(get('snake').description.bodyPlan, /limbless/);
});

test('a rig profile renames chains, moves bones and overrides the facing', () => {
  const { rig } = get('fox');
  const d = describeRig(rig, { chainRenames: { tail: 'brush' }, boneChains: { Chin: 'jaw' }, forward: '-z' });
  assert.ok(labels(d).includes('brush'));
  assert.ok(d.chains.find(c => c.label === 'jaw').bones.includes('Chin'));
  assert.equal(d.frame.forward, '-z');
});

// ---- inspection ---------------------------------------------------------------------

test('inspect: the bundled rigs are ready; a misplaced floor is flagged with its fix', () => {
  assert.notEqual(inspectRig(get('fox').rig, get('fox').description).verdict, 'fix before animating');
  const { rig, description } = get('fox');
  const lifted = { ...description, size: { ...description.size, groundY: 0.5 } };
  const report = inspectRig(rig, lifted);
  assert.ok(report.issues.some(i => i.check === 'pivot' && i.fixTool === 'move_mesh_pivot'));
});

// ---- posing ---------------------------------------------------------------------------

const tipOf = (rig, pose, bone) => new THREE.Vector3().setFromMatrixPosition(computeNodeWorlds(rig, pose)[rig.joints[rig.jointByName.get(bone)].node]);

test('controls are body-relative: "forward" moves a leg tip forward, "out" mirrors', () => {
  const { rig, description } = get('fox');
  const ctx = createPoseContext(rig, description);
  const rest = tipOf(rig, null, 'Front_Leg_Tip_L');
  const fwd = tipOf(rig, buildPose(ctx, { targets: { leg_front_L: { forward: 30 } } }).pose, 'Front_Leg_Tip_L');
  assert.ok(fwd.z - rest.z > 0.1, 'tip moves toward +z (the fox faces +z)');
  const out = buildPose(ctx, { targets: { leg_front_L: { out: 20 }, leg_front_R: { out: 20 } } }).pose;
  const l = tipOf(rig, out, 'Front_Leg_Tip_L');
  const r = tipOf(rig, out, 'Front_Leg_Tip_R');
  assert.ok(l.x > tipOf(rig, null, 'Front_Leg_Tip_L').x && r.x < tipOf(rig, null, 'Front_Leg_Tip_R').x, 'both legs splay away from the mid line');
  assert.ok(Math.abs(l.x + r.x) < 0.02, 'symmetric');
});

test('chain.* spreads the angle (a curl) and opposite values mirror', () => {
  const { rig, description } = get('fox');
  const ctx = createPoseContext(rig, description);
  const a = tipOf(rig, buildPose(ctx, { targets: { 'tail.*': { left: 50 } } }).pose, 'Tail_End');
  const b = tipOf(rig, buildPose(ctx, { targets: { 'tail.*': { left: -50 } } }).pose, 'Tail_End');
  assert.ok(a.x > 0.2 && Math.abs(a.x + b.x) < 1e-3);
});

test('unknown targets and degenerate controls are reported, not silently dropped', () => {
  const { rig, description } = get('fox');
  const ctx = createPoseContext(rig, description);
  const { warnings } = buildPose(ctx, { targets: { tentacle: { up: 10 }, leg_front_L: { bend: 5 } } });
  assert.ok(warnings.some(w => /Unknown pose target "tentacle"/.test(w)));
  assert.ok(warnings.some(w => /unknown control/.test(w)));
});

test('IK plants a foot while the body rises, and keeps the foot\'s orientation', () => {
  const { rig, description } = get('fox');
  const ctx = createPoseContext(rig, description);
  const chain = description.chains.find(c => c.label === 'leg_hind_L');
  const ankle = chain.bones[chain.bones.length - 2];
  const rest = tipOf(rig, null, ankle);
  const { pose } = buildPose(ctx, { root: { up: 0.15 }, ik: { leg_hind_L: {} } });
  assert.ok(tipOf(rig, pose, ankle).distanceTo(rest) < 0.01, 'ankle stays where it stood');
  const free = buildPose(ctx, { root: { up: 0.15 } }).pose;
  assert.ok(tipOf(rig, free, ankle).distanceTo(rest) > 0.1, 'without IK it would have lifted');
});

// ---- spec + compile -------------------------------------------------------------------

test('normalizeSpec rejects bad specs and warns about stray fields', () => {
  assert.ok(normalizeSpec({}).errors.length);
  const { errors, warnings } = normalizeSpec({ duration: 1, keys: [{ time: 0, neck: {}, pose: { tail: { wiggle: 1 } } }] });
  assert.equal(errors.length, 0);
  assert.ok(warnings.some(w => /top level/.test(w)));
  assert.ok(warnings.some(w => /unknown control "wiggle"/.test(w)));
});

test('looping channels wrap; non-looping hold their ends', () => {
  const pts = [{ time: 0, value: 10 }, { time: 0.5, value: -10 }];
  assert.equal(sampleChannel(pts, 0.5, { duration: 1, loop: true, interpolation: 'smooth' }), -10);
  assert.ok(Math.abs(sampleChannel(pts, 1, { duration: 1, loop: true, interpolation: 'smooth' }) - 10) < 1e-9);
  assert.equal(sampleChannel(pts, 0.9, { duration: 1, loop: false, interpolation: 'linear' }), -10);
});

const WAG = {
  name: 'wag', duration: 1, loop: true,
  keys: [
    { time: 0, pose: { 'tail.*': { left: 40 } } },
    { time: 0.5, pose: { 'tail.*': { left: -40 } } }
  ]
};

test('compile: frames, an exact loop seam, only moving bones get channels', () => {
  const { rig, description } = get('fox');
  const ctx = createPoseContext(rig, description);
  const { spec } = normalizeSpec(WAG);
  const compiled = compileSpec(ctx, spec);
  assert.equal(compiled.clip.times.length, 31);
  assert.equal(compiled.clip.rotations.size, description.chains.find(c => c.label === 'tail').bones.length);
  const analysis = analyzeMotion(ctx, compiled);
  assert.equal(analysis.loopSeamDeg, 0);
});

test('GLB round trip: written clip samples back to the compiled pose; spec rides along', () => {
  const { buffer, rig, description } = get('fox');
  const ctx = createPoseContext(rig, description);
  const { spec } = normalizeSpec(WAG);
  const compiled = compileSpec(ctx, spec);
  const out = writeClip(buffer, rig, compiled.clip, { spec });
  const clips = listClips(out);
  const mine = clips.find(c => c.name === 'wag');
  assert.ok(mine && mine.hasSpec && mine.spec.keys.length === 2);
  assert.equal(clips.length, listClips(buffer).length + 1, 'other clips kept');
  const rig2 = loadRig(out);
  const sampler = clipSampler(rig2, mine.index);
  const a = skinPositions(rig, compiled.poses[12]);
  const b = skinPositions(rig2, sampler.sample(compiled.clip.times[12]));
  let err = 0;
  for (let i = 0; i < a.length; i += 1) err = Math.max(err, Math.abs(a[i] - b[i]));
  assert.ok(err < 1e-5, `vertex error ${err}`);
  // Replacing keeps one clip of that name; removing takes it out.
  const again = writeClip(out, rig2, compiled.clip, { spec });
  assert.equal(listClips(again).filter(c => c.name === 'wag').length, 1);
  assert.equal(removeClip(again, 'wag').removed, 1);
});

test('treadmill walks are recognised as in-place cycles, not sliding', () => {
  const { rig, description } = openRig(fixture('horse'));
  const legs = { leg_hind_L: 0, leg_front_L: 0.25, leg_hind_R: 0.5, leg_front_R: 0.75 };
  const keys = new Map();
  const add = (u, chain, v) => {
    const t = Math.round((((u % 1) + 1) % 1) * 1000) / 1000;
    if (!keys.has(t)) keys.set(t, { time: t, ik: {} });
    keys.get(t).ik[chain] = v;
  };
  for (const [c, ph] of Object.entries(legs)) {
    add(ph, c, { forward: 0.2, up: 0 }); add(ph + 0.6, c, { forward: -0.2, up: 0 }); add(ph + 0.8, c, { forward: 0, up: 0.12 });
  }
  const r = previewSpec(rig, description, { name: 'walk', duration: 1, loop: true, interpolation: 'linear', keys: [...keys.values()] }, { frames: 2 });
  assert.ok(r.analysis.notes.some(n => /In-place cycle/.test(n)), JSON.stringify(r.analysis.notes));
  assert.ok(r.analysis.largestFrameStepDeg < 30, `step of ${r.analysis.largestFrameStepDeg} deg on ${r.analysis.largestFrameStepBone}`);
  assert.equal(r.analysis.pops.length, 0, JSON.stringify(r.analysis.pops));
  assert.equal(r.analysis.loopSeamDeg, 0);
  assert.ok(r.png.length > 1000);
});

test('a control keyed once while its target is keyed elsewhere is flagged', () => {
  const { rig, description } = get('fox');
  const ctx = createPoseContext(rig, description);
  const { spec } = normalizeSpec({ duration: 1, keys: [
    { time: 0, ik: { leg_hind_L: { forward: 0.1 } } },
    { time: 0.5, ik: { leg_hind_L: { forward: -0.1, up: 0.05 } } }
  ] });
  const { warnings } = compileSpec(ctx, spec);
  assert.ok(warnings.some(w => /leg_hind_L\.up is keyed only at 0\.5s/.test(w)), JSON.stringify(warnings));
});

// ---- layers ------------------------------------------------------------------------

test('layers: bad layers are errors, non-integer cycles on a loop warn', () => {
  assert.ok(normalizeSpec({ duration: 1, layers: [{ type: 'dance' }] }).errors.length);
  assert.ok(normalizeSpec({ duration: 1, layers: [{ type: 'wave' }] }).errors.some(e => /chain/.test(e)));
  const { errors, warnings, spec } = normalizeSpec({ duration: 1, loop: true, layers: [{ type: 'oscillate', target: 'tail', cycles: 1.5 }] });
  assert.equal(errors.length, 0);
  assert.equal(spec.keys.length, 0, 'keys are optional with layers');
  assert.ok(warnings.some(w => /whole number/.test(w)));
});

test('gait layer: one line walks a quadruped - treadmill, no pops, exact seam', () => {
  const { rig, description } = openRig(fixture('horse'));
  const r = previewSpec(rig, description, { name: 'walk', duration: 1.2, loop: true, layers: [{ type: 'gait' }] }, { frames: 2 });
  assert.equal(r.analysis.gaits[0].pattern, 'walk');
  assert.equal(r.analysis.gaits[0].legs.length, 4);
  assert.ok(r.analysis.notes.some(n => /In-place cycle/.test(n)), JSON.stringify(r.analysis.notes));
  assert.equal(r.analysis.pops.length, 0, JSON.stringify(r.analysis.pops));
  assert.equal(r.analysis.loopSeamDeg, 0);
  assert.ok(r.analysis.lowestPoint > -0.02);
});

test('gait layer: eight legs get a tripod gait within reach (no IK misses)', () => {
  const { rig, description } = get('spider');
  const r = previewSpec(rig, description, { name: 'scuttle', duration: 0.8, loop: true, layers: [{ type: 'gait', cycles: 2 }] }, { frames: 2 });
  assert.equal(r.analysis.gaits[0].pattern, 'tripod');
  assert.equal(r.analysis.gaits[0].legs.length, 8);
  assert.ok(!r.warnings.some(w => /missed/.test(w)), JSON.stringify(r.warnings));
  assert.equal(r.analysis.pops.length, 0, JSON.stringify(r.analysis.pops));
});

test('gait layer: a stride longer than the legs reach is reported', () => {
  const { rig, description } = get('spider');
  const r = previewSpec(rig, description, { name: 's', duration: 1, loop: true, layers: [{ type: 'gait', stride: 2 }] }, { frames: 1 });
  assert.ok(r.warnings.some(w => /longer than .* can reach/.test(w)), JSON.stringify(r.warnings));
});

test('gait travel forward moves the root (root motion) with feet planted in the world', () => {
  const { rig, description } = openRig(fixture('horse'));
  const ctx = createPoseContext(rig, description);
  const { spec } = normalizeSpec({ name: 'w', duration: 1.2, layers: [{ type: 'gait', travel: 'forward' }] });
  const c = compileSpec(ctx, spec);
  assert.ok(c.clip.translation, 'root translation track');
  const a = analyzeMotion(ctx, c);
  for (const [label, s] of Object.entries(a.contacts)) assert.ok(s.slide < 0.05, `${label} slides ${s.slide}`);
});

test('wave layer: chains run parent-first, so a snake wave travels head to tail', () => {
  const { description } = get('snake');
  const body = description.chains.find(c => c.label === 'body');
  assert.equal(body.bones[0], 'neck');
  const { rig } = get('snake');
  const r = previewSpec(rig, description, { name: 'slither', duration: 2, loop: true, layers: [{ type: 'wave', chain: 'body', control: 'left', amplitude: 12, waves: 1.5 }] }, { frames: 1 });
  assert.equal(r.analysis.loopSeamDeg, 0);
  assert.equal(r.analysis.pops.length, 0);
});

test('oscillate on root and a windowed layer contribute only inside the window', () => {
  const { rig, description } = get('fox');
  const ctx = createPoseContext(rig, description);
  const { spec } = normalizeSpec({ name: 'o', duration: 1, layers: [
    { type: 'oscillate', target: 'root', control: 'root.up', amplitude: 0.1, cycles: 1, phase: 0.25 },
    { type: 'oscillate', target: 'head', control: 'turn', amplitude: 30, start: 0.5, end: 1, fade: 0.1 }
  ] });
  const c = compileSpec(ctx, spec);
  assert.ok(c.clip.translation);
  const head = rig.jointByName.get(description.chains.find(ch => ch.label === 'head').bones[0]);
  const q = c.clip.rotations.get(head);
  const rest = rig.nodes[rig.joints[head].node].rest.r;
  const dot = f => Math.abs(q[f * 4] * rest.x + q[f * 4 + 1] * rest.y + q[f * 4 + 2] * rest.z + q[f * 4 + 3] * rest.w);
  assert.ok(1 - dot(5) < 1e-7, 'head at rest before the window');
  assert.ok(1 - dot(23) > 1e-4, 'head turns inside the window');
});

test('spring layer: the tail lags behind a turning body and the loop still closes', () => {
  const { rig, description } = get('fox');
  const ctx = createPoseContext(rig, description);
  const base = { name: 's', duration: 1, loop: true, keys: [{ time: 0, root: { turn: 25 } }, { time: 0.5, root: { turn: -25 } }] };
  const stiff = compileSpec(ctx, normalizeSpec(base).spec);
  const floppy = compileSpec(ctx, normalizeSpec({ ...base, layers: [{ type: 'spring', chain: 'tail', stiffness: 0.1, damping: 0.2 }] }).spec);
  const tip = rig.jointByName.get('Tail_End');
  const at = (c, f) => tipOf(rig, c.poses[f], 'Tail_End');
  assert.ok(at(stiff, 8).distanceTo(at(floppy, 8)) > 0.02, 'the spring changes the tail');
  assert.ok(stiff.clip.rotations.size < floppy.clip.rotations.size || floppy.clip.rotations.has(tip));
  assert.ok(analyzeMotion(ctx, floppy).loopSeamDeg < 0.5);
});

// ---- phase 3: rig prep, retargeting, library, rigid rigs ------------------------------

const restError = (buffer) => {
  const r = loadRig(buffer);
  const p = skinPositions(r, null);
  let e = 0;
  for (let i = 0; i < p.length; i += 1) e = Math.max(e, Math.abs(p[i] - r.geometry.positions[i]));
  return e;
};

test('rename: semantic names keep every chain label; mixamo is refused on a quadruped', () => {
  const { buffer, rig, description } = get('fox');
  const map = namingScheme(rig, description, 'semantic');
  const out = renameBones(buffer, map);
  assert.ok(out.renamed.length > 30);
  const d2 = describeRig(loadRig(out.buffer));
  assert.deepEqual(d2.chains.map(c => c.label), description.chains.map(c => c.label));
  assert.throws(() => namingScheme(rig, description, 'mixamo'), /humanoid/);
});

test('rename: mixamo names a humanoid hand thumb-first and the arm from the hand back', () => {
  const { rig, description } = get('human-base');
  const m = namingScheme(rig, description, 'mixamo');
  assert.equal(m.pelvis, 'mixamorig:Hips');
  assert.equal(m.hand_l, 'mixamorig:LeftHand');
  assert.equal(m.thumb_01_l, 'mixamorig:LeftHandThumb1');
  assert.equal(m.index_01_l, 'mixamorig:LeftHandIndex1');
  assert.equal(m.thigh_r, 'mixamorig:RightUpLeg');
});

test('add_bone / split_bone keep the rest pose exact and the new bones move vertices', () => {
  const { buffer, rig } = get('fox');
  const tip = new THREE.Vector3().setFromMatrixPosition(rig.inverseBind[rig.jointByName.get('Tail_End')].clone().invert());
  const mid = new THREE.Vector3().setFromMatrixPosition(rig.inverseBind[rig.jointByName.get('Tail_Mid.001')].clone().invert());
  const added = addBone(buffer, { parent: 'Tail_End', name: 'Tail_Extra', position: tip.clone().add(tip.clone().sub(mid).multiplyScalar(0.6)) });
  assert.ok(added.moved > 0);
  assert.ok(restError(added.buffer) < 1e-4);
  const split = splitBone(buffer, { bone: 'Tail_Base', parts: 3 });
  assert.equal(split.added.length, 2);
  assert.ok(restError(split.buffer) < 1e-4);
  const r = loadRig(split.buffer);
  assert.equal(r.joints[r.joints[r.jointByName.get(split.child)].parent].name, split.added[1], 'child re-parented under the last new bone');
  const ctx = createPoseContext(r, describeRig(r));
  const moved = skinPositions(r, buildPose(ctx, { targets: { [split.added[0]]: { left: 40 } } }).pose);
  let mv = 0;
  for (let i = 0; i < moved.length; i += 1) mv = Math.max(mv, Math.abs(moved[i] - r.geometry.positions[i]));
  assert.ok(mv > 0.1, `new joint moves the tail (${mv})`);
});

test('rebind_weights: smoothing and rebuilding keep the rest pose; rebuild never leaks across the body', () => {
  const { buffer, rig, description } = get('fox');
  assert.ok(restError(smoothWeights(buffer, { iterations: 2 }).buffer) < 1e-4);
  const rebuilt = rebuildWeights(buffer, { description });
  assert.ok(restError(rebuilt.buffer) < 1e-4);
  const r = loadRig(rebuilt.buffer);
  const leaks = inspectRig(r, describeRig(r), { deformation: false }).issues.filter(i => i.check === 'weights');
  assert.equal(leaks.length, 0, JSON.stringify(leaks));
  assert.ok(rebuilt.bonesUsed > 20);
  assert.ok(rig.joints.length === r.joints.length, 'skeleton unchanged');
});

test('deformation test: hand-made reference rigs pass', () => {
  for (const name of ['fox', 'human-base', 'spider']) {
    const { rig, description } = get(name);
    const d = deformationTest(rig, description);
    assert.ok(d.tested > 10);
    assert.ok(!d.problems.some(p => p.severity === 'warning'), `${name}: ${JSON.stringify(d.problems.slice(0, 2))}`);
  }
});

test('retarget by body chains: horse clip onto the fox, across names and bone counts', () => {
  const target = { rig: get('fox').rig, description: get('fox').description };
  const source = openRig(fixture('horse'));
  const base = buildBase(target, source, { clip: 'Walk' }, { loop: true });
  assert.ok(base.report.mappedBones > 30);
  assert.ok(base.report.chains.some(c => c.target === 'leg_front_L' && c.source === 'leg_front_L'));
  const r = previewSpec(target.rig, target.description, { name: 'w', duration: base.duration, loop: true, base: { library: 'horse', clip: 'Walk' } }, { frames: 2 }, { base });
  assert.ok(r.analysis.animatedBones > 20);
  assert.ok(Math.abs(r.analysis.lowestPoint) < 0.02, `floor alignment: lowest ${r.analysis.lowestPoint}`);
});

test('retarget chainMap: four spider leg pairs fall back onto two fox leg pairs by order', () => {
  const target = { rig: get('spider').rig, description: get('spider').description };
  const source = { rig: get('fox').rig, description: get('fox').description };
  const { chains } = mapRigs(source, source.description, target, target.description);
  const legs = Object.fromEntries(chains.filter(c => c.target.startsWith('leg_')).map(c => [c.target, c.source]));
  assert.equal(legs.leg_1_L, 'leg_front_L');
  assert.equal(legs.leg_4_L, 'leg_hind_L');
  assert.throws(() => mapRigs(source, source.description, target, target.description, { chainMap: { tail: 'nope' } }), /no chain "nope"/);
});

test('library document: version 2, pre-order bones, sanitised node-name tracks', () => {
  const { buffer, rig, description } = get('fox');
  const ctx = createPoseContext(rig, description);
  const { spec } = normalizeSpec(WAG);
  const out = writeClip(buffer, rig, compileSpec(ctx, spec).clip, { spec });
  const r = loadRig(out);
  const idx = listClips(out).find(c => c.name === 'wag').index;
  const doc = buildLibraryDocument(r, idx);
  assert.equal(doc.version, 2);
  assert.equal(doc.bones[0].parent, -1);
  assert.ok(doc.bones.every((b, i) => b.parent < i), 'parents precede children');
  assert.ok(doc.clip.tracks.every(t => /\.(quaternion|position)$/.test(t.name)));
  assert.ok(doc.clip.tracks.some(t => t.name === 'Tail_Mid001.quaternion'), 'names sanitised like GLTFLoader ("Tail_Mid.001" -> "Tail_Mid001")');
});

test('rigid rig: separate box parts become a hinged skeleton that walks', () => {
  const box = (cx, cy, cz, sx, sy, sz) => {
    const g = new THREE.BoxGeometry(sx, sy, sz).translate(cx, cy, cz);
    return { p: Float32Array.from(g.attributes.position.array), i: Uint32Array.from(g.index.array) };
  };
  const boxes = [box(0, 1.25, 0, 0.6, 0.7, 0.35), box(0, 0.85, 0, 0.5, 0.12, 0.3), box(0, 1.74, 0, 0.3, 0.28, 0.3),
    box(0.15, 0.58, 0, 0.2, 0.42, 0.2), box(0.15, 0.2, 0, 0.18, 0.38, 0.18), box(-0.15, 0.58, 0, 0.2, 0.42, 0.2), box(-0.15, 0.2, 0, 0.18, 0.38, 0.18)];
  let vo = 0;
  const pos = [];
  const idx = [];
  for (const b of boxes) { pos.push(...b.p); idx.push(...Array.from(b.i, k => k + vo)); vo += b.p.length / 3; }
  const glb = soupGlb({ positions: Float32Array.from(pos), indices: Uint32Array.from(idx), vertexCount: vo });
  const mesh = readStaticMesh(glb);
  const plan = planRigidRig(mesh, islandLabels(mesh));
  assert.equal(plan.parts.length, 7);
  const { buffer } = buildRigidRig(mesh, plan);
  assert.ok(restError(buffer) < 1e-5);
  const { rig, description } = openRig(buffer);
  assert.equal(description.chains.filter(c => c.kind === 'leg').length, 2, JSON.stringify(description.chains.map(c => c.label)));
  const r = previewSpec(rig, description, { name: 'w', duration: 1, loop: true, layers: [{ type: 'gait' }] }, { frames: 1 });
  assert.equal(r.analysis.pops.length, 0);
  assert.ok(Object.values(r.analysis.contacts).every(c => c.treadmillSpeed), JSON.stringify(r.analysis.contacts));
  assert.throws(() => readStaticMesh(fixture('fox')), /already rigged/);
});

test('rig views render a PNG with a legend', () => {
  const { rig, description } = get('spider');
  const r = renderRigViews(rig, description, { views: ['top'], size: 128 });
  assert.equal(r.png.readUInt32BE(0), 0x89504e47);
  assert.equal(r.legend.length, description.chains.length);
});

// ---- shape rigging (build_rig) -----------------------------------------------------------
// The curve-skeleton payloads in testdata/ were recorded from the Mesh Tools
// service (/meshes/shape-skeleton) on the stripped fixtures, so these run with
// no Python. Re-record them if the skeleton algorithm changes.
const shapePayload = name => JSON.parse(fs.readFileSync(path.join(ROOT, 'animation', 'testdata', `${name}.shape-skeleton.json`), 'utf8'));
const shapeBuilds = {};
const shapeBuild = (name, options = {}) => {
  const key = `${name}|${JSON.stringify(options)}`;
  if (!shapeBuilds[key]) {
    const bare = stripSkin(fixture(name === 'human' ? 'human-base' : name));
    const built = buildShapeRig(bare, shapePayload(name === 'human' ? 'human-base' : name), options);
    shapeBuilds[key] = { built, ...openRig(built.buffer, built.profile) };
  }
  return shapeBuilds[key];
};
// Mean nearest-point distance between two chains' centre lines, / body size.
const chainGap = (a, b, label) => {
  const line = ({ rig, description }) => {
    const c = description.chains.find(x => x.label === label);
    if (!c) return null;
    const P = restWorlds(rig);
    // The chain's own joints only: a hand-made rig may hang its pelvis from a
    // floor-level root bone, which is not where the spine is.
    return c.bones.map(n => P[rig.jointByName.get(n)]);
  };
  const la = line(a);
  const lb = line(b);
  if (!la || !lb) return Infinity;
  const near = (p, set) => Math.min(...set.map(q => p.distanceTo(q)));
  const d = (la.reduce((s, p) => s + near(p, lb), 0) + lb.reduce((s, p) => s + near(p, la), 0)) / (la.length + lb.length);
  return d / Math.max(a.description.size.height, a.description.size.length);
};
function restWorlds(rig) {
  const worlds = computeNodeWorlds(rig, null);
  return rig.joints.map(j => new THREE.Vector3().setFromMatrixPosition(worlds[j.node]));
}

test('stripSkin: bind-pose geometry, no skeleton, no clips, materials kept', () => {
  const original = fixture('fox');
  const before = loadRig(original);
  const bare = stripSkin(original);
  assert.throws(() => loadRig(bare), /no skeleton/);
  const mesh = readStaticMesh(bare);
  assert.equal(mesh.vertexCount, before.geometry.vertexCount);
  assert.ok(!(mesh.json.animations || []).length);
  assert.equal((mesh.json.materials || []).length, (before.json.materials || []).length);
});

test('shape rig: a stripped human comes back a Mixamo humanoid, chains on the hand-made ones', () => {
  const { built, rig, description } = shapeBuild('human');
  assert.equal(built.template, 'humanoid');
  assert.equal(built.naming, 'mixamo');
  for (const name of ['Hips', 'Spine', 'Neck', 'Head', 'LeftUpLeg', 'LeftLeg', 'LeftFoot', 'RightArm', 'RightForeArm', 'RightHand']) {
    assert.ok(rig.jointByName.has(`mixamorig:${name}`), `missing mixamorig:${name}`);
  }
  assert.equal(rig.joints[rig.jointRoots[0]].name, 'mixamorig:Hips');
  assert.match(description.bodyPlan, /humanoid/);
  const gt = get('human-base');
  for (const label of ['leg_L', 'leg_R', 'arm_L', 'arm_R', 'spine']) {
    const gap = chainGap(gt, { rig, description }, label);
    assert.ok(gap < 0.06, `${label} is ${(gap * 100).toFixed(1)}% of body size from the hand-made chain`);
  }
  // Separate pieces (61 on this mesh) must not make the shoulders stretch.
  assert.equal(deformationTest(rig, description).problems.length, 0);
});

test('shape rig: a stripped horse is a quadruped with its legs, tail, neck and head where the artist put them', () => {
  const { rig, description } = shapeBuild('horse');
  assert.equal(description.bodyPlan, 'quadruped');
  const labels = description.chains.map(c => c.label);
  for (const l of ['spine', 'tail', 'neck', 'head', 'leg_front_L', 'leg_front_R', 'leg_hind_L', 'leg_hind_R']) assert.ok(labels.includes(l), `${l} missing: ${labels}`);
  const gt = get('horse');
  for (const l of ['leg_front_L', 'leg_hind_R', 'tail']) assert.ok(chainGap(gt, { rig, description }, l) < 0.06, l);
  assert.deepEqual(new Set(description.chains.filter(c => c.contact).map(c => c.label)), new Set(['leg_front_L', 'leg_front_R', 'leg_hind_L', 'leg_hind_R']));
  assert.equal(deformationTest(rig, description).problems.length, 0);
  // The labels are stored, so later tools read exactly this body.
  assert.ok(Array.isArray(shapeBuild('horse').built.profile.chains));
});

test('shape rig: a stripped spider gets eight legs numbered front to back', () => {
  const { description } = shapeBuild('spider');
  assert.equal(description.bodyPlan, '8-legged');
  for (const side of ['L', 'R']) for (let i = 1; i <= 4; i += 1) assert.ok(description.chains.some(c => c.label === `leg_${i}_${side}`), `leg_${i}_${side}`);
});

test('shape rig: labels without a side get one from the geometry; only:true drops what was not named', () => {
  const bare = stripSkin(fixture('spider'));
  const payload = shapePayload('spider');
  const look = analyzeShapeMesh(bare, payload);
  const legIds = look.table.filter(b => b.kind === 'leg').map(b => b.id);
  assert.equal(legIds.length, 8);
  const built = buildShapeRig(bare, payload, { only: true, branches: Object.fromEntries(legIds.map(id => [String(id), 'leg'])) });
  const { description } = openRig(built.buffer, built.profile);
  const legs = description.chains.filter(c => c.kind === 'leg').map(c => c.label).sort();
  assert.deepEqual(legs, ['leg_1_L', 'leg_1_R', 'leg_2_L', 'leg_2_R', 'leg_3_L', 'leg_3_R', 'leg_4_L', 'leg_4_R']);
  // Unnamed limbs (the fangs) are gone; the trunk that joins the legs stays.
  assert.ok(!description.chains.some(c => /appendage/.test(c.label)), description.chains.map(c => c.label).join(' '));
  // Each leg is on the side its name says.
  const lateral = description.frame.vectors.left;
  for (const c of description.chains.filter(x => x.kind === 'leg')) {
    const sign = Math.sign(c.tip[2]);
    assert.equal(sign, c.label.endsWith('_L') ? 1 : -1, `${c.label} tip ${c.tip} (left axis ${lateral})`);
  }
});

test('explicit profile chains: describe_rig reads them as built, and a split bone stays in its chain', () => {
  const { built } = shapeBuild('horse');
  const tail = built.profile.chains.find(c => c.label === 'tail');
  const { buffer } = splitBone(built.buffer, { bone: tail.bones[0], parts: 2 });
  const { description } = openRig(buffer, built.profile);
  const after = description.chains.find(c => c.label === 'tail');
  assert.equal(after.bones.length, tail.bones.length + 1);
  assert.equal(after.bones[1], `${tail.bones[0]}_2`);
});

test('shape analysis renders a numbered PNG and numbers every branch once', () => {
  const look = analyzeShapeMesh(stripSkin(fixture('horse')), shapePayload('horse'));
  const ids = look.table.map(b => b.id);
  assert.equal(new Set(ids).size, ids.length);
  const png = renderShapeAnalysis(look.mesh, look.table, look.pass.description, { shape: look.shape, views: ['left'], size: 160 });
  assert.equal(png.readUInt32BE(0), 0x89504e47);
});

// ---- mesh parts (describe_mesh / edit_mesh_parts / binding parts) ----------------------

// A low-poly "robot" of named nodes: a body box, a head child (rotated,
// scaled), two arms sharing ONE mesh (the right one mirrored) and a floor.
function robotGlb() {
  const geoms = [new THREE.BoxGeometry(1, 1.2, 0.6), new THREE.SphereGeometry(0.3, 12, 8), new THREE.BoxGeometry(0.8, 0.2, 0.2), new THREE.BoxGeometry(3, 0.05, 3)];
  const chunks = [];
  let length = 0;
  const bufferViews = [];
  const accessors = [];
  const push = (typed, type, comps, minmax) => {
    const bytes = Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength);
    const pad = (4 - (length % 4)) % 4;
    if (pad) { chunks.push(Buffer.alloc(pad)); length += pad; }
    bufferViews.push({ buffer: 0, byteOffset: length, byteLength: bytes.length });
    chunks.push(bytes);
    length += bytes.length;
    const accessor = { bufferView: bufferViews.length - 1, componentType: typed instanceof Float32Array ? 5126 : 5123, count: typed.length / comps, type };
    if (minmax) {
      accessor.min = [0, 1, 2].map(c => Math.min(...Array.from({ length: typed.length / 3 }, (_, i) => typed[i * 3 + c])));
      accessor.max = [0, 1, 2].map(c => Math.max(...Array.from({ length: typed.length / 3 }, (_, i) => typed[i * 3 + c])));
    }
    accessors.push(accessor);
    return accessors.length - 1;
  };
  const meshes = geoms.map((g, i) => ({ primitives: [{ attributes: {
    POSITION: push(new Float32Array(g.attributes.position.array), 'VEC3', 3, true),
    NORMAL: push(new Float32Array(g.attributes.normal.array), 'VEC3', 3)
  }, indices: push(new Uint16Array(g.index.array), 'SCALAR', 1), material: i === 3 ? 1 : 0 }] }));
  const json = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0, 4] }],
    nodes: [
      { name: 'Body', mesh: 0, translation: [0, 1.0, 0], children: [1, 2, 3] },
      { name: 'Head', mesh: 1, translation: [0, 0.9, 0], rotation: new THREE.Quaternion().setFromEuler(new THREE.Euler(0, Math.PI / 4, 0)).toArray(), scale: [1.2, 1.2, 1.2] },
      { name: 'ArmL', mesh: 2, translation: [0.9, 0.3, 0] },
      { name: 'ArmR', mesh: 2, translation: [-0.9, 0.3, 0], scale: [-1, 1, 1] },
      { name: 'Floor', mesh: 3, translation: [0, 0.025, 0] }
    ],
    meshes, accessors, bufferViews, buffers: [{ byteLength: 0 }], materials: [{ name: 'Robot' }, { name: 'Ground' }]
  };
  const bin = Buffer.concat(chunks);
  json.buffers[0].byteLength = bin.length;
  return serializeGlb(json, bin);
}
const nodeBox = (buffer, name) => {
  const soup = readMeshSoup(buffer);
  const range = soup.ranges.find(r => soup.json.nodes[r.nodeIndex].name === name);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let v = range.offset; v < range.offset + range.count; v += 1) for (let c = 0; c < 3; c += 1) {
    min[c] = Math.min(min[c], soup.positions[v * 3 + c]); max[c] = Math.max(max[c], soup.positions[v * 3 + c]);
  }
  return { min, max };
};

test('mesh parts: named nodes are parts; low-poly plates touching face to face count as touching; a floor plate is a base', () => {
  const d = describeParts(robotGlb(), { image: false });
  assert.equal(d.by, 'node');
  const byName = Object.fromEntries(d.parts.map(p => [p.name, p]));
  assert.deepEqual(Object.keys(byName).sort(), ['ArmL', 'ArmR', 'Body', 'Floor', 'Head']);
  assert.deepEqual([...byName.Body.touches].sort(), [byName.ArmL.id, byName.ArmR.id, byName.Head.id].sort());
  assert.ok(byName.Floor.base && byName.Floor.floating);
  assert.ok(!byName.ArmL.floating);
  assert.ok(d.hints.some(h => /Flat plate/.test(h)));
});

test('mesh parts: a generated-style mesh reads by islands, specks follow their part, ids survive stripSkin', () => {
  const buffer = fixture('human-base');
  const info = computeParts(readMeshSoup(buffer));
  assert.equal(info.by, 'island');
  assert.equal(info.parts.length, 5); // body, two legs, two arms (the fingers are specks of the arms)
  assert.ok(info.specks.count > 20 && info.parts.filter(p => p.specks).length === 2);
  const again = computeParts(readMeshSoup(stripSkin(buffer)));
  assert.deepEqual(Array.from(again.partOfTri), Array.from(info.partOfTri));
});

test('mesh parts: edits delete, move, mirror and separate in world space, keep winding, and compact the file', () => {
  const glb = robotGlb();
  const ids = Object.fromEntries(describeParts(glb, { image: false }).parts.map(p => [p.name, p.id]));
  const { buffer, report } = editParts(glb, {}, {
    delete: [ids.Floor],
    transform: [{ parts: [ids.Head], scale: 2, pivot: 'base' }, { parts: [ids.ArmR], translate: [0, 0.5, 0] }, { parts: [ids.ArmL], mirror: 'x', pivot: [0, 0, 0] }],
    separate: [{ parts: [ids.ArmR], name: 'ArmR_sep' }],
    rename: { [ids.Body]: 'Torso' }
  });
  assert.equal(report.removedTriangles, 12);
  const names = readMeshSoup(buffer).ranges.map(r => readMeshSoup(buffer).json.nodes[r.nodeIndex].name);
  assert.deepEqual(names.sort(), ['ArmL', 'ArmR_sep', 'Head', 'Torso']);
  const head = nodeBox(buffer, 'Head');
  assert.ok(Math.abs(head.min[1] - 1.54) < 0.01 && Math.abs(head.max[1] - 2.98) < 0.01, `head ${head.min[1]}..${head.max[1]}`);
  const armR = nodeBox(buffer, 'ArmR_sep');
  assert.ok(Math.abs(armR.min[1] - 1.7) < 0.01 && armR.max[0] < -0.49);
  const armL = nodeBox(buffer, 'ArmL'); // mirrored to the other side
  assert.ok(armL.max[0] < -0.49);
  // Every triangle still faces the way its normals say (mirrors and baked
  // negative-scale nodes flip the winding).
  const soup = readMeshSoup(buffer);
  const { json, bin } = soup;
  for (const range of soup.ranges) {
    const prim = json.meshes[range.meshIndex].primitives[range.primitiveIndex];
    const P = readAccessor(json, bin, prim.attributes.POSITION).values;
    const N = readAccessor(json, bin, prim.attributes.NORMAL).values;
    const I = readAccessor(json, bin, prim.indices).values;
    for (let t = 0; t < I.length; t += 3) {
      const [a, b, c] = [I[t], I[t + 1], I[t + 2]];
      const u = [0, 1, 2].map(k => P[b * 3 + k] - P[a * 3 + k]);
      const v = [0, 1, 2].map(k => P[c * 3 + k] - P[a * 3 + k]);
      const face = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      const dot = [0, 1, 2].reduce((s, k) => s + face[k] * (N[a * 3 + k] + N[b * 3 + k] + N[c * 3 + k]), 0);
      assert.ok(dot > 0, `${json.nodes[range.nodeIndex].name}: triangle ${t / 3} faces against its normals`);
    }
  }
  assert.ok(!json.meshes.some(m => !(json.nodes || []).some(n => n.mesh === json.meshes.indexOf(m))), 'unused meshes are pruned');
  assert.ok(buffer.length < glb.length + 4096, 'deleted and superseded bytes leave the file');
});

test('mesh parts: binding a part to a chain uses the bone it holds with; auto weighs by surface', () => {
  const buffer = fixture('human-base');
  const soup = readMeshSoup(buffer);
  const info = computeParts(soup);
  const opened = openRig(buffer);
  const rightArm = info.parts.findIndex(p => p.centre[0] < -0.3);
  const leftArm = info.parts.findIndex(p => p.centre[0] > 0.3 && p.max[1] > 1.3);
  const groups = resolvePartBones(soup, info, { [rightArm]: 'arm_R', [leftArm]: 'auto' }, opened);
  assert.equal(groups[0].bone, 'hand_r'); // not the middle-finger tip the arm chain ends in
  assert.equal(groups[1].bone, 'upperarm_l'); // not a finger: fingers are dense, not big
  const { buffer: out, bound } = bindRigid(buffer, groups, soup.ranges);
  assert.equal(bound[0].bone, 'hand_r');
  const after = describeParts(out, { rig: openRig(out), image: false });
  assert.deepEqual(after.parts[rightArm].bones, [{ bone: 'hand_r', chain: 'arm_R', share: 1 }]);
  assert.throws(() => resolvePartBones(soup, info, { 9: 'auto' }, opened), /no part 9/);
});

console.log(`${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
