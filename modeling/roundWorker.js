// Worker thread for round_edges: the Minkowski opening (shrink by a ball, grow
// back) takes seconds on a solid of a few thousand triangles, and the modeling
// tools run in the backend process. Here it runs on its own manifold-3d
// instance while the backend keeps serving requests.
//
// workerData: { positions: Float64Array, indices: Uint32Array, radius, segments, concave, element }
// element 'ball' rounds every edge. A flat disc rounds only the edges at right
// angles to its plane - it has no thickness to shrink anything else by:
// 'disc_y' (horizontal disc) the edges running up, 'disc_x' those along X,
// 'disc_z' those along Z.
// Posts { type: 'done', result: { positions, indices } } or { type: 'error', message }.

import { parentPort, workerData } from 'node:worker_threads';
import Module from 'manifold-3d';

const wasm = await Module();
wasm.setup();
const made = [];
const keep = (v) => { made.push(v); return v; };
try {
  const { positions, indices, radius, segments, concave, element = 'ball' } = workerData;
  const mesh = new wasm.Mesh({ numProp: 3, vertProperties: Float32Array.from(positions), triVerts: Uint32Array.from(indices) });
  mesh.merge();
  const solid = keep(new wasm.Manifold(mesh));
  const DISC_TURN = { disc_y: [90, 0, 0], disc_x: [0, 90, 0], disc_z: [0, 0, 0] };
  const ball = DISC_TURN[element]
    ? keep(keep(wasm.Manifold.cylinder(radius * 0.002, radius, radius, segments, true)).rotate(DISC_TURN[element]))
    : keep(wasm.Manifold.sphere(radius, segments));
  // Growing an EMPTY solid by the ball returns the ball itself: stop at an
  // empty erosion (everything was thinner than 2 x radius).
  const eroded = keep(solid.minkowskiDifference(ball));
  let out = eroded.isEmpty() ? eroded : keep(eroded.minkowskiSum(ball));
  if (concave && !out.isEmpty()) out = keep(keep(out.minkowskiSum(ball)).minkowskiDifference(ball));
  const result = out.getMesh();
  const stride = result.numProp;
  const count = result.vertProperties.length / stride;
  const P = new Float64Array(count * 3);
  for (let i = 0; i < count; i += 1) {
    P[i * 3] = result.vertProperties[i * stride];
    P[i * 3 + 1] = result.vertProperties[i * stride + 1];
    P[i * 3 + 2] = result.vertProperties[i * stride + 2];
  }
  const I = Uint32Array.from(result.triVerts);
  parentPort.postMessage({ type: 'done', result: { positions: P, indices: I } }, [P.buffer, I.buffer]);
} catch (err) {
  parentPort.postMessage({ type: 'error', message: String(err?.message || err) });
} finally {
  for (const v of made) { try { v.delete(); } catch { /* freed */ } }
}
