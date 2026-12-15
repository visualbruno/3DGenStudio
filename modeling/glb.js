// Write a compiled model as a GLB, and read the model document back out of one.
//
// One NODE per part, named after it - so the rest of the app sees the parts:
// describe_mesh / edit_mesh_parts number them, rig_rigid_parts can give each
// its own bone, and the Mesh Editor lists them. Open surfaces get a
// double-sided material.
//
// Every part is TEXTURED (materials.js): box-projected UVs at the material's
// real-world scale (uv.js), and per material a base colour, an ORM image
// (occlusion / roughness / metalness) and a normal map (textures.js) - shared
// by every part with the same material, plain colours included. Tangents are
// MikkTSpace (src/utils/glbTangents.js), like every normal-mapped GLB the app
// writes. Glass uses KHR_materials_transmission + ior, glowing parts
// emissiveFactor + KHR_materials_emissive_strength.
//
// The document rides in the file itself (root `extras.genstudio.model`), the
// same choice the animation tools made for their clip specs: the GLB is
// self-describing, survives being copied or versioned, and open_model can turn
// any saved model back into an editable draft.
import { Buffer } from 'node:buffer';
import { parseGlb, serializeGlb } from '../meshPivot.js';
import { addTangentsToGlb } from '../src/utils/glbTangents.js';
import { MODEL_FORMAT, normalizeModel } from './doc.js';
import { DEFAULT_TEXTURE_SIZE, snapTextureSize } from './materials.js';
import { encodedTextures } from './textures.js';
import { lookJson } from './render.js';
import { projectPrimitive } from './uv.js';

const FLOAT = 5126;
const UINT = 5125;
const USHORT = 5123;
const ARRAY_BUFFER = 34962;
const ELEMENT_ARRAY_BUFFER = 34963;
const LINEAR = 9729;
const LINEAR_MIPMAP_LINEAR = 9987;
const REPEAT = 10497;

const srgbToLinear = c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const r4 = v => Math.round(v * 10000) / 10000;

/**
 * The model as GLB bytes (async: tangents load a WASM generator). Texture
 * sizes: each material's own resolution (default 1024); textureSize forces
 * one size for all (save_model's texture_size); maxTextureSize caps them
 * (drafts use 512: lighter files while the AI works).
 */
export async function writeModelGlb(compiled, { generator = '3D Gen Studio - Model with AI', maxTextureSize = null, textureSize = null } = {}) {
  const chunks = [];
  let byteLength = 0;
  const bufferViews = [];
  const accessors = [];
  const pushBytes = (buf, target) => {
    const pad = (4 - (byteLength % 4)) % 4;
    if (pad) { chunks.push(Buffer.alloc(pad)); byteLength += pad; }
    bufferViews.push({ buffer: 0, byteOffset: byteLength, byteLength: buf.length, ...(target ? { target } : {}) });
    chunks.push(buf);
    byteLength += buf.length;
    return bufferViews.length - 1;
  };
  const pushView = (typed, target) => pushBytes(Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength), target);

  // Images and textures, shared by identical bytes (plain parts reuse the
  // flat normal map; parts with one material share all three).
  const images = [];
  const textures = [];
  const imageKey = new Map();
  const textureFor = (img, name) => {
    const key = `${img.mimeType}:${img.data.length}:${img.data.subarray(0, 64).toString('base64')}:${img.data.subarray(-64).toString('base64')}`;
    let index = imageKey.get(key);
    if (index === undefined || !images[index]._data.equals(img.data)) {
      images.push({ name, mimeType: img.mimeType, bufferView: pushBytes(img.data), _data: img.data });
      textures.push({ sampler: 0, source: images.length - 1 });
      index = images.length - 1;
      imageKey.set(key, index);
    }
    return index;
  };

  const extensionsUsed = new Set();
  const materials = [];
  const materialKey = new Map();
  const sizeFor = (m) => {
    let size = textureSize ? snapTextureSize(textureSize) : (m.size || DEFAULT_TEXTURE_SIZE);
    if (maxTextureSize) size = Math.min(size, maxTextureSize);
    return size;
  };
  const materialFor = async (part, doubleSided) => {
    const m = part.material;
    const key = `${m.key}|${doubleSided}|${m.glass}|${m.emissive}|${m.emissiveStrength}`;
    if (!materialKey.has(key)) {
      const size = sizeFor(m);
      const enc = await encodedTextures(m, size);
      const base = m.preset === 'plain' ? part.name : (m.id || m.preset);
      const mat = {
        name: `${base}${doubleSided ? '_2s' : ''}`,
        pbrMetallicRoughness: {
          baseColorTexture: { index: textureFor(enc.albedo, `${base}_color`) },
          metallicRoughnessTexture: { index: textureFor(enc.orm, `${base}_orm`) },
          metallicFactor: 1,
          roughnessFactor: 1
        },
        normalTexture: { index: textureFor(enc.normal, `${base}_normal`) },
        occlusionTexture: { index: textureFor(enc.orm, `${base}_orm`) },
        extras: { genstudio: { material: m.preset, ...(m.preset === 'plain' ? {} : { materialId: m.id }), scale: r4(m.scale) } },
        ...(doubleSided ? { doubleSided: true } : {})
      };
      const ext = {};
      if (m.glass) {
        ext.KHR_materials_transmission = { transmissionFactor: 0.95 };
        ext.KHR_materials_ior = { ior: 1.5 };
      }
      if (m.emissive) {
        mat.emissiveFactor = m.emissive.map(c => r4(srgbToLinear(c)));
        if (m.emissiveStrength !== 1) ext.KHR_materials_emissive_strength = { emissiveStrength: r4(m.emissiveStrength) };
      }
      if (Object.keys(ext).length) {
        mat.extensions = ext;
        for (const name of Object.keys(ext)) extensionsUsed.add(name);
      }
      materialKey.set(key, materials.length);
      materials.push(mat);
    }
    return materialKey.get(key);
  };

  const meshes = [];
  const nodes = [];
  for (const part of compiled.parts) {
    const primitives = [];
    for (const source of part.primitives) {
      const prim = projectPrimitive(source, part.material.scale);
      const count = prim.positions.length / 3;
      const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < prim.positions.length; i += 3) {
        for (let c = 0; c < 3; c += 1) {
          min[c] = Math.min(min[c], prim.positions[i + c]);
          max[c] = Math.max(max[c], prim.positions[i + c]);
        }
      }
      accessors.push({ bufferView: pushView(prim.positions, ARRAY_BUFFER), componentType: FLOAT, count, type: 'VEC3', min, max });
      const posAcc = accessors.length - 1;
      accessors.push({ bufferView: pushView(prim.normals, ARRAY_BUFFER), componentType: FLOAT, count, type: 'VEC3' });
      const nrmAcc = accessors.length - 1;
      accessors.push({ bufferView: pushView(prim.uvs, ARRAY_BUFFER), componentType: FLOAT, count, type: 'VEC2' });
      const uvAcc = accessors.length - 1;
      const small = count < 65536;
      const idxView = pushView(small ? Uint16Array.from(prim.indices) : prim.indices, ELEMENT_ARRAY_BUFFER);
      accessors.push({ bufferView: idxView, componentType: small ? USHORT : UINT, count: prim.indices.length, type: 'SCALAR' });
      primitives.push({ attributes: { POSITION: posAcc, NORMAL: nrmAcc, TEXCOORD_0: uvAcc }, indices: accessors.length - 1, material: await materialFor(part, source.doubleSided) });
    }
    meshes.push({ name: part.name, primitives });
    nodes.push({ name: part.name, mesh: meshes.length - 1, extras: { genstudio: { modelPart: part.id } } });
  }
  for (const img of images) delete img._data;

  const json = {
    asset: { version: '2.0', generator },
    scene: 0,
    scenes: [{ name: compiled.doc.name, nodes: nodes.map((_, i) => i) }],
    nodes,
    meshes,
    materials,
    textures,
    images,
    samplers: [{ magFilter: LINEAR, minFilter: LINEAR_MIPMAP_LINEAR, wrapS: REPEAT, wrapT: REPEAT }],
    accessors,
    bufferViews,
    buffers: [{ byteLength }],
    // The look rides along: the app's viewer shows the model in its own light.
    extras: { genstudio: { model: compiled.doc, ...(compiled.bounds ? { look: lookJson(compiled) } : {}) } }
  };
  if (extensionsUsed.size) json.extensionsUsed = [...extensionsUsed];
  if (!nodes.length) {
    // An empty model is still a valid file (nothing to draw yet).
    for (const key of ['buffers', 'bufferViews', 'accessors', 'meshes', 'materials', 'textures', 'images', 'samplers']) delete json[key];
    return serializeGlb(json, null);
  }
  const glb = serializeGlb(json, Buffer.concat(chunks));
  const { buffer } = await addTangentsToGlb(glb);
  return Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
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
