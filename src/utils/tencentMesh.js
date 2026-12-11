// Tencent Hunyuan3D through TokenHub: the models, their option ranges and the
// legacy-value mapping, shared by the Kanban, Graph and Workspace mesh UIs.
// Mirrors the TENCENT_* rules in server.js (normalizeTencentMeshGenerationInput).

export const TENCENT_DEFAULT_MODEL = 'hy-3d-3.6'
export const TENCENT_MODEL_VERSION_OPTIONS = ['hy-3d-3.6', 'hy-3d-3.1']
export const TENCENT_GENERATION_TYPE_OPTIONS = ['Normal', 'Geometry']
export const TENCENT_TEXTURE_RESOLUTION_OPTIONS = ['2k', '4k', '8k']
// '' = no style. Text-to-3D only: the API rejects a style with an image input.
export const TENCENT_STYLE_OPTIONS = ['', 'qinghuaci', 'china_style', 'sculpture', 'cartoon', 'cyberpunk']

const TENCENT_FACE_RANGES = {
  'hy-3d-3.6': { min: 1000, max: 2000000 },
  'hy-3d-3.1': { min: 3000, max: 1500000 }
}

// Cards and graph nodes saved before the TokenHub migration hold '3.0' / '3.1'.
export function normalizeTencentModel(value) {
  const text = String(value || '').trim()
  if (TENCENT_MODEL_VERSION_OPTIONS.includes(text)) return text
  if (text === '3.1') return 'hy-3d-3.1'
  return TENCENT_DEFAULT_MODEL
}

export function normalizeTencentGenerationType(value) {
  return TENCENT_GENERATION_TYPE_OPTIONS.includes(value) ? value : 'Normal'
}

export function getTencentFaceRange(model) {
  return TENCENT_FACE_RANGES[normalizeTencentModel(model)]
}

// hy-3d-3.6 adds texture resolution, seamless textures, baked lighting, strict
// face count and text-to-3D styles.
export function hasTencentExtendedOptions(model) {
  return normalizeTencentModel(model) === 'hy-3d-3.6'
}

// Draft fields of a Tencent mesh generation (Kanban card / graph node).
// `modelVersion` is shared with Tripo; the page swaps it on a provider change.
export function getTencentDraftDefaults() {
  return {
    modelVersion: TENCENT_DEFAULT_MODEL,
    generationType: 'Normal',
    faceCount: 500000,
    enablePBR: false,
    faceStrict: false,
    textureResolution: '4k',
    seamless: false,
    bakeLighting: false,
    style: ''
  }
}

// The Tencent fields of a /api/meshes/generate body, from a draft.
export function buildTencentMeshRequestFields(draft = {}) {
  return {
    modelVersion: normalizeTencentModel(draft.modelVersion),
    generationType: normalizeTencentGenerationType(draft.generationType),
    faceCount: Number(draft.faceCount) || 500000,
    enablePBR: Boolean(draft.enablePBR),
    faceStrict: Boolean(draft.faceStrict),
    textureResolution: draft.textureResolution || '4k',
    seamless: Boolean(draft.seamless),
    bakeLighting: Boolean(draft.bakeLighting),
    style: draft.style || ''
  }
}

export function formatTencentStyle(value) {
  return value ? value.replace(/_/g, ' ') : 'None'
}
