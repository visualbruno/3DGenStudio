// Workspace → Model module: the model drafts of "Model with AI" (server:
// modeling/drafts.js, routes /api/meshes/modeling/drafts). A draft is the
// model the AI is building between turns - not an asset until the AI saves it.
import { API_BASE } from '../config'

const DRAFTS = `${API_BASE}/meshes/modeling/drafts`

// The sides a reference image can show, in slot order. Front is required.
export const MODEL_REFERENCE_VIEWS = [
  { view: 'front', label: 'Front', hint: 'Required: the object seen straight from the front' },
  { view: 'back', label: 'Back' },
  { view: 'left', label: 'Left', hint: "The object's own left side" },
  { view: 'right', label: 'Right', hint: "The object's own right side" }
]

async function json(res, what) {
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(body.error || `${what} (${res.status})`)
  return body
}

/** references: [{ assetId, view }] */
export async function createModelDraft({ projectId, name = 'Model', references = [] }) {
  return json(await fetch(DRAFTS, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId, name, references })
  }), 'Could not start a model')
}

/** The draft's meta + document, or null when it no longer exists. */
export async function fetchModelDraft(draftId) {
  const res = await fetch(`${DRAFTS}/${encodeURIComponent(draftId)}`)
  if (res.status === 404) return null
  return json(res, 'Could not read the model draft')
}

export async function setModelDraftReferences(draftId, references) {
  const form = new FormData()
  form.append('references', JSON.stringify(references))
  return json(await fetch(`${DRAFTS}/${encodeURIComponent(draftId)}`, { method: 'PUT', body: form }), 'Could not update the references')
}

/** The draft's current mesh; `revision` busts the viewer's cache. */
export function modelDraftUrl(draftId, revision) {
  return `${DRAFTS}/${encodeURIComponent(draftId)}/model.glb?rev=${revision}`
}

export const MODEL_SUGGESTIONS = [
  { label: 'Model it', prompt: 'Model this object from the reference images: block out the main shapes first, match the silhouettes, then add the details and colours. Save when it is done.' },
  { label: 'Block-out only', prompt: 'Make a quick block-out of this object from the references (main masses and proportions only) and save it.' },
  { label: 'Low poly', prompt: 'Model this object as a clean low-poly game asset (few segments on round parts), matching the references, and save it.' }
]
