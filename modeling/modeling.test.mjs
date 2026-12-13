// Plain-node tests for the modeling kernel: node modeling/modeling.test.mjs
import assert from 'node:assert/strict';
import { renderTile } from '../animation/render.js';
import { parseGlb } from '../meshPivot.js';
import { VIEW_BASES } from './geom.js';
import {
  applyEdits, compareWithReferences, compileModel, emptyModel, evaluateExpression, focusBox, modelChecks, modelingGuide,
  OPS, readModelDoc, renderModel, summarizeCompile, validateOp, writeModelGlb
} from './index.js';
import { frameFor, gatherDraw, mergeItems } from './view.js';
import {
  blendField, closestSurfacePoint, extractSurface, meshDistanceField, sdfCappedCone, sdfForest, sdfRoundBox, sdfRoundCone,
  sdfSphere, sdfTorusZ, sdfTransform, sdfTube, sdfUnion, traceRay
} from './sdf.js';
import { withKernel } from './kernel.js';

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

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
