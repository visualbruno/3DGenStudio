// node --test src/utils/glbTangents.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { addTangentsToGlb, parseGlbBytes, serializeGlbBytes } from './glbTangents.js'

// --- a tiny GLB builder ------------------------------------------------------

const FLOAT = 5126
const UNSIGNED_BYTE = 5121
const UNSIGNED_SHORT = 5123

function buildGlb({ primitives, materials, extensionsUsed, extraImage = false }) {
  const json = { asset: { version: '2.0' }, accessors: [], bufferViews: [], buffers: [{ byteLength: 0 }], meshes: [{ primitives: [] }], materials }
  if (extensionsUsed) json.extensionsUsed = extensionsUsed
  const parts = []
  let length = 0
  const view = (bytes) => {
    const pad = (4 - (length % 4)) % 4
    if (pad) { parts.push(new Uint8Array(pad)); length += pad }
    parts.push(bytes)
    const index = json.bufferViews.push({ buffer: 0, byteOffset: length, byteLength: bytes.byteLength }) - 1
    length += bytes.byteLength
    return index
  }
  const accessor = (array, type, componentType, extra = {}) => {
    const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength)
    const size = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[type]
    const definition = { bufferView: view(bytes), componentType, count: array.length / size, type, ...extra }
    return json.accessors.push(definition) - 1
  }
  const cache = new Map()
  const shared = (key, make) => {
    if (!cache.has(key)) cache.set(key, make())
    return cache.get(key)
  }
  for (const p of primitives) {
    const attributes = {}
    for (const [name, { array, type, componentType = FLOAT, normalized, key }] of Object.entries(p.attributes)) {
      const make = () => {
        const extra = normalized ? { normalized: true } : {}
        if (name === 'POSITION') {
          extra.min = [0, 1, 2].map(k => Math.min(...array.filter((_, i) => i % 3 === k)))
          extra.max = [0, 1, 2].map(k => Math.max(...array.filter((_, i) => i % 3 === k)))
        }
        return accessor(array, type, componentType, extra)
      }
      attributes[name] = key ? shared(key, make) : make()
    }
    const primitive = { attributes, material: p.material }
    if (p.indices) primitive.indices = p.indicesKey ? shared(p.indicesKey, () => accessor(p.indices, 'SCALAR', UNSIGNED_SHORT)) : accessor(p.indices, 'SCALAR', UNSIGNED_SHORT)
    const bounds = array => ({
      min: [0, 1, 2].map(k => Math.min(...array.filter((_, i) => i % 3 === k))),
      max: [0, 1, 2].map(k => Math.max(...array.filter((_, i) => i % 3 === k))),
    })
    if (p.targets) primitive.targets = p.targets.map(target => ({ POSITION: accessor(target, 'VEC3', FLOAT, bounds(target)) }))
    if (p.extensions) primitive.extensions = p.extensions
    json.meshes[0].primitives.push(primitive)
  }
  if (extraImage) {
    json.images = [{ mimeType: 'image/png', bufferView: view(new Uint8Array([137, 80, 78, 71, 1, 2, 3])) }]
    json.textures = [{ source: 0 }]
  }
  const bin = new Uint8Array(Math.ceil(length / 4) * 4)
  let offset = 0
  for (const part of parts) { bin.set(part, offset); offset += part.byteLength }
  json.buffers[0].byteLength = bin.byteLength
  return serializeGlbBytes(json, bin)
}

// Read an accessor back as plain numbers (tightly packed or strided).
function read(json, bin, index) {
  const a = json.accessors[index]
  const v = json.bufferViews[a.bufferView]
  const n = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[a.type]
  const size = { 5121: 1, 5123: 2, 5125: 4, 5126: 4 }[a.componentType]
  const stride = v.byteStride || n * size
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  const get = { 5121: o => dv.getUint8(o), 5123: o => dv.getUint16(o, true), 5125: o => dv.getUint32(o, true), 5126: o => dv.getFloat32(o, true) }[a.componentType]
  const out = []
  for (let i = 0; i < a.count; i++) {
    const row = []
    for (let k = 0; k < n; k++) row.push(get((v.byteOffset || 0) + (a.byteOffset || 0) + i * stride + k * size))
    out.push(n === 1 ? row[0] : row)
  }
  return out
}

// Every bufferView is used, and every view lies inside the binary chunk.
function assertTidy(json, bin) {
  const used = new Set([
    ...json.accessors.map(a => a.bufferView),
    ...(json.images || []).map(i => i.bufferView),
  ])
  json.bufferViews.forEach((view, index) => {
    assert.ok(used.has(index), `bufferView ${index} is unused`)
    assert.ok(view.byteOffset + view.byteLength <= bin.byteLength, `bufferView ${index} runs past the binary`)
    assert.equal(view.byteOffset % 4, 0, `bufferView ${index} is not 4-byte aligned`)
    if (view.byteStride) assert.equal(view.byteStride % 4, 0)
  })
}

const NORMAL_MAPPED = [{ normalTexture: { index: 0 } }]

// Two triangles sharing the edge (1, 2) in space AND in UV — welded — but with
// the second triangle's UVs mirrored, so its tangent handedness is opposite.
// Every vertex on the shared edge must split; the outer ones must not.
function mirroredQuad() {
  return {
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 2, 1, 0]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new Float32Array([0, 1, 1, 1, 1, 0, 0, 0]), // vertex 3 mirrors vertex 0 across the seam
    indices: new Uint16Array([0, 1, 2, 1, 3, 2]),
  }
}

test('flat, well-mapped quad gains one TANGENT and no new vertices', async () => {
  const glb = buildGlb({
    materials: NORMAL_MAPPED,
    primitives: [{
      material: 0,
      attributes: {
        POSITION: { array: new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]), type: 'VEC3' },
        NORMAL: { array: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]), type: 'VEC3' },
        TEXCOORD_0: { array: new Float32Array([0, 1, 1, 1, 1, 0, 0, 0]), type: 'VEC2' },
      },
      indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
    }],
  })
  const result = await addTangentsToGlb(glb)
  assert.equal(result.primitives, 1)
  assert.equal(result.splitVertices, 0)
  const { json, bin } = parseGlbBytes(result.buffer)
  const tangents = read(json, bin, json.meshes[0].primitives[0].attributes.TANGENT)
  assert.equal(tangents.length, 4)
  for (const [x, y, z, w] of tangents) {
    // U runs along +X, so T = +X. The image's "up" — where a glTF normal map's
    // green points — is decreasing V, which on this quad is +Y. glTF's bitangent
    // is cross(N, T) * w = cross(+Z, +X) * w = +Y * w, so w must be +1.
    // (MikkTSpace on these raw UVs says -1: its bitangent follows INCREASING V.)
    assert.ok(Math.abs(x - 1) < 1e-5 && Math.abs(y) < 1e-5 && Math.abs(z) < 1e-5, `tangent ${[x, y, z]}`)
    assert.equal(w, 1)
  }
  assertTidy(json, bin)
})

test('a welded mirror seam splits exactly the seam vertices, carrying every attribute', async () => {
  const q = mirroredQuad()
  const glb = buildGlb({
    materials: NORMAL_MAPPED,
    primitives: [{
      material: 0,
      attributes: {
        POSITION: { array: q.positions, type: 'VEC3' },
        NORMAL: { array: q.normals, type: 'VEC3' },
        TEXCOORD_0: { array: q.uvs, type: 'VEC2' },
        // 3-byte elements: must come out padded to a 4-byte stride.
        COLOR_0: { array: new Uint8Array([10, 11, 12, 20, 21, 22, 30, 31, 32, 40, 41, 42]), type: 'VEC3', componentType: UNSIGNED_BYTE, normalized: true },
        JOINTS_0: { array: new Uint8Array([0, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0]), type: 'VEC4', componentType: UNSIGNED_BYTE },
        WEIGHTS_0: { array: new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]), type: 'VEC4' },
      },
      indices: q.indices,
      targets: [new Float32Array([0, 0, 0.1, 0, 0, 0.2, 0, 0, 0.3, 0, 0, 0.4])],
    }],
  })
  const result = await addTangentsToGlb(glb)
  assert.equal(result.primitives, 1)
  assert.equal(result.splitVertices, 2, 'vertices 1 and 2 sit on the seam')

  const { json, bin } = parseGlbBytes(result.buffer)
  const primitive = json.meshes[0].primitives[0]
  const indices = read(json, bin, primitive.indices)
  const attribute = name => read(json, bin, primitive.attributes[name])
  const positions = attribute('POSITION')
  const tangents = attribute('TANGENT')
  assert.equal(positions.length, 6)
  for (const name of ['NORMAL', 'TEXCOORD_0', 'COLOR_0', 'JOINTS_0', 'WEIGHTS_0', 'TANGENT']) {
    assert.equal(attribute(name).length, 6, `${name} grew with the split`)
  }
  assert.equal(read(json, bin, primitive.targets[0].POSITION).length, 6, 'morph target grew with the split')

  // Each split vertex is an exact copy of its source in every attribute.
  const source = { 4: null, 5: null }
  for (let c = 0; c < 6; c++) if (indices[c] >= 4) source[indices[c]] = [0, 1, 2, 1, 3, 2][c]
  for (const [copy, from] of Object.entries(source)) {
    for (const name of ['POSITION', 'NORMAL', 'TEXCOORD_0', 'COLOR_0', 'JOINTS_0', 'WEIGHTS_0']) {
      assert.deepEqual(attribute(name)[copy], attribute(name)[from], `${name} of split vertex ${copy}`)
    }
    assert.deepEqual(read(json, bin, primitive.targets[0].POSITION)[copy], read(json, bin, primitive.targets[0].POSITION)[from])
  }
  // The two triangles now have opposite handedness and share no tangent vertex.
  const w = c => tangents[indices[c]][3]
  assert.ok([0, 1, 2].every(c => w(c) === w(0)))
  assert.ok([3, 4, 5].every(c => w(c) === -w(0)))
  assert.ok(json.accessors[primitive.attributes.POSITION].min, 'POSITION keeps its bounds')
  assert.equal(json.bufferViews[json.accessors[primitive.attributes.COLOR_0].bufferView].byteStride, 4)
  assertTidy(json, bin)
})

test('primitives sharing accessors both get split without corrupting each other', async () => {
  const q = mirroredQuad()
  const shared = {
    POSITION: { array: q.positions, type: 'VEC3', key: 'p' },
    NORMAL: { array: q.normals, type: 'VEC3', key: 'n' },
    TEXCOORD_0: { array: q.uvs, type: 'VEC2', key: 'u' },
  }
  const glb = buildGlb({
    materials: [{ normalTexture: { index: 0 } }, { normalTexture: { index: 0 } }],
    primitives: [
      { material: 0, attributes: shared, indices: q.indices, indicesKey: 'i' },
      { material: 1, attributes: shared, indices: q.indices, indicesKey: 'i' },
    ],
    extraImage: true,
  })
  const result = await addTangentsToGlb(glb)
  assert.equal(result.primitives, 2)
  const { json, bin } = parseGlbBytes(result.buffer)
  const [a, b] = json.meshes[0].primitives
  for (const primitive of [a, b]) {
    const indices = read(json, bin, primitive.indices)
    assert.equal(read(json, bin, primitive.attributes.POSITION).length, 6)
    assert.equal(read(json, bin, primitive.attributes.TANGENT).length, 6)
    assert.ok(indices.every(i => i < 6))
  }
  // The image survived compaction byte for byte.
  const image = json.bufferViews[json.images[0].bufferView]
  assert.deepEqual([...bin.subarray(image.byteOffset, image.byteOffset + image.byteLength)], [137, 80, 78, 71, 1, 2, 3])
  assertTidy(json, bin)
})

test('non-indexed geometry takes tangents per vertex', async () => {
  const glb = buildGlb({
    materials: NORMAL_MAPPED,
    primitives: [{
      material: 0,
      attributes: {
        POSITION: { array: new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0]), type: 'VEC3' },
        NORMAL: { array: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), type: 'VEC3' },
        TEXCOORD_0: { array: new Float32Array([0, 1, 1, 1, 1, 0]), type: 'VEC2' },
      },
    }],
  })
  const result = await addTangentsToGlb(glb)
  assert.equal(result.primitives, 1)
  const { json, bin } = parseGlbBytes(result.buffer)
  assert.equal(read(json, bin, json.meshes[0].primitives[0].attributes.TANGENT).length, 3)
})

test('leaves alone what it should not touch', async () => {
  const attributes = {
    POSITION: { array: new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0]), type: 'VEC3' },
    TEXCOORD_0: { array: new Float32Array([0, 1, 1, 1, 1, 0]), type: 'VEC2' },
  }
  // No normal map anywhere: the input bytes come back untouched.
  const plain = buildGlb({ materials: [{}], primitives: [{ material: 0, attributes: { ...attributes, NORMAL: { array: new Float32Array(9).fill(0).map((_, i) => (i % 3 === 2 ? 1 : 0)), type: 'VEC3' } } }] })
  const untouched = await addTangentsToGlb(plain)
  assert.equal(untouched.primitives, 0)
  assert.deepEqual([...untouched.buffer], [...plain])

  // Normal-mapped but NORMAL-less (drawn flat), and normal-mapped through a
  // rotated texture transform: both skipped, with the reason.
  const skipped = await addTangentsToGlb(buildGlb({
    materials: [{ normalTexture: { index: 0 } }, { normalTexture: { index: 0, extensions: { KHR_texture_transform: { rotation: 0.5 } } } }],
    primitives: [
      { material: 0, attributes },
      { material: 1, attributes: { ...attributes, NORMAL: { array: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), type: 'VEC3' } } },
    ],
  }))
  assert.equal(skipped.primitives, 0)
  assert.deepEqual(skipped.skipped, ['no normals', 'rotated texture transform'])
})

test('a file with an unknown extension keeps its layout rather than be renumbered', async () => {
  const q = mirroredQuad()
  const glb = buildGlb({
    materials: NORMAL_MAPPED,
    extensionsUsed: ['EXT_something_holding_buffer_views'],
    primitives: [{
      material: 0,
      attributes: {
        POSITION: { array: q.positions, type: 'VEC3' },
        NORMAL: { array: q.normals, type: 'VEC3' },
        TEXCOORD_0: { array: q.uvs, type: 'VEC2' },
      },
      indices: q.indices,
    }],
  })
  const before = parseGlbBytes(glb).json.bufferViews.length
  const result = await addTangentsToGlb(glb)
  assert.equal(result.splitVertices, 2)
  const { json } = parseGlbBytes(result.buffer)
  // Old views kept (now unused), new ones appended after them.
  assert.ok(json.bufferViews.length > before)
  json.bufferViews.slice(0, before).forEach((view, index) => assert.deepEqual(view, parseGlbBytes(glb).json.bufferViews[index]))
})
