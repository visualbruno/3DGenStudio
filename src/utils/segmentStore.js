// Saving a Smart Segmentation with its asset.
//
// What is saved is the WHOLE working state, not just the final labels: the
// analysis hierarchy (so the Parts slider still works after a reload), the
// level, every hand correction (brush, merges, applied splits) and the final
// per-face labels (for consumers that only want parts: Animate, Auto UV).
// It goes to the server gzipped (browser CompressionStream) as a sidecar file;
// the asset's metadata only carries a small pointer with the fingerprint.
//
// Face order is the contract, as everywhere in segmentation: every array is
// keyed by triangle i of the editable geometry. The fingerprint (face count +
// a hash of the index buffer and quantised positions) is what tells a reload
// that the mesh on screen is still that geometry -- a later edit, retopo or
// decimation changes it and the saved state is then refused, never misapplied.

import { API_BASE } from '../config'

const FORMAT = 1

function toBase64(typed) {
  const bytes = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength)
  let binary = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}

function fromBase64(text, Type) {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return new Type(bytes.buffer)
}

/** Identity of the editable geometry, as far as per-face arrays care. */
// Fingerprint of the TRIANGLES in face order: every face's corner positions,
// quantised. Splitting vertices (UV seams from Auto UV, normal splits) leaves it
// unchanged, so a segmentation still fits after a UV result is kept; anything
// that adds, removes, reorders or moves triangles changes it.
export function segmentGeometryFingerprint(geometry) {
  const position = geometry?.attributes?.position
  const index = geometry?.index
  if (!position || !index) return null
  const p = position.array
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  for (let i = 0; i < p.length; i += 3) {
    if (p[i] < minX) minX = p[i]; if (p[i] > maxX) maxX = p[i]
    if (p[i + 1] < minY) minY = p[i + 1]; if (p[i + 1] > maxY) maxY = p[i + 1]
    if (p[i + 2] < minZ) minZ = p[i + 2]; if (p[i + 2] > maxZ) maxZ = p[i + 2]
  }
  const q = (Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) || 1) * 1e-4
  let h = 0x811c9dc5
  const mix = (value) => {
    h ^= value & 0xffff
    h = Math.imul(h, 0x01000193)
    h ^= (value >>> 16) & 0xffff
    h = Math.imul(h, 0x01000193)
  }
  const idx = index.array
  for (let i = 0; i < idx.length; i += 1) {
    const v = idx[i] * 3
    mix(Math.round(p[v] / q)); mix(Math.round(p[v + 1] / q)); mix(Math.round(p[v + 2] / q))
  }
  return `t${Math.floor(idx.length / 3)}:${(h >>> 0).toString(36)}`
}

// Does a saved fingerprint fit this geometry? Accepts the current (triangle)
// fingerprint and the first format (indices + vertex count), which segmentations
// saved before the change carry.
export function segmentFingerprintFits(saved, geometry) {
  if (!saved || !geometry?.index) return false
  if (saved === segmentGeometryFingerprint(geometry)) return true
  return !saved.startsWith('t') && saved === legacySegmentGeometryFingerprint(geometry)
}

function legacySegmentGeometryFingerprint(geometry) {
  const position = geometry?.attributes?.position
  const index = geometry?.index
  if (!position || !index) return null
  const p = position.array
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  for (let i = 0; i < p.length; i += 3) {
    if (p[i] < minX) minX = p[i]; if (p[i] > maxX) maxX = p[i]
    if (p[i + 1] < minY) minY = p[i + 1]; if (p[i + 1] > maxY) maxY = p[i + 1]
    if (p[i + 2] < minZ) minZ = p[i + 2]; if (p[i + 2] > maxZ) maxZ = p[i + 2]
  }
  const q = (Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) || 1) * 1e-4
  let h = 0x811c9dc5
  const mix = (value) => {
    h ^= value & 0xffff
    h = Math.imul(h, 0x01000193)
    h ^= (value >>> 16) & 0xffff
    h = Math.imul(h, 0x01000193)
  }
  const idx = index.array
  for (let i = 0; i < idx.length; i += 1) mix(idx[i])
  for (let i = 0; i < p.length; i += 1) mix(Math.round(p[i] / q))
  return `${Math.floor(idx.length / 3)}:${position.count}:${(h >>> 0).toString(36)}`
}

async function gzip(text) {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))
  return new Response(stream).blob()
}

async function gunzip(blob) {
  const stream = blob.stream().pipeThrough(new DecompressionStream('gzip'))
  return new Response(stream).text()
}

/**
 * @param {object} state
 * @param {object} state.analysis    the segmentMesh() result (typed arrays)
 * @param {object} state.options     the analysis options it was run with
 * @param {number} state.parts       Parts slider level
 * @param {object} state.overrides   createSegmentOverrides() record
 * @param {boolean} state.refine     "Refine boundaries"
 * @param {Int32Array} state.labels  final per-face labels (as on screen)
 * @param {number} state.count       label slot count
 * @param {string} state.fingerprint segmentGeometryFingerprint(geometry)
 */
export async function packSegmentation({ analysis, options, parts, overrides, refine, labels, count, fingerprint }) {
  const painted = overrides?.paintRef && overrides.paintRef.some(v => v >= 0)
  const doc = {
    format: FORMAT,
    fingerprint,
    faceCount: analysis.faceCount,
    savedAt: new Date().toISOString(),
    options,
    parts,
    refine: refine !== false,
    analysis: {
      faceCount: analysis.faceCount,
      proxyFaceCount: analysis.proxyFaceCount,
      shells: analysis.shells,
      minParts: analysis.minParts,
      escapeRatio: analysis.escapeRatio,
      suggestedParts: analysis.suggestedParts,
      rayTarget: analysis.rayTarget,
      note: analysis.note,
      history_b64: toBase64(analysis.history),
      costs_b64: toBase64(analysis.costs),
      mapping_b64: toBase64(analysis.mapping),
    },
    overrides: {
      paintRef_b64: painted ? toBase64(overrides.paintRef) : null,
      mergePairs: overrides?.mergePairs || [],
      skipMerges: overrides?.skipMerges ? [...overrides.skipMerges] : [],
      anchorK: overrides?.anchorK ?? null,
    },
    // The parts as they are on screen, for readers that do not replay.
    labels: {
      count,
      // Uint16 is plenty (the slider stops far below 65k parts) and halves the
      // payload; it is converted back to Int32 on read.
      data_b64: toBase64(Uint16Array.from(labels)),
    },
  }
  const blob = await gzip(JSON.stringify(doc))
  const used = new Set(labels)
  return { blob, partCount: used.size }
}

/** Inverse of packSegmentation; overrides come back ready for the editor. */
export async function unpackSegmentation(blob) {
  const doc = JSON.parse(await gunzip(blob))
  if (doc?.format !== FORMAT) throw new Error(`Unknown saved segmentation format (${doc?.format}).`)
  const a = doc.analysis
  const analysis = {
    faceCount: a.faceCount,
    proxyFaceCount: a.proxyFaceCount,
    shells: a.shells,
    minParts: a.minParts,
    escapeRatio: a.escapeRatio,
    suggestedParts: a.suggestedParts,
    rayTarget: a.rayTarget,
    note: a.note,
    history: fromBase64(a.history_b64, Int32Array),
    costs: fromBase64(a.costs_b64, Float32Array),
    mapping: fromBase64(a.mapping_b64, Int32Array),
  }
  const o = doc.overrides || {}
  const overrides = {
    paintRef: o.paintRef_b64 ? fromBase64(o.paintRef_b64, Int32Array) : new Int32Array(a.faceCount).fill(-1),
    mergePairs: Array.isArray(o.mergePairs) ? o.mergePairs : [],
    skipMerges: new Set(Array.isArray(o.skipMerges) ? o.skipMerges : []),
    anchorK: o.anchorK ?? null,
    focusMask: null,
    focusTotal: 0,
    revision: 1,
  }
  return {
    fingerprint: doc.fingerprint,
    savedAt: doc.savedAt,
    // The parts as they were on screen when saved (refined, corrections applied).
    labels: doc.labels?.data_b64 ? Int32Array.from(fromBase64(doc.labels.data_b64, Uint16Array)) : null,
    partCount: doc.labels?.count ?? 0,
    options: doc.options,
    parts: doc.parts,
    refine: doc.refine !== false,
    analysis,
    overrides,
  }
}

export async function saveSegmentationToAsset(assetId, { blob, partCount, fingerprint, faceCount }) {
  const query = new URLSearchParams({ fingerprint, faceCount: String(faceCount), parts: String(partCount) })
  const res = await fetch(`${API_BASE}/assets/${encodeURIComponent(assetId)}/segmentation?${query}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: blob,
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(body.error || `Saving the segmentation failed (${res.status}).`)
  return body.segmentation
}

export async function loadSegmentationFromAsset(assetId) {
  const res = await fetch(`${API_BASE}/assets/${encodeURIComponent(assetId)}/segmentation`)
  if (res.status === 404) return null
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    throw new Error(body.error || `Loading the saved segmentation failed (${res.status}).`)
  }
  return unpackSegmentation(await res.blob())
}

export async function deleteSegmentationFromAsset(assetId) {
  const res = await fetch(`${API_BASE}/assets/${encodeURIComponent(assetId)}/segmentation`, { method: 'DELETE' })
  if (!res.ok && res.status !== 404) {
    const body = await res.json().catch(() => ({}))
    throw new Error(body.error || `Removing the saved segmentation failed (${res.status}).`)
  }
}
