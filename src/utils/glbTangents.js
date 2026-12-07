// MikkTSpace tangents for normal-mapped glTF primitives, added to a GLB as it is
// written. Runs unchanged in the browser (exportGlb in meshExport.js) and in
// Node (batch/glbTangents.js, behind the Bake and PBR stages).
//
// WHY: every tangent-space normal map the app makes is baked by Blender, and
// Blender bakes against MikkTSpace tangents. A GLB without a TANGENT attribute
// leaves the frame to the viewer: glTF says "compute MikkTSpace", but three.js
// builds a per-pixel frame from screen-space UV derivatives instead, which only
// approximates it. Measured against a Blender ground truth (an object-space bake
// of the same high poly, decoded and compared per texel) on five real assets:
// with these tangents the decoded normal is within 0.02-0.5 deg of the truth on
// average (p99 0.07-2.9 deg), with the derivative frame 0.16-1.2 deg (p99
// 1.0-7.0 deg) — 3-8x further off, worst on low-poly meshes with big faces.
//
// WHY AT THE GLB LEVEL, after GLTFExporter rather than on three.js geometry: a
// glTF normal texture means the same thing with or without TANGENT (the file's
// frame is MikkTSpace either way; only three's loader compensates its own
// derivative frame by negating normalScale.y). So adding the attribute to a
// written file changes nothing about the material or the texture bytes, and
// touches no live scene object. The reverse direction is NOT free — see
// dropLoadedTangents in normalMapConvention.js for the load side.
//
// meshopt_generateTangents with the Compatible flag reproduces the reference
// mikktspace port three ships (examples/jsm/libs/mikktspace) to ~0.01-0.04 deg
// mean on real meshes, 10x faster. The only disagreements are on triangles with
// ~zero UV area, where the reference writes a ZERO tangent (NaN in three's
// shader) and meshopt a usable fallback.
//
// Handedness: meshopt (like mikktspace) computes w for the UVs as given, and
// glTF UVs run V down the image, so w is negated — the same thing three's
// computeMikkTSpaceTangents does with its default negateSign. Verified against
// the Blender bake: the negated sign decodes to 0.02 deg, the raw one to 4-15.

const TRIANGLES = 4
const FLOAT = 5126
const UNSIGNED_SHORT = 5123
const UNSIGNED_INT = 5125
const ARRAY_BUFFER = 34962
const ELEMENT_ARRAY_BUFFER = 34963
const GLB_MAGIC = 0x46546c67 // 'glTF'
const CHUNK_JSON = 0x4e4f534a
const CHUNK_BIN = 0x004e4942

// These compress bufferViews, so the raw bytes are not vertex data.
const COMPRESSION_EXTENSIONS = ['KHR_draco_mesh_compression', 'EXT_meshopt_compression', 'KHR_meshopt_compression']

const COMPONENT_BYTES = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }
const TYPE_COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 }
// Divisors for normalized integer components (glTF 3.11).
const NORMALIZED_DIVISOR = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 }

// Two corners of one vertex share its tangent when they agree this closely.
// MikkTSpace hands every corner of a vertex in one tangent group the identical
// value, so this only absorbs float noise; a real disagreement (a mirrored UV
// island welded to its twin, a split tangent group) is degrees, not this.
const SAME_TANGENT_DOT = 0.99999

let generatorPromise = null

// The wasm tangent generator, loaded once. Null when it cannot run here, which
// callers treat as "write the file without tangents" — the file is still valid,
// it is only rendered with the viewer's own frame.
export function loadTangentGenerator() {
  if (!generatorPromise) {
    generatorPromise = import('meshoptimizer/tangents')
      .then(async ({ MeshoptTangents }) => {
        await MeshoptTangents.ready
        return MeshoptTangents.supported ? MeshoptTangents : null
      })
      .catch(error => {
        console.warn('MikkTSpace tangents unavailable; normal-mapped meshes are written without them.', error)
        return null
      })
  }
  return generatorPromise
}

// --- GLB container -----------------------------------------------------------

function toBytes(data) {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  throw new Error('Expected GLB bytes')
}

export function parseGlbBytes(data) {
  const bytes = toBytes(data)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.byteLength < 20 || view.getUint32(0, true) !== GLB_MAGIC) throw new Error('Not a GLB file')
  let offset = 12
  let json = null
  let bin = null
  while (offset + 8 <= bytes.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    const chunk = bytes.subarray(offset + 8, offset + 8 + length)
    if (type === CHUNK_JSON) json = JSON.parse(new TextDecoder().decode(chunk))
    else if (type === CHUNK_BIN && !bin) bin = chunk
    offset += 8 + length
  }
  if (!json) throw new Error('GLB has no JSON chunk')
  return { json, bin }
}

export function serializeGlbBytes(json, bin) {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json))
  const jsonLength = Math.ceil(jsonBytes.length / 4) * 4
  const binLength = bin ? Math.ceil(bin.length / 4) * 4 : 0
  const total = 12 + 8 + jsonLength + (bin ? 8 + binLength : 0)
  const out = new Uint8Array(total)
  const view = new DataView(out.buffer)
  view.setUint32(0, GLB_MAGIC, true)
  view.setUint32(4, 2, true)
  view.setUint32(8, total, true)
  view.setUint32(12, jsonLength, true)
  view.setUint32(16, CHUNK_JSON, true)
  out.set(jsonBytes, 20)
  out.fill(0x20, 20 + jsonBytes.length, 20 + jsonLength) // JSON pads with spaces
  if (bin) {
    const at = 20 + jsonLength
    view.setUint32(at, binLength, true)
    view.setUint32(at + 4, CHUNK_BIN, true)
    out.set(bin, at + 8) // the zero padding is already there
  }
  return out
}

// --- accessors ---------------------------------------------------------------

// Where an accessor's elements live, or null for anything that cannot be read
// faithfully from the GLB's own binary chunk (sparse, external, no view).
function accessorLayout(json, bin, index) {
  const accessor = json.accessors?.[index]
  if (!accessor || accessor.sparse || accessor.bufferView === undefined || !bin) return null
  const view = json.bufferViews?.[accessor.bufferView]
  if (!view || (view.buffer ?? 0) !== 0 || json.buffers?.[0]?.uri !== undefined) return null
  const components = TYPE_COMPONENTS[accessor.type]
  const componentBytes = COMPONENT_BYTES[accessor.componentType]
  if (!components || !componentBytes) return null
  const elementBytes = components * componentBytes
  const stride = view.byteStride || elementBytes
  const start = (view.byteOffset || 0) + (accessor.byteOffset || 0)
  if (start + stride * (accessor.count - 1) + elementBytes > bin.byteLength) return null
  return { accessor, components, componentBytes, elementBytes, stride, start }
}

// An accessor as floats (normalized integers decoded), or null.
function readFloats(json, bin, index, { allowIntegers = true } = {}) {
  const layout = accessorLayout(json, bin, index)
  if (!layout) return null
  const { accessor, components, componentBytes, stride, start } = layout
  const type = accessor.componentType
  if (type !== FLOAT && (!allowIntegers || !accessor.normalized)) return null
  const data = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  const read = {
    5120: o => data.getInt8(o), 5121: o => data.getUint8(o),
    5122: o => data.getInt16(o, true), 5123: o => data.getUint16(o, true),
    5126: o => data.getFloat32(o, true),
  }[type]
  if (!read) return null
  const divisor = type === FLOAT ? 1 : NORMALIZED_DIVISOR[type]
  const out = new Float32Array(accessor.count * components)
  for (let i = 0; i < accessor.count; i++) {
    for (let k = 0; k < components; k++) {
      const value = read(start + i * stride + k * componentBytes)
      out[i * components + k] = divisor === 1 ? value : Math.max(value / divisor, -1)
    }
  }
  return out
}

function readIndices(json, bin, index) {
  const layout = accessorLayout(json, bin, index)
  if (!layout || layout.components !== 1) return null
  const { accessor, componentBytes, stride, start } = layout
  const data = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  const read = { 1: o => data.getUint8(o), 2: o => data.getUint16(o, true), 4: o => data.getUint32(o, true) }[componentBytes]
  const out = new Uint32Array(accessor.count)
  for (let i = 0; i < accessor.count; i++) out[i] = read(start + i * stride)
  return out
}

// --- tangents ----------------------------------------------------------------

// Why a primitive cannot take tangents, or '' when it can.
function unsuitable(json, primitive) {
  if ((primitive.mode ?? TRIANGLES) !== TRIANGLES) return 'not triangles'
  if (primitive.extensions && Object.keys(primitive.extensions).some(name => COMPRESSION_EXTENSIONS.includes(name))) return 'compressed'
  const attributes = primitive.attributes || {}
  if (attributes.TANGENT !== undefined) return 'has tangents'
  const material = json.materials?.[primitive.material]
  const normalTexture = material?.normalTexture
  if (!normalTexture) return 'no normal map'
  if (attributes.POSITION === undefined) return 'no positions'
  // glTF says draw a NORMAL-less primitive flat; tangents against invented
  // normals would not match what any viewer shades with.
  if (attributes.NORMAL === undefined) return 'no normals'
  if (attributes[`TEXCOORD_${normalTexture.texCoord ?? 0}`] === undefined) return 'no normal-map UVs'
  // A rotated or mirrored texture transform turns the frame the map was baked
  // in; tangents from the raw UVs would be wrong by exactly that turn. A plain
  // positive scale (tiling) only stretches it, which normalisation removes.
  const transform = normalTexture.extensions?.KHR_texture_transform
  if (transform) {
    if (transform.rotation) return 'rotated texture transform'
    if ((transform.scale || []).some(value => value < 0)) return 'mirrored texture transform'
    if (transform.texCoord !== undefined && transform.texCoord !== (normalTexture.texCoord ?? 0)) return 'texture transform UV set'
  }
  return ''
}

// Per-corner glTF tangents for one primitive, or null.
function cornerTangents(generator, json, bin, primitive) {
  const attributes = primitive.attributes
  const positions = readFloats(json, bin, attributes.POSITION, { allowIntegers: false })
  const normals = readFloats(json, bin, attributes.NORMAL)
  const uvSet = json.materials[primitive.material].normalTexture.texCoord ?? 0
  const uvs = readFloats(json, bin, attributes[`TEXCOORD_${uvSet}`])
  if (!positions || !normals || !uvs) return null
  const vertexCount = positions.length / 3
  if (normals.length !== vertexCount * 3 || uvs.length !== vertexCount * 2 || vertexCount === 0) return null

  let indices = null
  if (primitive.indices !== undefined) {
    indices = readIndices(json, bin, primitive.indices)
    if (!indices) return null
    for (let i = 0; i < indices.length; i++) if (indices[i] >= vertexCount) return null
  }
  const cornerCount = indices ? indices.length : vertexCount
  if (cornerCount < 3 || cornerCount % 3 !== 0) return null

  // The generator wants unit normals; exporters do not all promise them.
  for (let i = 0; i < normals.length; i += 3) {
    const length = Math.hypot(normals[i], normals[i + 1], normals[i + 2])
    if (length > 0) {
      normals[i] /= length
      normals[i + 1] /= length
      normals[i + 2] /= length
    } else {
      normals[i + 2] = 1
    }
  }

  const tangents = generator.generateTangents(indices, positions, 3, normals, 3, uvs, 2, ['Compatible'])
  for (let c = 0; c < cornerCount; c++) {
    const o = c * 4
    if (![tangents[o], tangents[o + 1], tangents[o + 2], tangents[o + 3]].every(Number.isFinite)) {
      tangents[o] = 1
      tangents[o + 1] = 0
      tangents[o + 2] = 0
      tangents[o + 3] = 1
    }
    tangents[o + 3] = tangents[o + 3] < 0 ? 1 : -1 // glTF handedness — see the header
  }
  return { tangents, indices, vertexCount, cornerCount }
}

// One tangent per vertex, splitting a vertex only where its corners disagree.
// Original vertices keep their index; a split appends a copy at the end, so a
// primitive with no disagreement keeps its whole layout and only gains TANGENT.
function assignTangents({ tangents, indices, vertexCount, cornerCount }) {
  const perVertex = new Float32Array(vertexCount * 4)
  const assigned = new Uint8Array(vertexCount)
  const extraSources = [] // new vertex k (index vertexCount + k) copies extraSources[k]
  const extraTangents = []
  const splitsOf = new Map() // source vertex -> new vertex indices
  let newIndices = null

  const same = (a, ao, b, bo) => a[ao + 3] === b[bo + 3]
    && a[ao] * b[bo] + a[ao + 1] * b[bo + 1] + a[ao + 2] * b[bo + 2] > SAME_TANGENT_DOT

  for (let c = 0; c < cornerCount; c++) {
    const v = indices ? indices[c] : c
    const o = c * 4
    if (!assigned[v]) {
      assigned[v] = 1
      perVertex.set(tangents.subarray(o, o + 4), v * 4)
      continue
    }
    if (same(tangents, o, perVertex, v * 4)) continue
    // Corners disagree. Without indices every vertex has exactly one corner, so
    // this is unreachable there.
    if (!newIndices) newIndices = Uint32Array.from(indices)
    const splits = splitsOf.get(v) || []
    const existing = splits.find(k => same(tangents, o, extraTangents[k - vertexCount], 0))
    if (existing !== undefined) {
      newIndices[c] = existing
      continue
    }
    const created = vertexCount + extraSources.length
    extraSources.push(v)
    extraTangents.push(tangents.slice(o, o + 4))
    splits.push(created)
    splitsOf.set(v, splits)
    newIndices[c] = created
  }

  // Vertices no triangle reaches still need a valid unit tangent.
  for (let v = 0; v < vertexCount; v++) {
    if (!assigned[v]) perVertex.set([1, 0, 0, 1], v * 4)
  }

  if (!extraSources.length) return { tangents: perVertex, extraSources, indices: null }
  const all = new Float32Array((vertexCount + extraSources.length) * 4)
  all.set(perVertex)
  extraTangents.forEach((tangent, k) => all.set(tangent, (vertexCount + k) * 4))
  return { tangents: all, extraSources, indices: newIndices }
}

// --- writing -----------------------------------------------------------------

// Appends bufferViews to the binary chunk being rebuilt.
function createWriter(json, bin) {
  const parts = [bin ? bin.slice() : new Uint8Array(0)]
  let length = parts[0].length
  json.bufferViews = json.bufferViews || []
  json.accessors = json.accessors || []
  return {
    view(bytes, { target, byteStride } = {}) {
      const pad = (4 - (length % 4)) % 4
      if (pad) {
        parts.push(new Uint8Array(pad))
        length += pad
      }
      const view = { buffer: 0, byteOffset: length, byteLength: bytes.byteLength }
      if (byteStride) view.byteStride = byteStride
      if (target) view.target = target
      parts.push(bytes)
      length += bytes.byteLength
      return json.bufferViews.push(view) - 1
    },
    finish() {
      const out = new Uint8Array(length)
      let offset = 0
      for (const part of parts) {
        out.set(part, offset)
        offset += part.byteLength
      }
      return out
    },
  }
}

function writeTangentAccessor(json, writer, tangents) {
  const view = writer.view(new Uint8Array(tangents.buffer, tangents.byteOffset, tangents.byteLength), { target: ARRAY_BUFFER })
  return json.accessors.push({ bufferView: view, componentType: FLOAT, count: tangents.length / 4, type: 'VEC4' }) - 1
}

// How many places use an accessor. Only an accessor this primitive alone uses
// may be rewritten in place; a shared one is copied instead, or the other user
// would silently gain the split vertices too.
function accessorUses(json, index) {
  let uses = 0
  const count = value => { if (value === index) uses += 1 }
  for (const mesh of json.meshes || []) {
    for (const primitive of mesh.primitives || []) {
      count(primitive.indices)
      Object.values(primitive.attributes || {}).forEach(count)
      for (const target of primitive.targets || []) Object.values(target).forEach(count)
    }
  }
  for (const skin of json.skins || []) count(skin.inverseBindMatrices)
  for (const animation of json.animations || []) {
    for (const sampler of animation.samplers || []) {
      count(sampler.input)
      count(sampler.output)
    }
  }
  for (const node of json.nodes || []) {
    Object.values(node.extensions?.EXT_mesh_gpu_instancing?.attributes || {}).forEach(count)
  }
  return uses
}

// Point `index` at new data: in place when nothing else uses the accessor (its
// old bufferView is then dropped by compactBinary), as a new accessor otherwise.
// Returns the accessor index the caller should reference.
function putAccessor(json, index, definition) {
  if (index !== undefined && accessorUses(json, index) === 1) {
    json.accessors[index] = definition
    return index
  }
  return json.accessors.push(definition) - 1
}

// A vertex accessor with `extraSources` appended: element for element, whatever
// its type, so skin weights, colours and morph targets come along exactly. Each
// element is padded to 4 bytes, which glTF requires of vertex data.
function writeExtendedAccessor(json, bin, writer, index, extraSources) {
  const { accessor, elementBytes, stride, start } = accessorLayout(json, bin, index)
  const outStride = Math.ceil(elementBytes / 4) * 4
  const count = accessor.count + extraSources.length
  const bytes = new Uint8Array(count * outStride)
  const copy = (from, to) => bytes.set(bin.subarray(start + from * stride, start + from * stride + elementBytes), to * outStride)
  for (let i = 0; i < accessor.count; i++) copy(i, i)
  extraSources.forEach((source, k) => copy(source, accessor.count + k))
  const view = writer.view(bytes, { target: ARRAY_BUFFER, byteStride: outStride !== elementBytes ? outStride : undefined })
  const definition = { bufferView: view, componentType: accessor.componentType, count, type: accessor.type }
  if (accessor.normalized) definition.normalized = true
  if (accessor.name) definition.name = accessor.name
  // The duplicates are copies of existing elements, so the bounds do not move.
  if (accessor.min) definition.min = accessor.min.slice()
  if (accessor.max) definition.max = accessor.max.slice()
  return putAccessor(json, index, definition)
}

function writeIndexAccessor(json, writer, index, indices, vertexCount) {
  // 65535 is the primitive-restart value for 16-bit indices, so it cannot be used.
  const wide = vertexCount > 65535
  const array = wide ? indices : Uint16Array.from(indices)
  const view = writer.view(new Uint8Array(array.buffer, array.byteOffset, array.byteLength), { target: ELEMENT_ARRAY_BUFFER })
  return putAccessor(json, index, {
    bufferView: view,
    componentType: wide ? UNSIGNED_INT : UNSIGNED_SHORT,
    count: indices.length,
    type: 'SCALAR',
  })
}

// Extensions whose references into the binary are all known to compactBinary:
// they either point at nothing binary, or only through images/accessors. Any
// other extension might hold a bufferView index under a key of its own, so a
// file using one keeps its dead bytes rather than risk renumbering under it.
const COMPACT_SAFE_EXTENSION = name => name.startsWith('KHR_materials_') || [
  'KHR_texture_transform', 'KHR_mesh_quantization', 'KHR_lights_punctual',
  'KHR_texture_basisu', 'EXT_texture_webp', 'EXT_texture_avif',
  'EXT_mesh_gpu_instancing', 'KHR_animation_pointer', 'KHR_xmp_json_ld',
].includes(name)

// Drop the bufferViews no accessor or image uses any more (the old data of
// accessors rewritten in place) and close up the binary. Without this a split
// leaves the whole pre-split vertex data in the file, doubling a small mesh.
function compactBinary(json, binary) {
  if (!(json.extensionsUsed || []).every(COMPACT_SAFE_EXTENSION)) return binary
  const views = json.bufferViews || []
  const live = new Uint8Array(views.length)
  const mark = index => { if (Number.isInteger(index) && index < views.length) live[index] = 1 }
  for (const accessor of json.accessors || []) {
    mark(accessor.bufferView)
    mark(accessor.sparse?.indices?.bufferView)
    mark(accessor.sparse?.values?.bufferView)
  }
  for (const image of json.images || []) mark(image.bufferView)
  if (live.every(Boolean)) return binary

  const remap = new Int32Array(views.length).fill(-1)
  const kept = []
  const parts = []
  let length = 0
  views.forEach((view, index) => {
    if (!live[index]) return
    remap[index] = kept.length
    if ((view.buffer ?? 0) === 0) {
      const pad = (4 - (length % 4)) % 4
      if (pad) {
        parts.push(new Uint8Array(pad))
        length += pad
      }
      const offset = view.byteOffset || 0
      parts.push(binary.subarray(offset, offset + view.byteLength))
      view.byteOffset = length
      length += view.byteLength
    }
    kept.push(view)
  })
  json.bufferViews = kept
  const renumber = holder => {
    if (holder && holder.bufferView !== undefined) holder.bufferView = remap[holder.bufferView]
  }
  for (const accessor of json.accessors || []) {
    renumber(accessor)
    renumber(accessor.sparse?.indices)
    renumber(accessor.sparse?.values)
  }
  for (const image of json.images || []) renumber(image)

  const out = new Uint8Array(Math.ceil(length / 4) * 4)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

// Add MikkTSpace tangents to every normal-mapped primitive that lacks them.
// Synchronous, given a loaded generator (loadTangentGenerator).
//
// Returns { buffer, primitives, splitVertices, skipped }: `buffer` is a new
// Uint8Array when anything changed and the input bytes (as a Uint8Array view)
// otherwise; `primitives` counts the primitives that gained TANGENT;
// `splitVertices` the vertices duplicated where a vertex's corners disagreed;
// `skipped` the reason for each normal-mapped primitive left alone.
export function addTangentsToGlbWith(generator, data) {
  const input = toBytes(data)
  const result = { buffer: input, primitives: 0, splitVertices: 0, skipped: [] }
  if (!generator) return result
  const { json, bin } = parseGlbBytes(input)
  if (!json.materials?.some(material => material?.normalTexture)) return result
  if (!bin || json.buffers?.[0]?.uri !== undefined) {
    result.skipped.push('geometry is not in the GLB')
    return result
  }

  let writer = null
  for (const mesh of json.meshes || []) {
    for (const primitive of mesh.primitives || []) {
      const reason = unsuitable(json, primitive)
      if (reason) {
        if (reason !== 'no normal map' && reason !== 'has tangents') result.skipped.push(reason)
        continue
      }
      const corners = cornerTangents(generator, json, bin, primitive)
      if (!corners) {
        result.skipped.push('unreadable vertex data')
        continue
      }
      const assigned = assignTangents(corners)

      if (assigned.extraSources.length) {
        // Every attribute and morph target has to grow by the same vertices, or
        // the primitive's accessors would disagree on its vertex count. Checked
        // up front: one that cannot be copied (sparse, say) leaves the primitive
        // exactly as it was.
        const sources = [primitive.attributes, ...(primitive.targets || [])]
        if (!sources.every(set => Object.values(set).every(index => accessorLayout(json, bin, index)))) {
          result.skipped.push('unreadable vertex data')
          continue
        }
        writer = writer || createWriter(json, bin)
        const grow = set => Object.fromEntries(Object.entries(set).map(([name, index]) =>
          [name, writeExtendedAccessor(json, bin, writer, index, assigned.extraSources)]))
        primitive.attributes = grow(primitive.attributes)
        if (primitive.targets) primitive.targets = primitive.targets.map(grow)
        primitive.indices = writeIndexAccessor(json, writer, primitive.indices, assigned.indices,
          corners.vertexCount + assigned.extraSources.length)
        result.splitVertices += assigned.extraSources.length
      }
      writer = writer || createWriter(json, bin)
      primitive.attributes.TANGENT = writeTangentAccessor(json, writer, assigned.tangents)
      result.primitives += 1
    }
  }

  if (!result.primitives) return result
  const binary = result.splitVertices ? compactBinary(json, writer.finish()) : writer.finish()
  json.buffers = json.buffers?.length ? json.buffers : [{}]
  json.buffers[0].byteLength = binary.byteLength
  result.buffer = serializeGlbBytes(json, binary)
  return result
}

// addTangentsToGlbWith with the generator loaded on demand. Never throws: a
// file that cannot take tangents is returned as it came, since without them it
// is still a valid glTF that viewers render with their own frame.
export async function addTangentsToGlb(data) {
  try {
    return addTangentsToGlbWith(await loadTangentGenerator(), data)
  } catch (error) {
    console.warn('Could not add tangents to the GLB; writing it without them.', error)
    return { buffer: toBytes(data), primitives: 0, splitVertices: 0, skipped: [String(error?.message || error)] }
  }
}
