// Workspace → Animate module: "Animate with AI". The user describes a motion;
// an AI agent (Claude Code / Codex on the user's subscription, or the Claude /
// OpenAI APIs / a local OpenAI-compatible model with a key) reads the rig,
// previews, fixes and saves the clip with the animation tools. Every save is a
// new VERSION of the mesh: it is logged to the history, becomes the panel's
// mesh, and plays in the viewer. The conversation itself: hooks/useAgentChat.
import { useEffect, useRef, useState } from 'react'
import AssetSelectorModal from '../AssetSelectorModal'
import WorkspaceMeshSlot from './WorkspaceMeshSlot'
import { AgentPrompt, AgentProviderField, AgentTranscript } from './AgentChatParts'
import useAgentChat from '../../hooks/useAgentChat'
import { ANIMATE_SUGGESTIONS } from '../../utils/workspaceAnimate'

const STORAGE_PREFIX = 'workspace.animate.v1.'
const TOOL_LABELS = {
  describe_rig: 'Reading the rig',
  inspect_rig: 'Checking the rig',
  annotate_rig: 'Correcting the rig labels',
  preview_animation: 'Previewing',
  save_animation: 'Saving the clip',
  list_animations: 'Listing clips',
  delete_animation: 'Removing a clip',
  list_motion_library: 'Browsing the motion library',
  publish_animation: 'Saving to the animation library',
  rebind_weights: 'Fixing skin weights',
  rename_bones: 'Renaming bones',
  add_bone: 'Adding a bone',
  split_bone: 'Splitting a bone',
  rig_rigid_parts: 'Rigging the parts'
}

export default function WorkspaceAnimatePanel({
  projectId,
  target,
  targetBusy,
  importers,
  onTargetChange,
  selectedMeshEntry,
  onResult,
  onOpenInEditor,
  onOpenSettings,
  settingsVersion = 0
}) {
  const chat = useAgentChat({ storageKey: STORAGE_PREFIX + projectId, settingsVersion })
  const { items, running, current, push } = chat
  const [message, setMessage] = useState('')
  const [assetPicker, setAssetPicker] = useState(false)
  const [slotBusy, setSlotBusy] = useState(false)
  const scrollRef = useRef(null)

  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [items])

  const busy = running || targetBusy || slotBusy

  const fillTarget = async (load) => {
    setSlotBusy(true)
    try {
      onTargetChange(await load())
    } catch (err) {
      push({ kind: 'error', text: err.message || 'Could not use that mesh.' })
    } finally {
      setSlotBusy(false)
    }
  }

  const send = async (text) => {
    const prompt = String(text ?? message).trim()
    if (!prompt || !target || busy || !current?.available) return
    setMessage('')
    await chat.send(prompt, { projectId, assetId: target.assetId, assetName: target.name }, {
      onEvent: (ev) => { if (ev.type === 'asset') onResult?.(ev) }
    })
  }

  return (
    <div className="workspace-panel__inner">
      <div className="workspace-panel__title">
        <span className="material-symbols-outlined">animation</span>
        Animate with AI
        {items.length > 0 && (
          <button type="button" className="workspace-animate__new" onClick={chat.newConversation} disabled={running} title="Start a new conversation">
            <span className="material-symbols-outlined">add_comment</span>
          </button>
        )}
      </div>

      <div className="workspace-panel__scroll workspace-animate__scroll" ref={scrollRef}>
        <WorkspaceMeshSlot
          value={target}
          label="Rigged mesh"
          emptyLabel="Choose a rigged mesh"
          busy={targetBusy || slotBusy}
          onFile={(file) => fillTarget(() => importers.fromMeshFile(file))}
          onPickAsset={() => setAssetPicker(true)}
          onUseSelected={selectedMeshEntry ? () => fillTarget(() => importers.fromEntry(selectedMeshEntry)) : null}
          onDropEntry={(entry) => fillTarget(() => importers.fromEntry(entry))}
          onClear={() => onTargetChange(null)}
        />

        <AgentProviderField chat={chat} onOpenSettings={onOpenSettings} />

        <AgentTranscript
          chat={chat}
          toolLabels={TOOL_LABELS}
          assetLabel={item => `${item.clip ? `Saved "${item.clip}"` : `${TOOL_LABELS[item.tool] || item.tool}: saved`} - version ${item.assetId}`}
          empty={(
            <div className="workspace-animate__empty">
              <span className="workspace-hint">
                Describe a motion. The AI reads the rig, previews, fixes what the checks report, and saves the clip as a new version. Works on any rigged creature - and on unrigged robots made of parts.
              </span>
              <div className="workspace-animate__chips">
                {ANIMATE_SUGGESTIONS.map(s => (
                  <button key={s.label} type="button" className="workspace-chip" disabled={!target || busy || !current?.available} onClick={() => send(s.prompt)}>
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
          disabled={!target || !current?.available}
          sendDisabled={busy}
          placeholder={target ? 'Describe the motion… e.g. "a heavy, stomping walk" or "make it hop twice, then roar"' : 'Choose a rigged mesh first'}
        >
          {target && (
            <button type="button" className="workspace-action-btn" onClick={() => onOpenInEditor?.({ id: target.assetId, name: target.name, filename: target.filename, filePath: target.filePath, type: 'mesh' })} title="Hand-edit the clips in the Mesh Editor dopesheet">
              <span className="material-symbols-outlined">open_in_new</span>
            </button>
          )}
        </AgentPrompt>
      </div>

      {assetPicker && (
        <AssetSelectorModal
          assetType="mesh"
          showEdits
          onSelect={(asset) => {
            setAssetPicker(false)
            if (asset) fillTarget(() => importers.fromMeshAsset(asset))
          }}
          onClose={() => setAssetPicker(false)}
        />
      )}
    </div>
  )
}
