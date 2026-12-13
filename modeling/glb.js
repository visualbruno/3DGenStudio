// Write a compiled model as a GLB, and read the model document back out of one.
//
// One NODE per part, named after it - so the rest of the app sees the parts:
// describe_mesh / edit_mesh_parts number them, rig_rigid_parts can give each
// its own bone, and the Mesh Editor lists them. One material per distinct
// colour / roughness / metalness. Open surfaces get a double-sided material.
//
// The document rides in the file itself (root `extras.genstudio.model`), the
// same choice the animation tools made for their clip specs: the GLB is
// self-describing, survives being copied or versioned, and open_model can turn
// any saved model back into an editable draft.
import { Buffer } from 'node:buffer';
import { parseGlb, serializeGlb } from '../meshPivot.js';
import { MODEL_FORMAT, normalizeModel } from './doc.js';

const FLOAT = 5126;
const UINT = 5125;
const USHORT = 5123;
const ARRAY_BUFFER = 34962;
const ELEMENT_ARRAY_BUFFER = 34963;

const srgbToLinear = c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

export function writeModelGlb(compiled, { generator = '3D Gen Studio - Model with AI' } = {}) {
  const chunks = [];
  let byteLength = 0;
  const bufferViews = [];
  const accessors = [];
  const pushView = (typed, target) => {
    const buf = Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength);
    const pad = (4 - (byteLength % 4)) % 4;
    if (pad) { chunks.push(Buffer.alloc(pad)); byteLength += pad; }
    bufferViews.push({ buffer: 0, byteOffset: byteLength, byteLength: buf.length, target });
    chunks.push(buf);
    byteLength += buf.length;
    return bufferViews.length - 1;
  };

  const materials = [];
  const materialKey = new Map();
  const materialFor = (part, doubleSided) => {
    // Op colours are sRGB ("#8b5a2b" as picked from the reference); glTF's
    // baseColorFactor is LINEAR. Written as is, every colour came out washed
    // out (a brown chair rendered cream).
    const color = part.color.map(c => Math.round(srgbToLinear(c) * 10000) / 10000);
    const key = JSON.stringify([color, part.roughness, part.metallic, doubleSided]);
    if (!materialKey.has(key)) {
      materialKey.set(key, materials.length);
      materials.push({
        name: `${part.name}${doubleSided ? '_2s' : ''}`,
        pbrMetallicRoughness: { baseColorFactor: [...color, 1], metallicFactor: part.metallic, roughnessFactor: part.roughness },
        ...(doubleSided ? { doubleSided: true } : {})
      });
    }
    return materialKey.get(key);
  };

  const meshes = [];
  const nodes = [];
  for (const part of compiled.parts) {
    const primitives = [];
    for (const prim of part.primitives) {
      const count = prim.positions.length / 3;
      const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < prim.positions.length; i += 3) {
        for (let c = 0; c < 3; c += 1) {
          min[c] = Math.min(min[c], prim.positions[i + c]);
          max[c] = Math.max(max[c], prim.positions[i + c]);
        }
      }
      const posView = pushView(Float32Array.from(prim.positions), ARRAY_BUFFER);
      accessors.push({ bufferView: posView, componentType: FLOAT, count, type: 'VEC3', min, max });
      const posAcc = accessors.length - 1;
      const nrmView = pushView(Float32Array.from(prim.normals), ARRAY_BUFFER);
      accessors.push({ bufferView: nrmView, componentType: FLOAT, count, type: 'VEC3' });
      const nrmAcc = accessors.length - 1;
      const small = count < 65536;
      const idxView = pushView(small ? Uint16Array.from(prim.indices) : Uint32Array.from(prim.indices), ELEMENT_ARRAY_BUFFER);
      accessors.push({ bufferView: idxView, componentType: small ? USHORT : UINT, count: prim.indices.length, type: 'SCALAR' });
      primitives.push({ attributes: { POSITION: posAcc, NORMAL: nrmAcc }, indices: accessors.length - 1, material: materialFor(part, prim.doubleSided) });
    }
    meshes.push({ name: part.name, primitives });
    nodes.push({ name: part.name, mesh: meshes.length - 1, extras: { genstudio: { modelPart: part.id } } });
  }

  const json = {
    asset: { version: '2.0', generator },
    scene: 0,
    scenes: [{ name: compiled.doc.name, nodes: nodes.map((_, i) => i) }],
    nodes,
    meshes,
    materials,
    accessors,
    bufferViews,
    buffers: [{ byteLength }],
    extras: { genstudio: { model: compiled.doc } }
  };
  if (!nodes.length) {
    // An empty model is still a valid file (nothing to draw yet).
    delete json.buffers;
    delete json.bufferViews;
    delete json.accessors;
    delete json.meshes;
    delete json.materials;
  }
  return serializeGlb(json, byteLength ? Buffer.concat(chunks) : null);
}

/** The model document stored in a GLB, or null when it was not made here. */
export function readModelDoc(buffer) {
  try {
    const { json } = parseGlb(buffer);
    const doc = json?.extras?.genstudio?.model;
    if (!doc || doc.format !== MODEL_FORMAT) return null;
    return normalizeModel(doc);
  } catch {
    return null;
  }
}
