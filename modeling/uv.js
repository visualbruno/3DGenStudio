// Texture coordinates for the modeling parts: a BOX projection at a real-world
// scale, so a 1 m wall shows 1 m of brick whatever the part's size.
//
// Each triangle takes the axis its face points along most (+X, -X, +Y, -Y, +Z,
// -Z) and is projected flat onto that side. Every side has its own frame with
// tangent x bitangent = the side's normal, so no side is mirrored: text and
// grain read the right way round and the normal map needs no sign flips. The
// bitangent is IMAGE UP (glTF: v grows downward), which on the four walls is
// world up.
//
// render.js uses the same axes and frames per pixel, so the preview and the
// GLB sample the texture at the same place.

// [tangent (+u), bitangent (image up, -v)] per axis: 0 +X, 1 -X, 2 +Y, 3 -Y, 4 +Z, 5 -Z.
export const BOX_FRAMES = [
  [[0, 0, -1], [0, 1, 0]],
  [[0, 0, 1], [0, 1, 0]],
  [[1, 0, 0], [0, 0, -1]],
  [[1, 0, 0], [0, 0, 1]],
  [[1, 0, 0], [0, 1, 0]],
  [[-1, 0, 0], [0, 1, 0]]
];

/** The box side a face normal maps to (ties: Y, then Z, then X - floors and walls stay clean). */
export function boxAxis(nx, ny, nz) {
  const ax = Math.abs(nx), ay = Math.abs(ny), az = Math.abs(nz);
  if (ay >= ax && ay >= az) return ny >= 0 ? 2 : 3;
  if (az >= ax) return nz >= 0 ? 4 : 5;
  return nx >= 0 ? 0 : 1;
}

/** Texture coordinates of a point on a side, `scale` metres per repeat. */
export function boxUV(axis, x, y, z, scale, out) {
  const [t, b] = BOX_FRAMES[axis];
  out[0] = (x * t[0] + y * t[1] + z * t[2]) / scale;
  out[1] = -(x * b[0] + y * b[1] + z * b[2]) / scale;
  return out;
}

/**
 * Box-project a primitive (positions, normals, indices). Vertices shared by
 * triangles that face different sides are split. Returns new
 * { positions, normals, uvs, indices } (Float32Array / Uint32Array).
 */
export function projectPrimitive(prim, scale) {
  const P = prim.positions, N = prim.normals, I = prim.indices;
  const remap = new Map();
  const pos = [], nrm = [], uvs = [];
  const indices = new Uint32Array(I.length);
  const uv = [0, 0];
  for (let t = 0; t < I.length; t += 3) {
    const a = I[t] * 3, b = I[t + 1] * 3, c = I[t + 2] * 3;
    const e1x = P[b] - P[a], e1y = P[b + 1] - P[a + 1], e1z = P[b + 2] - P[a + 2];
    const e2x = P[c] - P[a], e2y = P[c + 1] - P[a + 1], e2z = P[c + 2] - P[a + 2];
    const axis = boxAxis(e1y * e2z - e1z * e2y, e1z * e2x - e1x * e2z, e1x * e2y - e1y * e2x);
    for (let k = 0; k < 3; k += 1) {
      const vi = I[t + k];
      const key = vi * 6 + axis;
      let out = remap.get(key);
      if (out === undefined) {
        out = pos.length / 3;
        remap.set(key, out);
        pos.push(P[vi * 3], P[vi * 3 + 1], P[vi * 3 + 2]);
        nrm.push(N[vi * 3], N[vi * 3 + 1], N[vi * 3 + 2]);
        boxUV(axis, P[vi * 3], P[vi * 3 + 1], P[vi * 3 + 2], scale, uv);
        uvs.push(uv[0], uv[1]);
      }
      indices[t + k] = out;
    }
  }
  return { positions: Float32Array.from(pos), normals: Float32Array.from(nrm), uvs: Float32Array.from(uvs), indices };
}
