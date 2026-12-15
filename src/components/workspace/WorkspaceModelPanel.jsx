// Workspace → Model module: "Model with AI". The user gives reference images
// of an object - each in the slot for the side it shows, so the camera is
// known - and describes what they want; an AI agent builds the mesh with the
// modeling tools (mcp/tools/modeling.js), looking at its renders and comparing
// them with the references after every change.
//
// The model is a DRAFT on the backend while the AI works: the viewer follows
// every revision live, but the history only gets what the AI chose to save
// (the first save is a new asset, later saves are versions of it).
import { useEffect, useRef, useState } from 'react'
import AssetSelectorModal from '../AssetSelectorModal'
import WorkspaceImageSlot from './WorkspaceImageSlot'
import { AgentPrompt, AgentProviderField, AgentTranscript } from './AgentChatParts'
import useAgentChat from '../../hooks/useAgentChat'
import {
  MODEL_REFERENCE_VIEWS,
  MODEL_SUGGESTIONS,
  createModelDraft,
  fetchModelDraft,
  setModelDraftReferences
} from '../../utils/workspaceModel'

const STORAGE_PREFIX = 'workspace.model.v1.'
const TOOL_LABELS = {
  modeling_guide: 'Reading the modeling guide',
  new_model: 'Starting a model',
  open_model: 'Opening a saved model',
  view_references: 'Looking at the references',
  model_ops: 'Modeling',
  view_model: 'Looking at the model',
  render_shot: 'Rendering a lit shot',
  compare_to_reference: 'Comparing with the references',
  inspect_model: 'Checking the model',
  save_model: 'Saving'
}

const referenceList = refs => MODEL_REFERENCE_VIEWS
  .filter(v => refs[v.view]?.assetId)
  .map(v => ({ assetId: refs[v.view].assetId, view: v.view }))

export default function WorkspaceModelPanel({
  projectId,
  importers,
  selectedImageEntry,
  selectedModel,
  onDraftChange,
  onResult,
  onOpenSettings,
  settingsVersion = 0
}) {
  const [refs, setRefs] = useState({})
  const [draftId, setDraftId] = useState(null)
  const chat = useAgentChat({ storageKey: STORAGE_PREFIX + projectId, settingsVersion, extra: { draftId, refs } })
  const { items, running, current, push, saved } = chat
  const [message, setMessage] = useState('')
  const [busyViews, setBusyViews] = useState({})
  const [assetPicker, setAssetPicker] = useState(null)
  const [loadedSaved, setLoadedSaved] = useState(null)
  const scrollRef = useRef(null)
  // The draft in use, for async callbacks and window events (state lags).
  const draftRef = useRef(null)

  // The draft and the reference images survive a reload with the conversation.
  // `saved` is what useAgentChat read for this project (a new object when the
  // project changes) - render-time adjustment.
  if (saved !== loadedSaved) {
    setLoadedSaved(saved)
    setDraftId(saved?.extra?.draftId || null)
    setRefs(saved?.extra?.refs || {})
  }
  useEffect(() => { draftRef.current = draftId }, [draftId])

  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [items])

  // Tell the page about the draft (the center view shows it live).
  const refreshDraft = async (id) => {
    if (!id) { onDraftChange?.(null); return }
    try {
      const draft = await fetchModelDraft(id)
      if (draftRef.current !== id) return
      if (!draft) {
        setDraftId(null)
        onDraftChange?.(null)
        return
      }
      onDraftChange?.(draft)
    } catch {
      // the backend is unreachable: keep what is shown
    }
  }

  // eslint-disable-next-line react-hooks/set-state-in-effect -- loads the remembered draft once it is known
  useEffect(() => { refreshDraft(draftId) }, [draftId]) // eslint-disable-line react-hooks/exhaustive-deps

  // A new revision of OUR draft, from any client (this panel's agent, or an
  // external MCP client editing the same draft).
  useEffect(() => {
    const onDraftEvent = (event) => {
      if (event.detail?.draftId && event.detail.draftId === draftRef.current) refreshDraft(event.detail.draftId)
    }
    window.addEventListener('genstudio:model-draft', onDraftEvent)
    return () => window.removeEventListener('genstudio:model-draft', onDraftEvent)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const fillView = async (view, load) => {
    setBusyViews(prev => ({ ...prev, [view]: true }))
    try {
      const loaded = await load()
      setRefs(prev => ({ ...prev, [view]: loaded }))
    } catch (err) {
      push({ kind: 'error', text: err.message || 'Could not use that image.' })
    } finally {
      setBusyViews(prev => ({ ...prev, [view]: false }))
    }
  }

  const useSelected = selectedImageEntry ? () => importers.fromEntry(selectedImageEntry) : null
  const references = referenceList(refs)
  const hasFront = Boolean(refs.front?.assetId)
  const slotsBusy = Object.values(busyViews).some(Boolean)
  const busy = running || slotsBusy

  // The first message starts a draft; later ones keep working on it (with the
  // references brought up to date if the user changed a slot).
  const ensureDraft = async () => {
    if (draftId) {
      const draft = await fetchModelDraft(draftId)
      if (draft) {
        const same = JSON.stringify(draft.references) === JSON.stringify(references)
        if (!same) await setModelDraftReferences(draftId, references)
        return draftId
      }
    }
    const created = await createModelDraft({ projectId, name: 'Model', references })
    setDraftId(created.id)
    draftRef.current = created.id
    return created.id
  }

  const send = async (text) => {
    const prompt = String(text ?? message).trim()
    if (!prompt || busy || !current?.available) return
    if (!hasFront && !selectedModel) {
      push({ kind: 'error', text: 'Add a Front reference image first (or select a model saved earlier to change it).' })
      return
    }
    setMessage('')
    let id
    try {
      id = await ensureDraft()
    } catch (err) {
      push({ kind: 'error', text: err.message || 'Could not start the model.' })
      return
    }
    await chat.send(prompt, {
      projectId,
      mode: 'model',
      draftId: id,
      references,
      assetId: selectedModel?.assetId ?? null,
      assetName: selectedModel?.name || ''
    }, {
      onEvent: (ev) => {
        if (ev.type === 'draft') {
          if (ev.draftId !== draftRef.current) {
            draftRef.current = ev.draftId
            setDraftId(ev.draftId)
          } else {
            refreshDraft(ev.draftId)
          }
        } else if (ev.type === 'asset') {
          onResult?.(ev)
        }
      },
      assetItem: ev => ({ kind: 'asset', assetId: ev.assetId, created: Boolean(ev.created), tool: ev.tool })
    })
  }

  const newModel = () => {
    if (running) return
    chat.newConversation()
    setDraftId(null)
    draftRef.current = null
    onDraftChange?.(null)
  }

  const handleAssetPicked = (asset) => {
    const view = assetPicker
    setAssetPicker(null)
    if (asset && view) fillView(view, () => importers.fromAsset(asset))
  }

  const renderSlot = (v, variant) => (
    <WorkspaceImageSlot
      key={v.view}
      variant={variant}
      label={v.label}
      hint={v.hint}
      value={refs[v.view] || null}
      busy={Boolean(busyViews[v.view])}
      disabled={running}
      onFile={file => fillView(v.view, () => importers.fromFile(file))}
      onDropEntry={entry => fillView(v.view, () => importers.fromEntry(entry))}
      onPickAsset={() => setAssetPicker(v.view)}
      onUseSelected={useSelected ? () => fillView(v.view, useSelected) : null}
      onClear={() => setRefs(prev => ({ ...prev, [v.view]: null }))}
    />
  )
  const [front, ...others] = MODEL_REFERENCE_VIEWS

  return (
    <div className="workspace-panel__inner">
      <div className="workspace-panel__title">
        <span className="material-symbols-outlined">shapes</span>
        Model with AI
        {(items.length > 0 || draftId) && (
          <button type="button" className="workspace-animate__new" onClick={newModel} disabled={running} title="Start a new model (the current draft is left as it is)">
            <span className="material-symbols-outlined">add_comment</span>
          </button>
        )}
      </div>

      <div className="workspace-panel__scroll workspace-animate__scroll" ref={scrollRef}>
        <div className="workspace-views">
          {renderSlot(front, 'large')}
          <div className="workspace-views__row" style={{ gridTemplateColumns: `repeat(${others.length}, minmax(0, 1fr))` }}>
            {others.map(v => renderSlot(v, 'small'))}
          </div>
        </div>
        <span className="workspace-hint">
          One object per image, seen straight from that side. A plain or transparent background works best. Left and Right are the object&apos;s own sides.
        </span>
        {hasFront && !refs.left?.assetId && !refs.right?.assetId && (
          <span className="workspace-hint workspace-hint--warn">
            No Left or Right view: the AI will guess how deep the object is. Add a side view for a better match.
          </span>
        )}

        <AgentProviderField chat={chat} onOpenSettings={onOpenSettings} />

        <AgentTranscript
          chat={chat}
          toolLabels={TOOL_LABELS}
          assetLabel={item => (item.created ? `Saved as a new model (asset ${item.assetId})` : `Saved as version ${item.assetId}`)}
          empty={(
            <div className="workspace-animate__empty">
              <span className="workspace-hint">
                Add the reference images, then say what to build. The AI models the object from simple shapes, compares it with your images and refines it - you watch the draft in the viewer. It saves to the history when the model is worth keeping.
              </span>
              <div className="workspace-animate__chips">
                {MODEL_SUGGESTIONS.map(s => (
                  <button key={s.label} type="button" className="workspace-chip" disabled={!hasFront || busy || !current?.available} onClick={() => send(s.prompt)}>
                    {s.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        />
      </div>

      <div className="workspace-panel__footer">
        <AgentPrompt
          chat={chat}
          message={message}
          setMessage={setMessage}
          onSend={send}
          disabled={!current?.available}
          sendDisabled={busy || (!hasFront && !selectedModel)}
          placeholder={hasFront || selectedModel
            ? 'Describe it… e.g. "a wooden office chair, 4 legs" or "make the backrest taller"'
            : 'Add a Front reference image first'}
        />
      </div>

      {assetPicker && (
        <AssetSelectorModal
          assetType="image"
          showEdits
          onSelect={handleAssetPicked}
          onClose={() => setAssetPicker(null)}
        />
      )}
    </div>
  )
}
