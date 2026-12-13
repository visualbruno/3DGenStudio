// Plain-node tests for the modeling kernel: node modeling/modeling.test.mjs
import assert from 'node:assert/strict';
import { renderTile } from '../animation/render.js';
import { parseGlb } from '../meshPivot.js';
import { VIEW_BASES } from './geom.js';
import {
  applyEdits, compareWithReferences, compileModel, emptyModel, evaluateExpression, modelChecks, modelingGuide,
  OPS, readModelDoc, renderModel, summarizeCompile, validateOp, writeModelGlb
} from './index.js';
import { frameFor, gatherDraw, mergeItems } from './view.js';

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}\n${err.stack}`);
    process.exitCode = 1;
  }
}

const near = (a, b, eps = 1e-3) => Math.abs(a - b) <= eps;
const build = async (ops, params = {}) => {
  const { doc, rejected } = applyEdits(emptyModel(), { ops, params });
  assert.deepEqual(rejected, [], JSON.stringify(rejected));
  return compileModel(doc, { inspect: true });
};
const part = (compiled, id) => compiled.parts.find(p => p.id === id);
const opReport = (compiled, id) => compiled.ops.find(r => r.id === id);

await test('expressions', () => {
  assert.equal(evaluateExpression('$W / 2 - 0.01', { W: 0.5 }), 0.24);
  assert.equal(evaluateExpression('2 ^ 3 + -1', {}), 7);
  assert.ok(near(evaluateExpression('sin(30) * max(1, 2)', {}), 1));
  assert.throws(() => evaluateExpression('$NOPE', { W: 1 }), /W/);
  assert.throws(() => evaluateExpression('process.exit()', {}));
});

await test('validation names the mistake', () => {
  assert.match(validateOp({ id: 'a', op: 'cube', size: 1 })[0], /use "box"/);
  assert.match(validateOp({ id: 'a', op: 'box', size: [1, 1, 1], colour: '#ff0000' })[0], /did you mean "color"/);
  assert.match(validateOp({ id: 'a', op: 'extrude', depth: 1 }).join(), /needs "profile"/);
  assert.match(validateOp({ id: 'a', op: 'box', size: [1, 1] })[0], /size must be/);
  assert.deepEqual(validateOp({ id: 'a', op: 'box', size: ['$W', 1, 1] }), []);
});

await test('applyEdits replaces by id, removes, keeps order', () => {
  let { doc } = applyEdits(emptyModel(), { ops: [{ id: 'a', op: 'sphere', radius: 1 }, { id: 'b', op: 'sphere', radius: 2 }] });
  ({ doc } = applyEdits(doc, { ops: [{ id: 'a', op: 'box', size: [1, 1, 1] }, { id: 'c', op: 'sphere', radius: 3 }], remove: ['b'], params: { W: 2 } }));
  assert.deepEqual(doc.ops.map(o => `${o.id}:${o.op}`), ['a:box', 'c:sphere']);
  assert.equal(doc.params.W, 2);
  ({ doc } = applyEdits(doc, { params: { W: null } }));
  assert.equal(doc.params.W, undefined);
});

await test('every op is documented and buildable fields are typed', () => {
  const guide = modelingGuide();
  for (const name of Object.keys(OPS)) assert.ok(guide.includes(`- ${name} ->`), `guide misses ${name}`);
  for (const spec of Object.values(OPS)) for (const [f, def] of Object.entries(spec.fields)) assert.ok(def.type, `${spec.name}.${f}`);
});

await test('primitives have the right volume and placement', async () => {
  const c = await build([
    { id: 'b', op: 'box', size: [1, 2, 3], at: [5, 0, 0] },
    { id: 's', op: 'sphere', radius: 1, segments: 64 },
    { id: 'cy', op: 'cylinder', radius: 0.5, height: 2, segments: 64, at: [0, 5, 0] }
  ]);
  assert.ok(near(part(c, 'b').volume, 6));
  assert.deepEqual(part(c, 'b').bounds.min, [4.5, -1, -1.5]);
  assert.ok(near(part(c, 's').volume, 4 / 3 * Math.PI, 0.05));
  assert.ok(near(part(c, 'cy').volume, Math.PI * 0.25 * 2, 0.02));
});

await test('tube and sweep caps close the solid (winding)', async () => {
  const c = await build([
    { id: 'p', op: 'tube', points: [[0, 0, 0], [0, 1, 0], [1, 2, 0]], radius: 0.1 },
    { id: 'pr', op: 'rect', size: [0.2, 0.1] },
    { id: 's', op: 'sweep', profile: 'pr', points: [[0, 0, 0], [1, 0, 0], [2, 0.5, 1]], at: [3, 0, 0] },
    { id: 'ring', op: 'sweep', profile: 'pr', points: [[1, 0, 0], [0, 0, 1], [-1, 0, 0], [0, 0, -1]], closed: true, at: [6, 0, 0] },
    { id: 'hole', op: 'box', size: [0.5, 0.5, 0.5] },
    { id: 'cut_tube', op: 'cut', from: 'p', with: ['hole'] }
  ]);
  for (const id of ['s', 'ring', 'cut_tube']) {
    assert.ok(opReport(c, id).ok, `${id}: ${opReport(c, id).error}`);
    assert.ok(part(c, id).volume > 0, `${id} has positive volume`);
  }
  // The straight sweep: 0.2 x 0.1 rectangle over a ~2.6 m path.
  assert.ok(part(c, 's').volume > 0.04 && part(c, 's').volume < 0.07, `sweep volume ${part(c, 's').volume}`);
});

await test('mirror and negative scale keep solids outward', async () => {
  const c = await build([
    { id: 'b', op: 'box', size: [0.2, 0.2, 0.2], at: [1, 0, 0], output: false },
    { id: 'm', op: 'mirror', of: 'b', axis: 'x', keep: true },
    { id: 'n', op: 'box', size: [0.2, 0.2, 0.2], scale: [-1, 1, 1], at: [0, 3, 0] }
  ]);
  assert.ok(near(part(c, 'm').volume, 0.016));
  assert.deepEqual(part(c, 'm').size, [2.2, 0.2, 0.2]);
  assert.ok(near(part(c, 'n').volume, 0.008));
});

await test('booleans, symmetric extrude, lathe, failures propagate', async () => {
  const c = await build([
    { id: 'outline', op: 'polygon', points: [[0.3, 1], [0.3, 0], [0, 0]], symmetric: true },
    { id: 'slab', op: 'extrude', profile: 'outline', depth: 0.1, view: 'front' },
    { id: 'side', op: 'polygon', points: [[0.05, 1], [0.05, 0], [-0.05, 0], [-0.05, 0.5]] },
    { id: 'side_slab', op: 'extrude', profile: 'side', depth: 1, view: 'left' },
    { id: 'both', op: 'intersect', of: ['slab', 'side_slab'] },
    { id: 'vase_p', op: 'polygon', points: [[0, 0], [0.1, 0], [0.12, 0.2], [0, 0.2]] },
    { id: 'vase', op: 'lathe', profile: 'vase_p', at: [2, 0, 0] },
    { id: 'broken', op: 'cut', from: 'nope', with: ['vase'] },
    { id: 'after', op: 'union', of: ['broken', 'vase'] }
  ]);
  assert.deepEqual(part(c, 'both').size.map(v => Math.round(v * 100) / 100), [0.6, 1, 0.1]);
  // The left view sees +X as screen-left... the side profile's u runs along -Z.
  const sideB = opReport(c, 'side_slab').bounds;
  assert.ok(near(sideB.max[2] - sideB.min[2], 0.1) && near(sideB.max[0] - sideB.min[0], 1));
  assert.equal(opReport(c, 'broken').ok, false);
  assert.match(opReport(c, 'after').error, /broken/);
  assert.ok(part(c, 'vase'), 'a failed consumer does not hide its inputs');
  assert.ok(c.failed === 2);
});

await test('dependency order, cycles and duplicate ids', async () => {
  const { doc } = applyEdits(emptyModel(), { ops: [
    { id: 'u', op: 'union', of: ['a', 'b'] },
    { id: 'a', op: 'sphere', radius: 0.5 },
    { id: 'b', op: 'sphere', radius: 0.5, at: [0.6, 0, 0] },
    { id: 'x', op: 'union', of: ['y', 'a'] },
    { id: 'y', op: 'union', of: ['x', 'b'] }
  ] });
  const c = await compileModel(doc);
  assert.ok(opReport(c, 'u').ok);
  assert.match(opReport(c, 'x').error, /circular/);
});

await test('glb round trip keeps the doc and one node per part', async () => {
  const c = await build([
    { id: 'seat', op: 'box', size: [0.4, 0.04, 0.4], at: [0, 0.45, 0], color: '#8b5a2b' },
    { id: 'leg', op: 'cylinder', radius: 0.02, height: 0.45, at: [[0.17, 0.225, 0.17], [-0.17, 0.225, 0.17]], color: '#333333', metallic: 1 },
    { id: 'cloth', op: 'plane', size: [0.4, 0.4], at: [0, 0.48, 0] }
  ], { H: 0.45 });
  const glb = writeModelGlb(c);
  const { json, bin } = parseGlb(glb);
  assert.deepEqual(json.nodes.map(n => n.name), ['seat', 'leg', 'cloth']);
  assert.equal(json.materials.find(m => m.name === 'cloth_2s').doubleSided, true);
  assert.equal(json.materials.find(m => m.name === 'leg').pbrMetallicRoughness.metallicFactor, 1);
  assert.ok(bin.length >= json.buffers[0].byteLength);
  const doc = readModelDoc(glb);
  assert.equal(doc.params.H, 0.45);
  assert.equal(doc.ops.length, 3);
  assert.equal(readModelDoc(Buffer.from('nope')), null);
  // An empty model still writes a valid file.
  const empty = await compileModel(emptyModel());
  assert.equal(parseGlb(writeModelGlb(empty)).json.nodes.length, 0);
});

await test('crease normals: box corners split, sphere stays smooth', async () => {
  const c = await build([
    { id: 'b', op: 'box', size: [1, 1, 1] },
    { id: 's', op: 'sphere', radius: 1, segments: 24, at: [3, 0, 0] }
  ]);
  const b = part(c, 'b').primitives[0];
  assert.equal(b.positions.length / 3, 24, 'a box has 4 vertices per face');
  const s = part(c, 's').primitives[0];
  for (let i = 0; i < s.positions.length; i += 3) {
    const p = [s.positions[i] - 3, s.positions[i + 1], s.positions[i + 2]];
    const len = Math.hypot(...p);
    const d = (p[0] * s.normals[i] + p[1] * s.normals[i + 1] + p[2] * s.normals[i + 2]) / len;
    assert.ok(d > 0.97, 'sphere normals point outward');
  }
});

await test('render and self-compare', async () => {
  const c = await build([
    { id: 'body', op: 'box', size: [0.4, 1, 0.3], at: [0, 0.5, 0], color: '#3366cc' },
    { id: 'head', op: 'sphere', radius: 0.15, at: [0, 1.15, 0], color: '#cc9966' },
    { id: 'arm', op: 'capsule', radius: 0.05, from: [0.25, 0.9, 0], to: [0.45, 0.5, 0], color: '#3366cc' }
  ]);
  const view = renderModel(c, { views: ['front', 'left', 'top', 'three_quarter'], mode: 'parts' });
  assert.ok(view.png.length > 1000);
  // A "photo" of the model from the front on a white background; the arm is
  // on the object's left (+X), which the FRONT camera sees on screen-RIGHT.
  const merged = mergeItems(gatherDraw(c));
  const basis = VIEW_BASES.front;
  const f = frameFor(basis, merged.positions, 1.3);
  const tile = renderTile({ positions: merged.positions, indices: merged.indices, vertexColours: merged.colours, basis, extent: f, size: 300, showGround: false });
  const rgba = new Uint8Array(tile.img.length);
  for (let i = 0; i < tile.img.length; i += 4) {
    const bg = tile.img[i] === 24 && tile.img[i + 1] === 26 && tile.img[i + 2] === 30; // renderer background
    rgba[i] = bg ? 255 : tile.img[i]; rgba[i + 1] = bg ? 255 : tile.img[i + 1]; rgba[i + 2] = bg ? 255 : tile.img[i + 2]; rgba[i + 3] = 255;
  }
  const image = { width: 300, height: 300, rgba };
  const same = compareWithReferences(c, [{ view: 'front', assetId: 1, image }]);
  assert.ok(same.views[0].match > 0.9, `self match ${same.views[0].match}`);
  assert.ok(same.png.length > 1000);
  // Without the arm, the reference shows material the model lacks on screen-right.
  const noArm = await build([
    { id: 'body', op: 'box', size: [0.4, 1, 0.3], at: [0, 0.5, 0] },
    { id: 'head', op: 'sphere', radius: 0.15, at: [0, 1.15, 0] }
  ]);
  const diff = compareWithReferences(noArm, [{ view: 'front', assetId: 1, image }]);
  assert.ok(diff.views[0].match < same.views[0].match);
  assert.ok(diff.views[0].hints.join(' ').length > 0);
  assert.ok(/taller|wider/.test(diff.views[0].hints.join(' ')), diff.views[0].hints.join(' | '));
});

await test('summary and checks', async () => {
  const c = await build([
    { id: 'base', op: 'box', size: [1, 0.1, 1], at: [0, 0.05, 0] },
    { id: 'float', op: 'sphere', radius: 0.1, at: [0, 1, 0] }
  ]);
  const s = summarizeCompile(c);
  assert.equal(s.parts.length, 2);
  const notes = modelChecks(c);
  assert.ok(notes.some(n => /float/.test(n)), notes.join(' | '));
});

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
