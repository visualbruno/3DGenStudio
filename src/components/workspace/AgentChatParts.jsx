// The pieces of an AI-agent conversation shared by the Workspace's "Animate
// with AI" and "Model with AI" panels (state: hooks/useAgentChat.js).
import { useState } from 'react'
import { BILLING_LABEL } from '../../utils/workspaceAnimate'
import { formatUsage } from '../../hooks/useAgentChat'

const EFFORT_LABELS = {
  none: 'Off (no thinking)',
  minimal: 'Minimal',
  low: 'Low (fastest)',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max (slowest)'
}
const OTHER = '__other__'

/**
 * The model and effort pickers for the chosen provider. "Default" = what
 * Settings (or the provider itself) uses; "Other..." takes any model name.
 */
function AgentModelFields({ chat }) {
  const { models, modelsError, model, setModel, effort, setEffort, efforts, running, provider } = chat
  const [typing, setTyping] = useState(false)
  // Typing a name is per provider: switching provider closes the box
  // (render-time adjustment).
  const [typingFor, setTypingFor] = useState(provider)
  if (typingFor !== provider) {
    setTypingFor(provider)
    setTyping(false)
  }
  if (!models && !modelsError) return null
  const list = models?.models || []
  const listed = list.some(m => m.id === model)
  const labelOf = id => list.find(m => m.id === id)?.label || id
  const showInput = typing || (model && !listed)
  const defaultModel = models?.defaultModel ? ` (${labelOf(models.defaultModel)})` : ''
  const defaultEffort = models?.defaultEffort ? ` (${EFFORT_LABELS[models.defaultEffort] || models.defaultEffort})` : ''
  return (
    <>
      <div className="workspace-agent-models">
        <label className="workspace-field workspace-agent-models__model">
          <span className="workspace-field__label">Model</span>
          <select
            className="workspace-input"
            value={showInput ? OTHER : model}
            disabled={running}
            onChange={(event) => {
              const value = event.target.value
              if (value === OTHER) { setTyping(true); return }
              setTyping(false)
              setModel(value)
            }}
          >
            <option value="">Default{defaultModel}</option>
            {list.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
            {models?.custom !== false && <option value={OTHER}>Other…</option>}
          </select>
        </label>
        {efforts.length > 0 && (
          <label className="workspace-field workspace-agent-models__effort">
            <span className="workspace-field__label">Effort</span>
            <select className="workspace-input" value={effort} disabled={running} onChange={event => setEffort(event.target.value)}>
              <option value="">Default{defaultEffort}</option>
              {efforts.map(e => <option key={e} value={e}>{EFFORT_LABELS[e] || e}</option>)}
            </select>
          </label>
        )}
      </div>
      {showInput && (
        <input
          type="text"
          className="workspace-input"
          placeholder="Model name, e.g. claude-opus-5-5"
          value={model}
          disabled={running}
          onChange={event => setModel(event.target.value.trim())}
          aria-label="Model name"
        />
      )}
      {(modelsError || models?.note) && <span className={`workspace-hint${modelsError ? ' workspace-hint--warn' : ''}`}>{modelsError || models.note}</span>}
    </>
  )
}

/** The AI picker with what each choice costs and why one is unavailable, then its model and effort. */
export function AgentProviderField({ chat, onOpenSettings }) {
  const { providers, provider, setProvider, providersError, current, running, model } = chat
  return (
    <>
      <label className="workspace-field">
        <span className="workspace-field__label">AI</span>
        <select className="workspace-input" value={provider} onChange={event => setProvider(event.target.value)} disabled={running}>
          {providers.map(p => (
            <option key={p.id} value={p.id} disabled={!p.available}>
              {p.label} · {BILLING_LABEL[p.billing]}{p.available ? '' : ' (not set up)'}
            </option>
          ))}
        </select>
      </label>
      {providersError && <span className="workspace-hint workspace-hint--error">{providersError}</span>}
      {current && !current.available && (
        <span className="workspace-hint">
          {current.detail}.{' '}
          <button type="button" className="workspace-inline-link" onClick={onOpenSettings}>Open Settings</button>
        </span>
      )}
      {current?.available && <AgentModelFields chat={chat} />}
      {current?.available && (
        <span className="workspace-hint">
          {current.billing === 'subscription'
            ? `Uses your ${current.label} login (${current.detail}) - no API key, billed to your subscription.`
            : `Uses an API key - billed per token${(model || current.model) ? ` (${model || current.model})` : ''}.`}
        </span>
      )}
    </>
  )
}

/**
 * The transcript: messages, tool steps, preview images (click to enlarge),
 * saved results. `empty` shows before the first message; `assetLabel(item)`
 * words a saved-result line.
 */
export function AgentTranscript({ chat, toolLabels, empty, assetLabel }) {
  const [lightbox, setLightbox] = useState(null)
  const { items, running, runUsage } = chat
  return (
    <div className="workspace-animate__transcript">
      {items.length === 0 && empty}
      {items.map((item, i) => {
        if (item.kind === 'user') return <div key={i} className="workspace-animate__msg workspace-animate__msg--user">{item.text}</div>
        if (item.kind === 'assistant') return <div key={i} className="workspace-animate__msg workspace-animate__msg--ai">{item.text}</div>
        if (item.kind === 'note') return <div key={i} className="workspace-animate__note">{item.text}</div>
        if (item.kind === 'error') return <div key={i} className="workspace-status workspace-status--error">{item.text}</div>
        if (item.kind === 'tool') {
          return (
            <div key={i} className={`workspace-animate__tool workspace-animate__tool--${item.status}`} title={item.name}>
              <span className="material-symbols-outlined">
                {item.status === 'running' ? 'progress_activity' : item.status === 'error' ? 'error' : 'check_circle'}
              </span>
              <span className="workspace-animate__tool-name">{toolLabels[item.name] || item.name}</span>
              {item.summary && <span className="workspace-animate__tool-summary">{item.summary}</span>}
            </div>
          )
        }
        if (item.kind === 'image') {
          if (item.expired) return <div key={i} className="workspace-animate__note">(preview from an earlier session)</div>
          const src = `data:${item.mimeType || 'image/png'};base64,${item.data}`
          return (
            <button key={i} type="button" className="workspace-animate__image" onClick={() => setLightbox(src)} title="Enlarge">
              <img src={src} alt={`${item.tool} preview`} />
            </button>
          )
        }
        if (item.kind === 'asset') {
          return (
            <div key={i} className="workspace-animate__asset">
              <span className="material-symbols-outlined">save</span>
              <span>{assetLabel(item)}</span>
            </div>
          )
        }
        return null
      })}
      {running && <div className="workspace-animate__note workspace-animate__thinking">Working…</div>}
      {!running && runUsage && <div className="workspace-animate__usage">{formatUsage(runUsage)}</div>}
      {lightbox && (
        <div className="workspace-animate__lightbox" role="dialog" onClick={() => setLightbox(null)}>
          <img src={lightbox} alt="Preview" />
        </div>
      )}
    </div>
  )
}

/** The message box with Send / Stop. `disabled` locks the box; `sendDisabled` only the Send button. */
export function AgentPrompt({ chat, message, setMessage, onSend, disabled, sendDisabled, placeholder, children }) {
  const { running, stop } = chat
  const onKeyDown = (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      onSend()
    }
  }
  return (
    <div className="workspace-prompt">
      <textarea
        className="workspace-prompt__text workspace-animate__input"
        value={message}
        onChange={event => setMessage(event.target.value)}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        disabled={disabled}
        rows={3}
      />
      <div className="workspace-prompt__bar">
        {children}
        <span className="workspace-prompt__count">{running ? '' : 'Enter to send'}</span>
        {running
          ? (
            <button type="button" className="workspace-run-btn workspace-animate__send" onClick={stop}>
              <span className="material-symbols-outlined">stop</span>
              Stop
            </button>
            )
          : (
            <button type="button" className="workspace-run-btn workspace-animate__send" onClick={() => onSend()} disabled={disabled || sendDisabled || !message.trim()}>
              <span className="material-symbols-outlined">send</span>
              Send
            </button>
            )}
      </div>
    </div>
  )
}
