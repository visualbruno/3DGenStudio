// Plain-node tests for the modeling kernel: node modeling/modeling.test.mjs
import assert from 'node:assert/strict';
import { renderTile } from '../animation/render.js';
import { parseGlb } from '../meshPivot.js';
import { VIEW_BASES } from './geom.js';
import {
  applyEdits, compareWithReferences, compileModel, decodeImage, emptyModel, evaluateExpression, focusBox, modelChecks, modelingGuide,
  OPS, readModelDoc, renderModel, setScriptRunner, summarizeCompile, validateOp, writeModelGlb
} from './index.js';
import { guideTopics } from './guide.js';
import { frameFor, gatherDraw, mergeItems } from './view.js';
import {
  blendField, closestSurfacePoint, extractSurface, meshDistanceField, sdfCappedCone, sdfForest, sdfRoundBox, sdfRoundCone,
  sdfSphere, sdfTorusZ, sdfTransform, sdfTube, sdfUnion, traceRay
} from './sdf.js';
import { withKernel } from './kernel.js';
import { beautySetup, CAMERA_NAMES, renderShots, resolveLook, shotCamera, SKY_NAMES } from './render.js';
import { MATERIAL_NAMES, materialFromSettings, partMaterial } from './materials.js';
import { generateTextures, materialTextures, PATTERN_NAMES } from './textures.js';
import { BOX_FRAMES, boxAxis, projectPrimitive } from './uv.js';
import { decodePng } from '../vfx/png.js';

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
  const guide = modelingGuide('full');
  for (const name of Object.keys(OPS)) assert.ok(guide.includes(`- ${name} ->`), `guide misses ${name}`);
  // Every answer an agent gets stays far below what Claude Code keeps in the
  // conversation (~50 KB: a bigger tool result is saved to a file it cannot read).
  const overview = modelingGuide();
  assert.ok(overview.length < 12000, `overview is ${overview.length} chars`);
  for (const name of Object.keys(OPS)) assert.ok(overview.includes(name), `the topic index misses ${name}`);
  for (const t of guideTopics()) {
    assert.ok(overview.includes(`- ${t}:`) || t === 'conventions', `the topic index misses ${t}`);
    assert.ok(modelingGuide(t).length < 30000, `topic ${t}`);
  }
  assert.ok(modelingGuide(guideTopics().join(',')).length < 31000, 'many topics at once are capped');
  assert.match(modelingGuide(guideTopics().join(',')), /Not included.*ask for/);
  assert.ok(modelingGuide('organic, character,script').includes('SCRIPT - Blender Python'));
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
  const glb = await writeModelGlb(c);
  const { json, bin } = parseGlb(glb);
  assert.deepEqual(json.nodes.map(n => n.name), ['seat', 'leg', 'cloth']);
  assert.equal(json.materials.find(m => m.name === 'cloth_2s').doubleSided, true);
  // Plain parts are textured too: a one-colour ORM image carries the metalness.
  const leg = json.materials.find(m => m.name === 'leg');
  const ormImage = json.images[json.textures[leg.pbrMetallicRoughness.metallicRoughnessTexture.index].source];
  const view = json.bufferViews[ormImage.bufferView];
  assert.equal(ormImage.mimeType, 'image/png');
  const orm = decodePng(bin.subarray(view.byteOffset, view.byteOffset + view.byteLength));
  assert.equal(orm.rgba[2], 255, 'metallic 1 in the blue channel');
  assert.ok(json.meshes.every(m => m.primitives.every(p => p.attributes.TEXCOORD_0 !== undefined && p.attributes.TANGENT !== undefined)));
  assert.ok(bin.length >= json.buffers[0].byteLength);
  const doc = readModelDoc(glb);
  assert.equal(doc.params.H, 0.45);
  assert.equal(doc.ops.length, 3);
  assert.equal(readModelDoc(Buffer.from('nope')), null);
  // An empty model still writes a valid file.
  const empty = await compileModel(emptyModel());
  assert.equal(parseGlb(await writeModelGlb(empty)).json.nodes.length, 0);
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
  // Four tiles a view (reference, model, outlines, overlay) and a world grid.
  assert.match(same.views[0].grid, /^x across -?[\d.]+\.\.[\d.]+, y up/);
  // Zoomed onto the head: the same fit, a bigger picture of it.
  const zoom = compareWithReferences(c, [{ view: 'front', assetId: 1, image }], { focus: focusBox(c, ['head']), size: 200 });
  assert.ok(zoom.views[0].match > 0.85, `zoomed self match ${zoom.views[0].match}`);
  assert.ok(zoom.views[0].look && /grid lines every 0\.0\d/.test(zoom.views[0].grid), zoom.views[0].grid);
  const pngWidth = buf => buf.readUInt32BE(16);
  assert.ok(pngWidth(zoom.png) >= 4 * 200 && pngWidth(zoom.png) < 4 * 200 + 20, `sheet width ${pngWidth(zoom.png)}`);
  assert.throws(() => focusBox(c, ['nope']), /no built shape named "nope"/);
  const zoomed = renderModel(c, { views: ['front', 'left'], focus: focusBox(c, ['arm']), grid: true, size: 200 });
  assert.ok(pngWidth(zoomed.png) >= 400 && pngWidth(zoomed.png) < 420);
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

// ---- organic (Step 2) ----

await test('exact fields agree with the meshes they stand for', async () => {
  await withKernel((k) => {
    const meshField = (m) => {
      const g = m.getMesh();
      const n = g.vertProperties.length / g.numProp;
      const p = new Float64Array(n * 3);
      for (let i = 0; i < n; i += 1) for (let c = 0; c < 3; c += 1) p[i * 3 + c] = g.vertProperties[i * g.numProp + c];
      return meshDistanceField(p, Uint32Array.from(g.triVerts));
    };
    const cases = [
      ['sphere', sdfSphere(0.3), k.Manifold.sphere(0.3, 96)],
      ['capsule', sdfRoundCone([0, -0.2, 0], [0.1, 0.3, 0], 0.15, 0.08), k.Manifold.hull([k.Manifold.sphere(0.15, 96).translate([0, -0.2, 0]), k.Manifold.sphere(0.08, 96).translate([0.1, 0.3, 0])])],
      ['box', sdfRoundBox([0.3, 0.2, 0.1], 0), k.Manifold.cube([0.6, 0.4, 0.2], true)],
      ['frustum', sdfCappedCone([0, 0, -0.2], [0, 0, 0.2], 0.2, 0.1), k.Manifold.cylinder(0.4, 0.2, 0.1, 128, true)],
      ['torus', sdfTorusZ(0.3, 0.08), k.CrossSection.circle(0.08, 64).translate([0.3, 0]).revolve(128)]
    ];
    let seed = 7;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
    for (const [name, field, solid] of cases) {
      const mesh = meshField(solid);
      for (let i = 0; i < 300; i += 1) {
        const x = rnd() * 1, y = rnd() * 1, z = rnd() * 1;
        const a = field.distance(x, y, z), b = mesh.distance(x, y, z);
        assert.ok(Math.abs(a - b) < 0.004, `${name} at ${[x, y, z].map(v => v.toFixed(3))}: exact ${a.toFixed(4)} mesh ${b.toFixed(4)}`);
      }
    }
  });
});

await test('field transforms, tube fields and inside culling', () => {
  // A sphere scaled by 2 and moved: exact surface, distances from the scale.
  const f = sdfTransform(sdfSphere(1), [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 1, 0, 0, 1]);
  assert.ok(near(f.distance(1, 0, 0), -2) && near(f.distance(4, 0, 0), 1));
  // A non-uniform scale keeps the zero set exact.
  const e = sdfTransform(sdfSphere(1), [1, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  assert.ok(near(e.distance(0, 0.5, 0), 0) && near(e.distance(1, 0, 0), 0) && e.distance(0, 0.6, 0) > 0);
  // Deep inside a many-segment tube, the distance is the radius - not cut
  // short by box culling (that bug made limbs lumpy).
  const pts = Array.from({ length: 20 }, (_, i) => [0, i * 0.05, 0]);
  const tube = sdfTube(pts, pts.map(() => 0.04), false);
  for (let y = 0.1; y < 0.85; y += 0.07) assert.ok(near(tube.distance(0, y, 0), -0.04, 1e-6), `tube axis at ${y}: ${tube.distance(0, y, 0)}`);
  // Flat ends like the tube mesh, not round ones.
  assert.ok(near(tube.distance(0, -0.01, 0), 0.01, 1e-6));
});

await test('blend extraction is a closed 2-manifold with few triangles', async () => {
  const two = blendField([
    sdfTransform(sdfSphere(0.1), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -0.08, 0, 0, 1]),
    sdfTransform(sdfSphere(0.1), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.08, 0, 0, 1])
  ], 0.05);
  const out = extractSurface(two, { cell: 0.01 });
  assert.equal(out.method, 'nets');
  await withKernel((k) => {
    const mesh = new k.Mesh({ numProp: 3, vertProperties: Float32Array.from(out.positions), triVerts: out.indices });
    const m = new k.Manifold(mesh);
    assert.equal(m.genus(), 0);
    assert.equal(m.decompose().length, 1);
    // Two overlapping unit spheres: ~0.0074 m^3 as a union; the blend fills the waist.
    assert.ok(m.volume() > 0.0074 && m.volume() < 0.0095, `volume ${m.volume()}`);
  });
  // Two sheets in one cell (legs a cell apart) still give a valid mesh.
  const legs = blendField([sdfRoundCone([-0.021, 0, 0], [-0.021, 0.5, 0], 0.02, 0.02), sdfRoundCone([0.021, 0, 0], [0.021, 0.5, 0], 0.02, 0.02)], 0);
  const out2 = extractSurface(legs, { cell: 0.011 });
  await withKernel((k) => {
    const m = new k.Manifold(new k.Mesh({ numProp: 3, vertProperties: Float32Array.from(out2.positions), triVerts: out2.indices }));
    assert.ok(m.volume() > 0, 'legs mesh is a valid solid');
  });
});

await test('blend op: one smooth part, carve, cache, nested blends', async () => {
  const ops = [
    { id: 'torso', op: 'capsule', radius: 0.12, from: [0, 0.9, 0], to: [0, 1.3, 0] },
    { id: 'arm', op: 'tube', points: [[0.1, 1.3, 0], [0.5, 1.1, 0]], radius: [0.045, 0.03] },
    { id: 'arms', op: 'mirror', of: 'arm', axis: 'x' },
    { id: 'hole', op: 'sphere', radius: 0.03, at: [0, 1.2, 0.12] },
    { id: 'body', op: 'blend', of: ['torso', 'arms'], radius: 0.03, carve: ['hole'], color: '#c9814b' }
  ];
  const t0 = Date.now();
  const c = await build(ops);
  const first = Date.now() - t0;
  const body = part(c, 'body');
  assert.ok(body, 'body is a part');
  assert.equal(c.parts.length, 1, 'inputs are consumed');
  assert.equal(body.pieces, 1);
  assert.ok(body.triangles > 1000 && body.triangles < 40000, `triangles ${body.triangles}`);
  assert.ok(opReport(c, 'body').detail > 0, 'the report says which detail was used');
  // Carving dug in: the union without the hole is bigger.
  const plain = await build(ops.map(o => (o.id === 'body' ? { ...o, carve: undefined } : o)));
  assert.ok(part(plain, 'body').volume > body.volume, 'carve removed volume');
  // Same inputs again: served from the cache, much faster.
  const t1 = Date.now();
  await build(ops);
  assert.ok(Date.now() - t1 < Math.max(200, first / 2), `cached rebuild ${Date.now() - t1} ms vs ${first} ms`);
  // A blend can feed a bigger blend.
  const nested = await build([...ops, { id: 'head', op: 'sphere', radius: 0.1, at: [0, 1.5, 0] }, { id: 'all', op: 'blend', of: ['body', 'head'], radius: 0.04 }]);
  assert.equal(part(nested, 'all').pieces, 1);
  // A thin input is flagged.
  const thin = await build([{ id: 'a', op: 'sphere', radius: 0.5 }, { id: 'wire', op: 'tube', points: [[0, 0, 0], [1, 0, 0]], radius: 0.002 }, { id: 'b', op: 'blend', of: ['a', 'wire'] }]);
  assert.ok(opReport(thin, 'b').warnings.some(w => /thinner than 2x detail/.test(w)), JSON.stringify(opReport(thin, 'b').warnings));
});

await test('loft: volumes, hollow shells, profiles, validation', async () => {
  const c = await build([
    { id: 'cyl', op: 'loft', axis: 'y', smooth: false, segments: 96, sections: [{ at: [0, 0, 0], radius: 0.1 }, { at: [0, 0.5, 0], radius: 0.1 }] },
    { id: 'shell', op: 'loft', axis: 'y', smooth: false, segments: 96, hollow: 0.01, sections: [{ at: [1, 0, 0], radius: 0.1 }, { at: [1, 0.5, 0], radius: 0.1 }] },
    { id: 'cup', op: 'loft', axis: 'y', smooth: false, segments: 96, hollow: 0.01, open: 'end', sections: [{ at: [2, 0, 0], radius: 0.1 }, { at: [2, 0.5, 0], radius: 0.1 }] },
    { id: 'bent', op: 'loft', sections: [{ at: [3, 0, 0], size: [0.1, 0.06] }, { at: [3.2, 0.2, 0], size: [0.08, 0.05] }, { at: [3.5, 0.25, 0], size: [0.05, 0.03], square: 1 }] },
    { id: 'star', op: 'polygon', points: [[0, 1], [0.3, 0.3], [1, 0], [0.3, -0.3], [0, -1], [-0.3, -0.3], [-1, 0], [-0.3, 0.3]] },
    { id: 'starloft', op: 'loft', profile: 'star', axis: 'y', sections: [{ at: [4, 0, 0], size: [0.2, 0.2] }, { at: [4, 0.3, 0], size: [0.3, 0.3], rotate: 45 }] }
  ]);
  assert.equal(c.failed, 0, JSON.stringify(c.ops.filter(o => o.error)));
  const area = Math.PI * 0.1 * 0.1;
  assert.ok(near(part(c, 'cyl').volume, area * 0.5, 0.0005), `cylinder ${part(c, 'cyl').volume}`);
  // Open both ends: a pipe, wall 0.01.
  const pipe = Math.PI * (0.1 * 0.1 - 0.09 * 0.09) * 0.5;
  assert.ok(near(part(c, 'shell').volume, pipe, 0.0004), `pipe ${part(c, 'shell').volume} vs ${pipe}`);
  // A cup keeps a bottom: more than the pipe, open at the top only.
  assert.ok(part(c, 'cup').volume > part(c, 'shell').volume + 0.0001, 'the cup has a bottom');
  for (const id of ['cyl', 'shell', 'cup', 'bent', 'starloft']) assert.equal(part(c, id).pieces, 1, id);
  // Bad sections are refused with the expected format.
  assert.match(validateOp({ id: 'x', op: 'loft', sections: [{ at: [0, 0, 0], width: 1 }, { at: [0, 1, 0], radius: 1 }] })[0], /sections must be/);
  assert.match(validateOp({ id: 'x', op: 'loft', sections: [{ at: [0, 0, 0], radius: 1 }] })[0], /2 or more/);
  assert.match(validateOp({ id: 'x', op: 'metaball', of: ['a'] })[0], /use "blend"/);
});

await test('tube radii blend smoothly; aspect makes an oval', async () => {
  const c = await build([
    { id: 'taper', op: 'tube', smooth: true, segments: 64, points: [[0, 0, 0], [0, 0.5, 0], [0, 1, 0]], radius: [0.1, 0.05, 0.02] },
    { id: 'oval', op: 'tube', segments: 96, points: [[1, 0, 0], [1, 0, 1]], radius: 0.1, aspect: 0.5 }
  ]);
  // The oval: pi * a * b * length.
  assert.ok(near(part(c, 'oval').volume, Math.PI * 0.1 * 0.05 * 1, 0.0003), `oval ${part(c, 'oval').volume}`);
  // Horizontal tube: aspect flattens it top to bottom.
  assert.ok(near(part(c, 'oval').size[1], 0.1, 0.002) && near(part(c, 'oval').size[0], 0.2, 0.002), JSON.stringify(part(c, 'oval').size));
  // Linear radius steps between control points, not nearest-point stairs: the
  // smooth taper is a frustum pair, ~pi/3 h (r1^2 + r1 r2 + r2^2) per span.
  const frusta = (r1, r2, h) => (Math.PI / 3) * h * (r1 * r1 + r1 * r2 + r2 * r2);
  const want = frusta(0.1, 0.05, 0.5) + frusta(0.05, 0.02, 0.5);
  assert.ok(Math.abs(part(c, 'taper').volume - want) / want < 0.03, `taper ${part(c, 'taper').volume} vs ${want}`);
});

await test('guide documents the organic family', () => {
  const g = modelingGuide('organic');
  assert.ok(/ORGANIC RECIPE/.test(g) && /- blend -> shape/.test(g) && /- loft -> shape/.test(g), g.slice(0, 400));
  assert.ok(/aspect/.test(modelingGuide('solids')));
});

await test('shaded renders: faces turned away are darker', () => {
  const tile = renderTile({
    positions: Float32Array.from([-1, -1, 0, 1, -1, 0, 0, 1, 0, -1, -1, 0, 0, 1, 0, -1, 1, -1.5]),
    indices: Uint32Array.from([0, 1, 2, 3, 4, 5]),
    basis: VIEW_BASES.front, extent: { cx: 0, cy: 0, half: 1.2 }, size: 64, showGround: false, label: ''
  });
  const at = (x, y) => tile.img[(y * 64 + x) * 4];
  // Right of centre: the plane facing the camera; far left: the tilted one.
  assert.ok(at(40, 40) !== at(8, 20), `flat ${at(40, 40)} vs tilted ${at(8, 20)}`);
});

const partPositions = (compiled, id) => {
  const out = [];
  for (const it of gatherDraw(compiled)) if (it.part.id === id) for (let i = 0; i < it.prim.positions.length; i += 3) out.push([it.prim.positions[i], it.prim.positions[i + 1], it.prim.positions[i + 2]]);
  return out;
};

await test('surface tools: rays, closest points, stroke forest', () => {
  const ball = sdfTransform(sdfSphere(0.1), [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1, 0, 1]);
  const hit = traceRay(ball, [0.02, 1, 1], [0, 0, -1], 2);
  assert.ok(hit.hit && near(hit.point[2], Math.sqrt(0.01 - 0.0004), 1e-4), JSON.stringify(hit));
  assert.equal(traceRay(ball, [0.5, 1, 1], [0, 0, -1], 2).hit, false);
  const close = closestSurfacePoint(ball, [0, 1.3, 0]);
  assert.ok(near(close[1], 1.1, 1e-4), JSON.stringify(close));
  // The forest blends exactly like the flat blend near the surface and stays
  // a lower bound far away (the mesher only skips space with it).
  const groups = [];
  for (let g = 0; g < 12; g += 1) {
    const segs = [];
    for (let j = 0; j < 6; j += 1) segs.push(sdfRoundCone([g * 0.02, j * 0.03, 0], [g * 0.02 + 0.005, (j + 1) * 0.03, 0.01], 0.008, 0.006));
    groups.push(segs);
  }
  const k = 0.006;
  const forest = sdfForest(groups, k), flat = blendField(groups.map(segs => sdfUnion(segs)), k);
  const nearest = sdfUnion(groups.flat());
  let nearCount = 0;
  for (let i = 0; i < 400; i += 1) {
    const p = [Math.sin(i * 1.3) * 0.15 + 0.11, Math.cos(i * 0.7) * 0.12 + 0.09, Math.sin(i * 2.1) * 0.05];
    const a = forest.distance(...p), b = flat.distance(...p);
    if (nearest.distance(...p) <= 2 * k) { nearCount += 1; assert.ok(near(a, b, 1e-9), `near ${a} vs ${b}`); }
    else assert.ok(a <= b + 1e-9 && a >= b - k, `far ${a} vs ${b}`);
  }
  assert.ok(nearCount > 20, `${nearCount} samples near the surface`);
});

await test('sculpt: strokes drawn in a view carve, add and warn on misses', async () => {
  const ball = { id: 'ball', op: 'sphere', radius: 0.1, at: [0, 1, 0] };
  const sculpt = strokes => build([ball, { id: 'head', op: 'sculpt', of: 'ball', strokes, color: '#c9a07a' }]);
  const carved = await sculpt([{ brush: 'carve', radius: 0.012, points: [[-0.05, 1], [0, 0.99], [0.05, 1]] }]);
  const added = await sculpt([{ brush: 'add', radius: 0.012, points: [[-0.05, 1], [0, 0.99], [0.05, 1]] }]);
  const smoothed = await sculpt([{ brush: 'smooth', radius: 0.02, points: [[0, 1]] }]);
  assert.equal(part(carved, 'head').pieces, 1);
  const v = c => part(c, 'head').volume;
  assert.ok(v(carved) < v(smoothed) && v(smoothed) < v(added), `${v(carved)} < ${v(smoothed)} < ${v(added)}`);
  // The groove is on the FRONT (+Z) surface, where the front view sees it.
  const front = partPositions(carved, 'head').filter(p => Math.abs(p[0]) < 0.01 && Math.abs(p[1] - 0.99) < 0.004 && p[2] > 0);
  assert.ok(front.length && Math.max(...front.map(p => p[2])) < 0.1 - 0.004, 'the carve dug into the front');
  // The same stroke from the back digs the other side; 3-D points need no view.
  const back = await build([ball, { id: 'head', op: 'sculpt', of: 'ball', view: 'back', strokes: [{ brush: 'carve', radius: 0.012, points: [[-0.05, 1], [0.05, 1]] }] }]);
  const rear = partPositions(back, 'head').filter(p => Math.abs(p[0]) < 0.01 && Math.abs(p[1] - 1) < 0.004 && p[2] < 0);
  assert.ok(Math.min(...rear.map(p => p[2])) > -0.1 + 0.004, 'the back carve dug into the back');
  const in3d = await sculpt([{ brush: 'add', radius: 0.01, points: [[0, 1.1, 0], [0.02, 1.098, 0]] }]);
  assert.ok(part(in3d, 'head').size[1] > 0.2 + 0.004, 'a 3-D stroke raised the top');
  // A stroke off the shape is skipped with a warning; if nothing lands, it fails.
  const miss = await sculpt([{ brush: 'carve', radius: 0.01, points: [[0, 1]] }, { brush: 'add', radius: 0.01, points: [[0.5, 1]] }]);
  assert.ok(opReport(miss, 'head').warnings.some(w => /stroke 2 \(add\): 1 of 1 points miss the shape seen from the front/.test(w)), JSON.stringify(opReport(miss, 'head').warnings));
  const none = await sculpt([{ brush: 'add', radius: 0.01, points: [[0.5, 1]] }]);
  assert.match(opReport(none, 'head').error, /no stroke touches the shape seen from the front/);
  // Validation names the mistake.
  assert.ok(validateOp({ id: 's', op: 'sculpt', of: 'ball', strokes: [{ brush: 'paint', points: [[0, 1]] }] }).length);
  assert.ok(validateOp({ id: 's', op: 'sculpt', of: 'ball', strokes: [{ brush: 'add', points: [[0, 1], [0, 1, 0]] }] }).length);
  assert.deepEqual(validateOp({ id: 's', op: 'sculpt', of: 'ball', strokes: [{ brush: 'inflate', radius: 0.02, amount: -0.004, points: [[0, 1]] }] }), []);
});

await test('hand op: closed solid, poses, both sides thumb forward', async () => {
  const sizes = {};
  for (const pose of ['relaxed', 'fist', 'open']) {
    for (const side of ['left', 'right']) {
      const c = await build([{ id: 'hand', op: 'hand', side, pose, at: [side === 'left' ? 0.3 : -0.3, 1, 0], color: '#d8a07a' }]);
      assert.ok(opReport(c, 'hand').ok, `${pose} ${side}: ${opReport(c, 'hand').error}`);
      const h = part(c, 'hand');
      assert.equal(h.pieces, 1, `${pose} ${side} is one piece`);
      // The thumb points forward (+Z) on both sides of a hanging arm.
      const z = partPositions(c, 'hand').map(p => p[2]);
      assert.ok(Math.max(...z) > -Math.min(...z), `${pose} ${side} thumb forward`);
      sizes[`${pose}_${side}`] = h.size;
    }
  }
  assert.ok(sizes.relaxed_left[1] > 0.17 && sizes.relaxed_left[1] < 0.24, `hand length ${sizes.relaxed_left[1]}`);
  assert.ok(sizes.fist_left[1] < sizes.relaxed_left[1] - 0.02, 'a fist is shorter');
  assert.ok(sizes.open_left[1] > sizes.relaxed_left[1], 'an open hand is longer');
  assert.ok(near(sizes.relaxed_left[0], sizes.relaxed_right[0], 0.002), 'mirror-image sides match');
});

await test('eye op: pieces are coloured parts that follow mirror and focus', async () => {
  const c = await build([{ id: 'eye', op: 'eye', radius: 0.012, at: [0.032, 1.6, 0.08], iris_color: '#3a7d44' }, { id: 'eyes', op: 'mirror', of: 'eye', axis: 'x' }]);
  const ids = c.parts.map(p => p.id).sort();
  assert.deepEqual(ids, ['eyes_iris', 'eyes_lids', 'eyes_pupil', 'eyes_white']);
  assert.ok(c.parts.every(p => p.source === 'eyes'));
  assert.equal(part(c, 'eyes_white').pieces, 2);
  assert.ok(part(c, 'eyes_iris').color.every((v, i) => near(v, [0x3a, 0x7d, 0x44][i] / 255)), 'iris colour');
  const box = focusBox(c, ['eyes']);
  assert.ok(near(box.min[0], -0.046, 0.003) && near(box.max[0], 0.046, 0.003), JSON.stringify(box));
  // The pupil looks forward: its centre is in front of the white's.
  const z = id => { const pts = partPositions(c, id); return pts.reduce((s, p) => s + p[2], 0) / pts.length; };
  assert.ok(z('eyes_pupil') > z('eyes_white'));
});

await test('hair op: locks fall, the face stays clear, avoid holds them off', async () => {
  const ops = [
    { id: 'neck', op: 'capsule', radius: 0.05, from: [0, 1.38, -0.01], to: [0, 1.52, -0.01], output: false },
    { id: 'hair', op: 'hair', center: [0, 1.61, -0.005], radius: [0.094, 0.102, 0.102], length: [0.12, 0.2, 0.3], count: 30, avoid: ['neck'], color: '#5a3a22' }
  ];
  const c = await build(ops);
  assert.ok(opReport(c, 'hair').ok, opReport(c, 'hair').error);
  const h = part(c, 'hair');
  assert.equal(h.pieces, 1, 'one smooth solid');
  assert.ok(h.bounds.min[1] < 1.61 - 0.25, `long at the back: ${h.bounds.min[1]}`);
  const pts = partPositions(c, 'hair');
  // Nothing in front of the face (the forehead down to the chin).
  const face = pts.filter(p => Math.abs(p[0]) < 0.035 && p[1] < 1.6 && p[1] > 1.5 && p[2] > 0.06);
  assert.equal(face.length, 0, `${face.length} hair vertices over the face`);
  // Hair falls around the neck, not through it.
  const inNeck = pts.filter(p => p[1] > 1.4 && p[1] < 1.5 && Math.hypot(p[0], p[2] + 0.01) < 0.045);
  assert.equal(inNeck.length, 0, `${inNeck.length} hair vertices inside the neck`);
  // A fringe covers the forehead.
  const bangs = await build([{ id: 'hair', op: 'hair', center: [0, 1.61, -0.005], radius: [0.094, 0.102, 0.102], length: [0.12, 0.2, 0.3], count: 30, fringe: 0.07 }]);
  const forehead = partPositions(bangs, 'hair').filter(p => Math.abs(p[0]) < 0.03 && p[1] > 1.6 && p[1] < 1.65 && p[2] > 0.07);
  assert.ok(forehead.length > 0, 'the fringe covers the forehead');
});

await test('guide documents the character family and the staged recipe', () => {
  const g = modelingGuide('character');
  for (const op of ['sculpt', 'hand', 'eye', 'hair']) assert.ok(new RegExp(`- ${op} -> shape`).test(g), op);
  assert.ok(/CHARACTER RECIPE/.test(g) && /focus/.test(g));
  assert.ok(/character/.test(modelingGuide('nope')));
  const alias = applyEdits(emptyModel(), { ops: [{ id: 'h', op: 'fingers' }] }).rejected[0].problems[0];
  assert.match(alias, /use "hand"/);
});

const STAGE = [
  { id: 'seat', op: 'cylinder', radius: 0.17, height: 0.04, at: [0, 0.43, 0], color: '#9a6b3f' },
  { id: 'leg', op: 'capsule', radius: 0.016, from: [0.12, 0.02, 0], to: [0.1, 0.41, 0] },
  { id: 'legs', op: 'polar', of: 'leg', count: 3, color: '#6b4a2b' },
  { id: 'ball', op: 'sphere', radius: 0.06, at: [0, 0.51, 0], color: '#d8b04a', metallic: 1, roughness: 0.25 }
];
const pixel = (png, x, y) => {
  const img = decodePng(Buffer.from(png));
  const o = (y * img.width + x) * 4;
  return [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2]];
};
const luma = c => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

await test('the look op builds no part, and the last one counts', async () => {
  const c = await build([...STAGE, { id: 'warm', op: 'look', sky: 'day' }, { id: 'lighting', op: 'look', sky: 'golden_hour', sun_elevation: 20 }]);
  assert.equal(c.parts.length, 3);
  assert.equal(c.look.sky, 'golden_hour');
  assert.equal(c.look.sun_elevation, 20);
  const early = c.ops.find(o => o.id === 'warm');
  assert.ok(early.ok && early.used === false && /ignored/.test(early.warnings[0]));
  assert.equal(c.ops.find(o => o.id === 'lighting').used, true);
  assert.match(applyEdits(emptyModel(), { ops: [{ id: 'l', op: 'look', sky: 'noon' }] }).rejected[0].problems[0], /sky must be one of/);
  const none = await build(STAGE);
  assert.equal(none.look, null);
});

await test('looks resolve presets and overrides (sun direction from azimuth / elevation)', () => {
  for (const name of SKY_NAMES) assert.equal(resolveLook({ sky: name }).sky, name);
  assert.equal(resolveLook(null).sky, 'studio');
  const front = resolveLook({ sky: 'day', sun_azimuth: 0, sun_elevation: 0 });
  assert.ok(near(front.sunDir[2], 1) && near(front.sunDir[1], 0));
  const left = resolveLook({ sun_azimuth: 90, sun_elevation: 90 });
  assert.ok(near(left.sunDir[1], 1));
  const side = resolveLook({ sun_azimuth: 90, sun_elevation: 0, exposure: 1, ground: false, background: '#ff0000' });
  assert.ok(near(side.sunDir[0], 1) && side.exposure === 1 && side.ground === false && near(side.bgTop[0], 1) && side.bgTop[1] === 0);
});

await test('named cameras frame the whole box; custom cameras are checked', () => {
  const box = { min: [-0.3, 0, -0.2], max: [0.3, 1.8, 0.2] };
  for (const name of CAMERA_NAMES) {
    const { camera } = shotCamera(name, box);
    for (let c = 0; c < 8; c += 1) {
      const p = [c & 1 ? box.max[0] : box.min[0], c & 2 ? box.max[1] : box.min[1], c & 4 ? box.max[2] : box.min[2]];
      const [x, y, z] = camera.view(p);
      assert.ok(z > 0 && Math.abs(x) <= 0.9 && Math.abs(y) <= 0.9, `${name} frames corner ${c}`);
    }
  }
  assert.ok(near(shotCamera('eye_level', box).camera.position[1], 1.6), 'a person-sized model: eyes at 1.6 m');
  const small = { min: [-0.05, 0, -0.05], max: [0.05, 0.1, 0.05] };
  assert.ok(shotCamera('eye_level', small).camera.position[1] < 0.5, 'a small object: seen from just above');
  assert.ok(shotCamera('low_hero', box).camera.position[1] < 0.2);
  const custom = shotCamera({ position: [2, 1, 2], fov: 50 }, box);
  assert.deepEqual(custom.camera.target, [0, 0.9, 0]);
  assert.equal(custom.camera.fov, 50);
  assert.throws(() => shotCamera('aerial', box), /unknown shot/);
  assert.throws(() => shotCamera({ position: [0, 0.9, 0] }, box), /same point/);
});

await test('render_shot: deterministic, sized, with a ground shadow and lit metal', async () => {
  const c = await build(STAGE);
  const a = renderShots(c, { cameras: ['high'], size: 256 });
  const b = renderShots(c, { cameras: ['high'], size: 256 });
  assert.deepEqual(Buffer.from(a.png), Buffer.from(b.png), 'same model, same image');
  assert.equal(a.width, 256);
  assert.equal(a.shots[0].camera, 'high');
  // The ground straight under the seat (shadowed: the sun is high) is darker
  // than the open ground in the far corner.
  const { camera } = shotCamera('high', { min: c.bounds.min, max: c.bounds.max });
  const toPx = (p) => { const [x, y] = camera.view(p); return [Math.round((x * 0.5 + 0.5) * 256), Math.round((0.5 - y * 0.5) * 256)]; };
  const sun = resolveLook(null).sunDir;
  const under = [-sun[0] / sun[1] * 0.43, 0, -sun[2] / sun[1] * 0.43];
  const shade = pixel(a.png, ...toPx(under));
  const open = pixel(a.png, ...toPx([0.45, 0, -0.45]));
  assert.ok(luma(shade) < luma(open) * 0.8, `shadow ${luma(shade)} vs open ground ${luma(open)}`);
  // Two shots side by side; clay and another sky render too.
  const two = renderShots(c, { cameras: ['three_quarter', { position: [1, 1, 1] }], size: 128, mode: 'clay', look: { sky: 'night' } });
  assert.equal(two.width, 128 * 2 + 2);
  assert.equal(two.look, 'night');
  assert.equal(renderShots(await build([]), {}), null);
});

await test('lit views and lit comparisons line up with the flat ones', async () => {
  const c = await build(STAGE);
  const flat = renderModel(c, { views: ['front', 'top'], size: 200, grid: true });
  const lit = renderModel(c, { views: ['front', 'top'], size: 200, grid: true, shading: 'lit', mode: 'parts' });
  assert.equal(lit.width, flat.width);
  assert.notDeepEqual(Buffer.from(lit.png), Buffer.from(flat.png));
  // The seat's left edge sits at the same pixel in a flat and a lit front tile
  // (frame: x -0.17..0.17, y 0..0.57 -> the seat row is ~53 of 200, its edge ~45).
  const edge = (png) => {
    const img = decodePng(Buffer.from(png));
    const row = 53, at = x => (row * img.width + x) * 4;
    const bg = img.rgba.slice(at(2), at(2) + 3);
    for (let x = 2; x < 100; x += 1) {
      const o = at(x);
      if (Math.abs(img.rgba[o] - bg[0]) + Math.abs(img.rgba[o + 1] - bg[1]) + Math.abs(img.rgba[o + 2] - bg[2]) > 30) return x;
    }
    return -1;
  };
  const flatFront = renderModel(c, { views: ['front'], size: 200 }).png;
  const litFront = renderModel(c, { views: ['front'], size: 200, shading: 'lit' }).png;
  assert.ok(edge(flatFront) > 30 && Math.abs(edge(litFront) - edge(flatFront)) <= 2, `edges ${edge(litFront)} / ${edge(flatFront)}`);
  const ref = { view: 'front', assetId: 1, image: (() => {
    const W = 120, img = new Uint8ClampedArray(W * W * 4).fill(255);
    for (let y = 20; y < 110; y += 1) for (let x = 30; x < 90; x += 1) { const o = (y * W + x) * 4; img[o] = 120; img[o + 1] = 80; img[o + 2] = 40; }
    return { width: W, height: W, rgba: img };
  })() };
  const fc = compareWithReferences(c, [ref], { size: 192 });
  const lc = compareWithReferences(c, [ref], { size: 192, shading: 'lit' });
  assert.equal(lc.views[0].match, fc.views[0].match, 'the score does not depend on shading');
  assert.notDeepEqual(Buffer.from(lc.png), Buffer.from(fc.png));
});

await test('guide documents the look family', () => {
  const g = modelingGuide('look');
  assert.ok(/- look -> look/.test(g) && /LOOK AND LIGHT/.test(g) && /render_shot/.test(g));
  for (const name of SKY_NAMES) assert.ok(g.includes(name), name);
});

await test('materials: presets, material ops, tints and clear errors', async () => {
  const c = await build([
    { id: 'walnut', op: 'material', preset: 'oak', color: '#4a2e1a', scale: 0.4 },
    { id: 'spare', op: 'material', preset: 'brick' },
    { id: 'top', op: 'box', size: [1, 0.05, 0.6], at: [0, 0.75, 0], material: 'walnut' },
    { id: 'frame', op: 'box', size: [0.9, 0.7, 0.5], at: [0, 0.35, 0], material: 'brushed_steel', roughness: 0.6 },
    { id: 'pot', op: 'cylinder', radius: 0.1, height: 0.2, at: [0.3, 0.875, 0], material: 'ceramic', color: '#2050a0' },
    { id: 'tag', op: 'box', size: [0.05, 0.05, 0.01], at: [0, 0.8, 0.3], color: '#ff0000' }
  ]);
  const part = id => c.parts.find(p => p.id === id);
  assert.equal(part('top').material.preset, 'oak');
  assert.equal(part('top').material.scale, 0.4);
  assert.ok(near(part('top').color[0], 0x4a / 255), 'the flat colour is the material colour');
  assert.ok(part('top').material.accent[0] < part('top').color[0], 'the grain follows the darker colour');
  assert.equal(part('frame').metallic, 1);
  assert.equal(part('frame').roughness, 0.6, 'a part roughness overrides the preset');
  assert.ok(near(part('pot').color[2], 0xa0 / 255), 'a part colour tints its preset');
  assert.equal(part('tag').material.preset, 'plain');
  assert.equal(part('tag').materialName, 'plain');
  assert.match(opReport(c, 'spare').warnings[0], /no part uses it/);
  assert.equal(summarizeCompile(c).parts.find(p => p.id === 'top').material, 'walnut');
  const bad = await build([{ id: 'b', op: 'box', size: [1, 1, 1], material: 'wodo' }, { id: 'c', op: 'box', size: [1, 1, 1], material: 'b' }]);
  assert.match(opReport(bad, 'b').error, /"wodo" is neither a preset \(plain, painted_metal/);
  assert.match(opReport(bad, 'c').error, /"b" is a box op, not a material op/);
  assert.equal(OPS.material.fields.preset.values.length, MATERIAL_NAMES.length);
  assert.ok(MATERIAL_NAMES.every(n => PATTERN_NAMES.includes(materialFromSettings(n, { preset: n }).pattern)));
});

await test('box projection: right-handed frames, world-scale UVs, split seams', async () => {
  const axes = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  BOX_FRAMES.forEach(([t, b], i) => {
    const n = [t[1] * b[2] - t[2] * b[1], t[2] * b[0] - t[0] * b[2], t[0] * b[1] - t[1] * b[0]];
    assert.deepEqual(n.map(x => x + 0), axes[i], `side ${i}: tangent x bitangent = its normal (nothing mirrored)`);
    assert.equal(boxAxis(...axes[i]), i);
  });
  const c = await build([{ id: 'b', op: 'box', size: [2, 1, 1], at: [0, 0.5, 0] }]);
  const prim = projectPrimitive(c.parts[0].primitives[0], 0.5);
  assert.equal(prim.positions.length / 3, 24, 'a box: 4 corners per side');
  for (let i = 0; i < prim.positions.length / 3; i += 1) {
    const [x, y, z] = prim.positions.slice(i * 3, i * 3 + 3);
    const [nx, ny, nz] = prim.normals.slice(i * 3, i * 3 + 3);
    if (nz > 0.9) {
      assert.ok(near(prim.uvs[i * 2], x / 0.5) && near(prim.uvs[i * 2 + 1], -y / 0.5), 'front: u = x, v = -y in repeats');
      assert.ok(near(z, 0.5));
    }
    if (ny > 0.9) assert.ok(near(prim.uvs[i * 2 + 1], z / 0.5), 'top: image up = -z (the back)');
    if (nx > 0.9) assert.ok(near(prim.uvs[i * 2], -z / 0.5), 'right side: u runs toward the back');
  }
});

await test('textures tile, keep their look across sizes, and relief points the right way', () => {
  const brick = partMaterial(materialFromSettings('brick', { preset: 'brick' }));
  const n = 512;
  const t = generateTextures(brick, n);
  // Seamless: the step across the wrap edge is like any step inside.
  let wrapStep = 0, innerStep = 0;
  for (let y = 0; y < n; y += 1) {
    for (let ch = 0; ch < 3; ch += 1) {
      wrapStep += Math.abs(t.albedo[(y * n + n - 1) * 3 + ch] - t.albedo[(y * n) * 3 + ch]);
      innerStep += Math.abs(t.albedo[(y * n + 100) * 3 + ch] - t.albedo[(y * n + 101) * 3 + ch]);
    }
  }
  assert.ok(wrapStep < innerStep * 2.5, `wrap ${wrapStep} vs inside ${innerStep}`);
  // The same picture at 1024 (averaged down) as at 512.
  const big = generateTextures(brick, 1024);
  let diff = 0;
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      const a = (((2 * y) * 1024 + 2 * x) * 3), b = (((2 * y + 1) * 1024 + 2 * x + 1) * 3);
      diff += Math.abs((big.albedo[a] + big.albedo[b]) / 2 - t.albedo[(y * n + x) * 3]);
    }
  }
  assert.ok(diff / (n * n) < 12, `mean difference ${diff / (n * n)}`);
  // Normal map (+X = +u, +Y = image up): at a brick's left end the face rises
  // to the right, so its normal leans left; at its top edge it leans up.
  const px = (x, y) => t.normal.slice((y * n + x) * 3, (y * n + x) * 3 + 3);
  const row = Math.round(n / 24);
  assert.ok(px(Math.round(n * 0.0075), row)[0] < 110, 'leans toward -u at the left end');
  assert.ok(px(Math.round(n * 0.9925), row)[0] > 146, 'leans toward +u at the right end');
  assert.ok(px(Math.round(n / 8), Math.round(n * 0.0075))[1] > 146, 'leans up at the top edge');
  // Plain: one colour, flat normals; deterministic and cached.
  const plain = generateTextures(partMaterial(null, { color: [1, 0, 0] }), 64);
  assert.ok(plain.uniform && plain.albedo[0] === 255 && plain.normal[2] === 255);
  assert.equal(materialTextures(brick, 64), materialTextures(brick, 64));
  assert.deepEqual(generateTextures(brick, 64).albedo, generateTextures(brick, 64).albedo);
});

await test('textured GLB: shared images, glass and glow extensions, size options', async () => {
  const c = await build([
    { id: 'wall', op: 'box', size: [2, 1, 0.2], at: [0, 0.5, 0], material: 'brick' },
    { id: 'wall2', op: 'box', size: [2, 1, 0.2], at: [0, 0.5, 1], material: 'brick' },
    { id: 'pane', op: 'box', size: [0.5, 0.5, 0.01], at: [0, 1.3, 0], material: 'glass' },
    { id: 'lamp', op: 'sphere', radius: 0.1, at: [0, 1.7, 0], material: 'glowing', color: '#ff8800' }
  ]);
  const glb = await writeModelGlb(c, { textureSize: 512 });
  const { json, bin } = parseGlb(glb);
  const mat = name => json.materials.find(m => m.name === name);
  assert.equal(json.meshes[0].primitives[0].material, json.meshes[1].primitives[0].material, 'one brick material for both walls');
  assert.ok(mat('glass').extensions.KHR_materials_transmission && mat('glass').extensions.KHR_materials_ior);
  assert.ok(mat('glowing').emissiveFactor[0] > 0.9 && mat('glowing').emissiveFactor[2] < 0.01, 'glows in the part colour');
  assert.deepEqual(new Set(json.extensionsUsed), new Set(['KHR_materials_transmission', 'KHR_materials_ior']));
  const brickColor = json.images[json.textures[mat('brick').pbrMetallicRoughness.baseColorTexture.index].source];
  assert.equal(brickColor.mimeType, 'image/jpeg');
  const view = json.bufferViews[brickColor.bufferView];
  const decoded = decodeImage(bin.subarray(view.byteOffset, view.byteOffset + view.byteLength));
  assert.equal(decoded.width, 512);
  assert.equal(json.samplers[0].wrapS, 10497);
  assert.equal(mat('brick').extras.genstudio.material, 'brick');
  const draft = parseGlb(await writeModelGlb(c, { maxTextureSize: 256 })).json;
  assert.ok(draft.images.length === json.images.length);
});

await test('render_shot shows the textures: a brick wall has mortar lines', async () => {
  const wall = await build([{ id: 'w', op: 'box', size: [1.2, 0.9, 0.1], at: [0, 0.45, 0], material: 'brick' }]);
  const plain = await build([{ id: 'w', op: 'box', size: [1.2, 0.9, 0.1], at: [0, 0.45, 0], color: '#9a4a33' }]);
  const spread = (c) => {
    const r = renderShots(c, { cameras: [{ position: [0, 0.45, 2], target: [0, 0.45, 0], fov: 20 }], size: 128, labels: false });
    const img = decodePng(Buffer.from(r.png));
    const values = [];
    for (let y = 40; y < 88; y += 1) for (let x = 40; x < 88; x += 1) values.push(luma(img.rgba.slice((y * 128 + x) * 4, (y * 128 + x) * 4 + 3)));
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    return Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length);
  };
  assert.ok(spread(wall) > spread(plain) * 3 + 2, `textured ${spread(wall)} vs plain ${spread(plain)}`);
});

await test('bevels: box, cylinder and extrude keep their size and lose their sharp edges', async () => {
  const c = await build([
    { id: 'sharp', op: 'box', size: [1, 0.5, 0.4], output: true },
    { id: 'chamfer', op: 'box', size: [1, 0.5, 0.4], bevel: 0.05, output: true },
    { id: 'round', op: 'box', size: [1, 0.5, 0.4], bevel: 0.05, bevel_segments: 4, output: true },
    { id: 'can', op: 'cylinder', radius: 0.3, height: 0.4, bevel: 0.05, bevel_segments: 3, output: true },
    { id: 'top', op: 'cylinder', radius: 0.3, height: 0.4, bevel: 0.05, bevel_segments: 3, bevel_ends: 'top', output: true },
    { id: 'L', op: 'polygon', points: [[0, 0], [1, 0], [1, 0.3], [0.3, 0.3], [0.3, 1], [0, 1]] },
    { id: 'hole', op: 'circle', radius: 0.08, at: [0.15, 0.6] },
    { id: 'Lh', op: 'cut2d', from: 'L', with: ['hole'] },
    { id: 'plate', op: 'extrude', profile: 'Lh', depth: 0.2, bevel: 0.02, bevel_segments: 3, output: true },
    { id: 'flat', op: 'extrude', profile: 'Lh', depth: 0.2, output: true },
    { id: 'thin', op: 'rect', size: [0.1, 1] },
    { id: 'over', op: 'extrude', profile: 'thin', depth: 0.2, bevel: 0.08 },
    { id: 'twisted', op: 'extrude', profile: 'thin', depth: 0.2, twist: 30, bevel: 0.01 }
  ]);
  const vol = id => part(c, id).volume;
  for (const id of ['chamfer', 'round']) {
    assert.deepEqual(part(c, id).size.map(v => Math.round(v * 1000)), [1000, 500, 400], id);
    assert.ok(vol(id) < vol('sharp') && vol(id) > vol('sharp') * 0.9, `${id} ${vol(id)}`);
  }
  // A chamfer cuts more off than a rounding of the same size; 12 edges x 0.05^2/2 x length.
  assert.ok(near(vol('sharp') - vol('chamfer'), 0.05 * 0.05 / 2 * 4 * (1 + 0.5 + 0.4) - 0.0003, 0.002), String(vol('chamfer')));
  assert.ok(vol('round') > vol('chamfer'));
  const full = Math.PI * 0.09 * 0.4;
  assert.ok(vol('can') < full && vol('can') > full * 0.95);
  assert.ok(vol('top') > vol('can'), 'one bevelled end removes less than two');
  assert.deepEqual(part(c, 'can').size.map(v => Math.round(v * 1000)), [600, 400, 600]);
  assert.ok(vol('plate') < vol('flat') && vol('plate') > vol('flat') * 0.9, `${vol('plate')} vs ${vol('flat')}`);
  assert.deepEqual(part(c, 'plate').size, part(c, 'flat').size);
  assert.match(opReport(c, 'over').error, /too big for this profile/);
  assert.match(opReport(c, 'twisted').error, /straight extrusions/);
});

await test('round_edges rounds any solid off the main thread, and warns when thin parts go', async () => {
  let stall = 0, last = Date.now();
  const timer = setInterval(() => { const now = Date.now(); stall = Math.max(stall, now - last); last = now; }, 10);
  const c = await build([
    { id: 'slab', op: 'box', size: [0.6, 0.2, 0.4] },
    { id: 'slot', op: 'box', size: [0.2, 0.4, 0.2], at: [0, 0, 0.15] },
    { id: 'notched', op: 'cut', from: 'slab', with: ['slot'] },
    { id: 'r', op: 'round_edges', of: 'notched', radius: 0.03, segments: 8, output: true },
    { id: 'sharp', op: 'place', of: 'notched', output: true },
    { id: 'fin', op: 'box', size: [0.4, 0.4, 0.03] },
    { id: 'gone', op: 'round_edges', of: 'fin', radius: 0.05 },
    { id: 'plate', op: 'box', size: [0.4, 0.04, 0.4] },
    { id: 'post', op: 'box', size: [0.02, 0.3, 0.02], at: [0, 0.15, 0] },
    { id: 'thinned', op: 'union', of: ['plate', 'post'] },
    { id: 'lost', op: 'round_edges', of: 'thinned', radius: 0.015, segments: 8 },
    { id: 'dense', op: 'sphere', radius: 0.3, segments: 128 },
    { id: 'heavy', op: 'round_edges', of: 'dense', radius: 0.01 }
  ]);
  clearInterval(timer);
  assert.ok(stall < 1000, `the event loop stalled ${stall} ms`);
  const r = part(c, 'r'), sharp = part(c, 'sharp');
  assert.deepEqual(r.size.map(v => Math.round(v * 100)), sharp.size.map(v => Math.round(v * 100)));
  assert.ok(r.volume < sharp.volume && r.volume > sharp.volume * 0.93, `${r.volume} vs ${sharp.volume}`);
  assert.match(opReport(c, 'gone').error, /thinner than 2 x radius/);
  assert.ok(opReport(c, 'lost').ok);
  assert.ok((opReport(c, 'lost').warnings || []).some(w => /thinner than 2 x radius/.test(w)) || opReport(c, 'lost').size[1] < 0.1, JSON.stringify(opReport(c, 'lost')));
  assert.match(opReport(c, 'heavy').error, /triangles: round_edges takes up to/);
  // The second compile reuses the cached rounding.
  const t0 = Date.now();
  await build([
    { id: 'slab', op: 'box', size: [0.6, 0.2, 0.4] },
    { id: 'slot', op: 'box', size: [0.2, 0.4, 0.2], at: [0, 0, 0.15] },
    { id: 'notched', op: 'cut', from: 'slab', with: ['slot'] },
    { id: 'r', op: 'round_edges', of: 'notched', radius: 0.03, segments: 8, output: true }
  ]);
  assert.ok(Date.now() - t0 < 300, `cached rounding took ${Date.now() - t0} ms`);
});

await test('displace roughens the surface within its amount, repeatably, and only within a region', async () => {
  const ops = pattern => [
    { id: 's', op: 'sphere', radius: 0.5, segments: 48 },
    { id: 'd', op: 'displace', of: 's', amount: 0.04, size: 0.25, pattern, output: true }
  ];
  for (const pattern of ['noise', 'rock', 'cells', 'streaks']) {
    const c = await build(ops(pattern));
    const d = part(c, 'd');
    assert.ok(d.triangles > 3000, `${pattern}: subdivided (${d.triangles})`);
    for (const v of d.size) assert.ok(v > 0.9 && v < 1.0 + 2 * 0.04 + 1e-3, `${pattern}: ${d.size}`);
    // Radii spread over [r - amount, r + amount] (not a sphere any more; the
    // sphere's flat facets already sit ~0.001 inside r).
    const p = d.primitives[0].positions;
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < p.length; i += 3) { const r = Math.hypot(p[i], p[i + 1], p[i + 2]); lo = Math.min(lo, r); hi = Math.max(hi, r); }
    assert.ok(hi - lo > 0.02 && lo > 0.5 - 0.045 && hi < 0.5 + 0.041, `${pattern}: radii ${lo}..${hi}`);
  }
  const a = part(await build(ops('rock')), 'd'), b = part(await build(ops('rock')), 'd');
  assert.deepEqual(Array.from(a.primitives[0].positions.slice(0, 30)), Array.from(b.primitives[0].positions.slice(0, 30)));
  // within: only the corner near +x+y+z moves.
  const c = await build([
    { id: 'cube', op: 'box', size: [1, 1, 1] },
    { id: 'zone', op: 'sphere', radius: 0.4, at: [0.5, 0.5, 0.5] },
    { id: 'd', op: 'displace', of: 'cube', amount: 0.03, size: 0.1, pattern: 'rock', within: 'zone', output: true }
  ]);
  const p = part(c, 'd').primitives[0].positions;
  let movedFar = 0, movedNear = 0;
  for (let i = 0; i < p.length; i += 3) {
    const off = Math.min(...[0, 1, 2].map(k => Math.abs(Math.abs(p[i + k]) - 0.5)));
    const far = Math.hypot(p[i] - 0.5, p[i + 1] - 0.5, p[i + 2] - 0.5) > 0.45;
    if (off > 1e-4) { if (far) movedFar += 1; else movedNear += 1; }
  }
  assert.equal(movedFar, 0);
  assert.ok(movedNear > 50, String(movedNear));
});

await test('beauty renders get the fast renders\' cameras and light, as plain JSON', async () => {
  const c = await build([
    { id: 'post', op: 'box', size: [0.2, 1, 0.2], at: [0, 0.5, 0], material: 'oak' },
    { id: 'light', op: 'look', sky: 'golden_hour', sun_elevation: 20 }
  ]);
  const cameras = ['three_quarter', 'low_hero', { position: [1, 1, 2], target: [0, 0.5, 0], fov: 50 }];
  const setup = beautySetup(c, { cameras });
  const fast = renderShots(c, { cameras, size: 64, labels: false });
  assert.deepEqual(setup.shots, fast.shots);
  const look = setup.look;
  assert.equal(look.sky, 'golden_hour');
  assert.ok(near(Math.asin(look.sunDir[1]) * 180 / Math.PI, 20, 0.01));
  for (const key of ['sunColor', 'envTop', 'envHorizon', 'bgTop', 'bgHorizon', 'groundAlbedo']) assert.equal(look[key].length, 3, key);
  assert.ok(look.sceneRadius > 0.5 && look.sceneRadius < 0.6, String(look.sceneRadius));
  assert.deepEqual(JSON.parse(JSON.stringify(setup)), setup);
  // focus frames a part, like the fast shots; another sky for one call.
  const day = beautySetup(c, { cameras: ['front'], look: { sky: 'day' } });
  assert.equal(day.look.sky, 'day');
  assert.equal(beautySetup({ bounds: null }), null);
});

await test('the GLB carries the model\'s look for the app\'s viewer', async () => {
  const c = await build([
    { id: 'post', op: 'box', size: [0.2, 1, 0.2], at: [0.5, 0.5, 0], material: 'oak' },
    { id: 'light', op: 'look', sky: 'night' }
  ]);
  const json = parseGlb(await writeModelGlb(c, { maxTextureSize: 64 })).json;
  const look = json.extras.genstudio.look;
  assert.ok(json.extras.genstudio.model, 'the document is still there');
  assert.equal(look.sky, 'night');
  // What Viewer.jsx readModelLook requires.
  for (const key of ['sunDir', 'sunColor', 'envTop', 'envHorizon', 'bgTop', 'bgHorizon', 'groundAlbedo', 'center']) {
    assert.ok(Array.isArray(look[key]) && look[key].length === 3 && look[key].every(Number.isFinite), key);
  }
  assert.ok(look.sceneRadius > 0);
  assert.deepEqual(look.center.map(v => Math.round(v * 100) / 100), [0.5, 0.5, 0]);
  assert.equal(look.exposure, 1.5, 'night brightens the exposure');
  assert.deepEqual(look, beautySetup(c).look);
  // A model without a look op is shown in the default studio look.
  const plain = parseGlb(await writeModelGlb(await build([{ id: 'b', op: 'box', size: [1, 1, 1] }]), { maxTextureSize: 64 })).json;
  assert.equal(plain.extras.genstudio.look.sky, 'studio');
  // An empty model has no look (nothing to light).
  assert.equal(parseGlb(await writeModelGlb(await build([]))).json.extras.genstudio.look, undefined);
});

await test('round_edges picks edges: vertical, top, within', async () => {
  // How much of a small cube probe at a point is inside the result.
  const probe = async (ops, at) => {
    const c = await build([...ops, { id: 'p', op: 'box', size: [0.01, 0.01, 0.01], at }, { id: 'hit', op: 'intersect', of: ['r', 'p'] }]);
    const h = c.ops.find(o => o.id === 'hit');
    return h.ok ? (h.size[0] * h.size[1] * h.size[2]) / 1e-6 : 0; // 1 = the probe is fully inside
  };
  const cube = { id: 'b', op: 'box', size: [1, 1, 1], at: [0, 0.5, 0] };
  const vertical = [cube, { id: 'r', op: 'round_edges', of: 'b', radius: 0.1, edges: 'vertical', segments: 24 }];
  const v = await build(vertical);
  assert.equal(v.failed, 0, JSON.stringify(v.ops));
  const lost = 1 - part(v, 'r').volume;
  assert.ok(lost > 0.008 && lost < 0.0095, `four rounded vertical edges remove ~0.0086 m3 (got ${lost})`);
  assert.ok(near(await probe(vertical, [0, 0.995, 0.495]), 1, 0.05), 'the top front edge stays sharp');
  assert.ok((await probe(vertical, [0.495, 0.5, 0.495])) < 0.05, 'a vertical corner is rounded away');
  const top = [cube, { id: 'r', op: 'round_edges', of: 'b', radius: 0.1, edges: 'top' }];
  assert.ok((await probe(top, [0, 0.995, 0.495])) < 0.05, 'top: the top front edge is rounded');
  assert.ok(near(await probe(top, [0.495, 0.3, 0.495]), 1, 0.05), 'top: the vertical edges stay sharp below the top');
  assert.ok(near(await probe(top, [0, 0.005, 0.495]), 1, 0.05), 'top: the bottom edges stay sharp');
  const corner = [cube, { id: 'w', op: 'sphere', radius: 0.3, at: [0.5, 1, 0.5] }, { id: 'r', op: 'round_edges', of: 'b', radius: 0.1, within: 'w' }];
  const c = await build(corner);
  assert.deepEqual(c.parts.map(p => p.id), ['r'], 'the within helper is used up');
  assert.ok((await probe(corner, [0.495, 0.995, 0.495])) < 0.05, 'within: the corner inside the helper is rounded');
  assert.ok(near(await probe(corner, [-0.495, 0.995, -0.495]), 1, 0.05), 'within: the opposite corner stays sharp');
  const none = await build([{ id: 's', op: 'sphere', radius: 0.5, segments: 48 }, { id: 'r', op: 'round_edges', of: 's', radius: 0.05, edges: 'vertical' }]);
  assert.match(none.ops.find(o => o.id === 'r').error, /no vertical edges sharper than 30/);
});

await test('check ops re-check the model and use nothing up', async () => {
  const base = [
    { id: 'seat', op: 'box', size: [0.4, 0.04, 0.4], at: [0, 0.45, 0] },
    { id: 'leg', op: 'box', size: [0.04, 0.43, 0.04], at: [0.15, 0.215, 0.15] },
    { id: 'lamp', op: 'sphere', radius: 0.05, at: [0, 0.6, 0] }
  ];
  const ok = await build([...base,
    { id: 'stands', op: 'check', of: ['leg'], grounded: true, touching: ['seat'] },
    { id: 'clear', op: 'check', of: ['lamp'], apart_from: ['seat'], clearance: 0.05 },
    { id: 'size', op: 'check', of: ['seat', 'leg'], height: 0.47, width: 0.4 }
  ]);
  assert.equal(ok.failed, 0, JSON.stringify(ok.ops.filter(o => !o.ok)));
  assert.deepEqual(ok.parts.map(p => p.id).sort(), ['lamp', 'leg', 'seat'], 'checks do not use their shapes up');
  const bad = await build([...base.map(o => (o.id === 'leg' ? { ...o, at: [0.15, 0.2, 0.15] } : o.id === 'lamp' ? { ...o, at: [0, 0.523, 0] } : o)),
    { id: 'stands', op: 'check', of: ['leg'], grounded: true, touching: ['seat'], note: 'the seat rests on the legs' },
    { id: 'clear', op: 'check', of: ['lamp'], apart_from: ['seat'], clearance: 0.05 },
    { id: 'size', op: 'check', of: ['seat'], width: 0.5 }
  ]);
  const err = id => bad.ops.find(o => o.id === id).error;
  assert.match(err('stands'), /the seat rests on the legs.*sinking.*does not touch "seat" \(gap 15(\.0)? mm\)/);
  assert.match(err('clear'), /"lamp" is 3(\.0)? mm from "seat", needs 50(\.0)? mm/);
  assert.match(err('size'), /width is 0\.4000 m, expected 0\.5 m/);
  assert.equal(summarizeCompile(bad).problems.length, 3, 'failed checks are problems');
  const overlap = await build([...base, { id: 'c', op: 'check', of: ['lamp'], apart_from: ['seat'] }].map(o => (o.id === 'lamp' ? { ...o, at: [0, 0.47, 0] } : o)));
  assert.match(overlap.ops.find(o => o.id === 'c').error, /overlaps "seat"/);
  const empty = await build([...base, { id: 'c', op: 'check', of: ['seat'] }]);
  assert.match(empty.ops.find(o => o.id === 'c').error, /at least one of/);
});

// A stand-in for Blender: the worker's result format, for a closed cube, an
// open quad and a second cube, in glTF axes.
function fakeGroup(name, material, positions, indices) {
  return {
    name, object: name, material, vertices: positions.length / 3, triangles: indices.length / 3,
    positions_b64: Buffer.from(new Float32Array(positions).buffer).toString('base64'),
    indices_b64: Buffer.from(new Uint32Array(indices).buffer).toString('base64')
  };
}
function cube(x0, y0, z0, s) {
  const p = [];
  for (const [x, y, z] of [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]]) p.push(x0 + x * s, y0 + y * s, z0 + z * s);
  return { positions: p, indices: [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 2, 3, 7, 2, 7, 6, 1, 2, 6, 1, 6, 5, 3, 0, 4, 3, 4, 7] };
}

await test('the script op turns Blender objects into parts, with their materials', async () => {
  const calls = [];
  setScriptRunner(async ({ code, params }) => {
    calls.push({ code, params });
    const a = cube(0, 0, 0, 1), b = cube(2, 0, 0, 0.5);
    return {
      ok: true, log: 'hello\n', seconds: 0.4, triangles: 26,
      groups: [
        fakeGroup('body', { name: 'oak', color: [0.9, 0.9, 0.9], roughness: 0.5, metallic: 0 }, a.positions, a.indices),
        fakeGroup('knob.001', { name: 'Red paint', color: [0.8, 0.1, 0.1], roughness: 0.3, metallic: 0.2 }, b.positions, b.indices),
        fakeGroup('sheet', null, [0, 2, 0, 1, 2, 0, 1, 2, 1, 0, 2, 1], [0, 1, 2, 0, 2, 3])
      ]
    };
  });
  try {
    const c = await build([
      { id: 'thing', op: 'script', code: "import bpy\nw = P['W']\n", material: 'brushed_steel', at: [0, 0, 1] }
    ], { W: 2, UNUSED: 5 });
    assert.equal(c.failed, 0, JSON.stringify(c.ops));
    assert.deepEqual(calls[0].params, { W: 2 }, 'only the params the script mentions');
    assert.deepEqual(c.parts.map(p => p.id).sort(), ['thing_body', 'thing_knob_001', 'thing_sheet']);
    assert.equal(part(c, 'thing_body').materialName, 'oak', 'a material named after a preset is that preset');
    assert.equal(part(c, 'thing_knob_001').materialName, 'plain');
    assert.deepEqual(part(c, 'thing_knob_001').color, [0.8, 0.1, 0.1]);
    assert.equal(part(c, 'thing_knob_001').metallic, 0.2);
    assert.equal(part(c, 'thing_sheet').materialName, 'brushed_steel', 'no Blender material: the op\'s');
    assert.equal(part(c, 'thing_sheet').open, true);
    assert.ok(near(part(c, 'thing_body').volume, 1), 'the closed cube is a solid');
    assert.ok(near(part(c, 'thing_sheet').bounds.min[2], 1) && near(part(c, 'thing_body').bounds.min[2], 1), 'placement moves solids and open surfaces');
    const summary = summarizeCompile(c);
    assert.equal(summary.scripts[0].log, 'hello\n');
    assert.deepEqual(summary.scripts[0].objects.map(o => o.object), ['body', 'knob_001', 'sheet']);
    assert.ok(c.ops.find(o => o.id === 'thing').warnings.some(w => /sheet/.test(w)), 'open objects are named in a warning');
    await writeModelGlb(c, { maxTextureSize: 64 }); // parts from scripts write like any other

    // The same code and params again: no second Blender run.
    await build([{ id: 'thing', op: 'script', code: "import bpy\nw = P['W']\n" }], { W: 2, UNUSED: 9 });
    assert.equal(calls.length, 1, 'a param the script does not mention does not rerun it');

    // piece takes one object out; the script keeps the others as parts.
    const p = await build([
      { id: 'thing', op: 'script', code: "import bpy\nw = P['W']\n" },
      { id: 'big', op: 'piece', of: 'thing', object: 'body', scale: 2 },
      { id: 'box', op: 'box', size: [0.4, 0.4, 0.4], at: [0.5, 0.5, 0.5] },
      { id: 'holed', op: 'cut', from: 'big', with: ['box'] }
    ], { W: 2 });
    assert.equal(p.failed, 0, JSON.stringify(p.ops));
    assert.deepEqual(p.parts.map(x => x.id).sort(), ['holed', 'thing_knob_001', 'thing_sheet']);
    assert.ok(near(part(p, 'holed').volume, 8 - 0.064), 'the taken object is a solid that booleans take');
    const missing = await build([{ id: 'thing', op: 'script', code: "import bpy\nw = P['W']\n" }, { id: 'x', op: 'piece', of: 'thing', object: 'lid' }], { W: 2 });
    assert.match(missing.ops.find(o => o.id === 'x').error, /no object "lid".*body, knob_001, sheet/);
  } finally {
    setScriptRunner(null);
  }
});

await test('script inputs: our shapes go in welded, with their material, and are used up', async () => {
  const calls = [];
  setScriptRunner(async ({ inputs }) => {
    calls.push(inputs);
    // Blender hands the first input back unchanged, as it would after a no-op script.
    const first = inputs[0];
    return { ok: true, log: '', groups: [{ name: first.name, object: first.name, material: first.material && { ...first.material, color: first.material.color || [0.8, 0.8, 0.8], roughness: 0.5, metallic: 0 }, vertices: 0, triangles: 0, positions_b64: first.positions_b64, indices_b64: first.indices_b64 }] };
  });
  try {
    const ops = size => [
      { id: 'body', op: 'box', size: [size, 1, 1], at: [0, 0.5, 0], material: 'oak' },
      { id: 'lid', op: 'sphere', radius: 0.2, color: '#ff0000' },
      { id: 'smooth', op: 'script', inputs: ['body', 'lid'], code: 'import bpy\n' }
    ];
    const c = await build(ops(1));
    assert.equal(c.failed, 0, JSON.stringify(c.ops));
    const [body, lid] = calls[0];
    assert.equal(body.name, 'body');
    const raw = Buffer.from(body.positions_b64, 'base64');
    const pos = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
    assert.equal(pos.length / 3, 8, 'a box goes in as one welded mesh: 8 shared vertices');
    assert.ok(near(Math.min(...pos.filter((_, i) => i % 3 === 1)), 0), 'placed (its `at` applied)');
    assert.deepEqual(body.material, { name: 'oak', color: null, roughness: null, metallic: null });
    assert.equal(lid.material.name, null);
    assert.deepEqual(lid.material.color, [1, 0, 0]);
    assert.deepEqual(c.parts.map(p => p.id), ['smooth_body'], 'inputs are used up; the result is the part');
    assert.equal(part(c, 'smooth_body').materialName, 'oak', 'the input comes back with its material');
    await build(ops(1));
    assert.equal(calls.length, 1, 'same inputs: remembered');
    await build(ops(2));
    assert.equal(calls.length, 2, 'a changed input reruns the script');
  } finally {
    setScriptRunner(null);
  }
});

await test('script errors and refusals reach the AI; a refusal is asked again next time', async () => {
  let calls = 0;
  setScriptRunner(async () => {
    calls += 1;
    if (calls === 1) throw new Error('Blender scripts are turned off.');
    return { ok: false, error: "line 2: NameError: name 'cube' is not defined (in: cube())", line: 2, log: 'before\n' };
  });
  try {
    const doc = [{ id: 's', op: 'script', code: 'import bpy\ncube()\n' }];
    const off = await build(doc);
    assert.match(off.ops[0].error, /turned off/);
    const bad = await build(doc);
    assert.equal(calls, 2, 'a refused run is not remembered');
    assert.match(bad.ops[0].error, /the script failed: line 2: NameError/);
    assert.equal(summarizeCompile(bad).scripts[0].log, 'before\n', 'print() output comes back with the error');
    await build(doc);
    assert.equal(calls, 3, 'a failure is asked again: the backend remembers it by what it depends on (the user\'s limit too)');
  } finally {
    setScriptRunner(null);
  }
});

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
