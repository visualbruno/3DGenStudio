// One conversation with the in-app AI agent (agent/, /api/agent/*), shared by
// the Workspace's "Animate with AI" and "Model with AI" panels: the provider
// list, the model and effort picked for each provider, the transcript, the run
// in flight, its token usage, and persistence across reloads (per viewer, per
// project, without the preview images).
import { useEffect, useRef, useState } from 'react'
import { cancelAgentRun, fetchAgentModels, fetchAgentProviders, runAgentMessage } from '../utils/workspaceAnimate'

function readSaved(key) {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(key) || 'null')
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function writeSaved(key, value) {
  try {
    const items = value.items.slice(-200).map(item => (item.kind === 'image' ? { kind: 'image', expired: true, tool: item.tool } : item))
    window.localStorage.setItem(key, JSON.stringify({ ...value, items }))
  } catch {
    // storage unavailable or full - the conversation just won't survive a reload
  }
}

export function formatUsage(u) {
  if (!u) return ''
  const parts = []
  if (u.model) parts.push(u.model)
  const input = (u.inputTokens || 0) + (u.cacheReadTokens || 0) + (u.cacheWriteTokens || 0)
  if (input) parts.push(`${input.toLocaleString()} in`)
  if (u.outputTokens) parts.push(`${u.outputTokens.toLocaleString()} out`)
  if (u.subscription) parts.push('subscription')
  else if (u.costUsd) parts.push(`$${u.costUsd.toFixed(3)}`)
  return parts.join(' · ')
}

/**
 * storageKey: where the conversation is kept (one per panel and project).
 * extra: more state to persist with it (e.g. the model draft id); read it back
 * from `saved`.
 */
export default function useAgentChat({ storageKey, settingsVersion = 0, extra = null }) {
  const [saved, setSaved] = useState(() => readSaved(storageKey))
  const [loadedKey, setLoadedKey] = useState(storageKey)
  const [providers, setProviders] = useState([])
  const [provider, setProvider] = useState(saved?.provider || '')
  const [providersError, setProvidersError] = useState('')
  // { [provider]: { model, effort } } - '' = the Settings / provider default.
  const [choices, setChoices] = useState(() => (saved?.choices && typeof saved.choices === 'object' ? saved.choices : {}))
  const [catalog, setCatalog] = useState({ provider: '', data: null, error: '' })
  const [items, setItems] = useState(saved?.items || [])
  const [conversationId, setConversationId] = useState(saved?.conversationId || null)
  const [running, setRunning] = useState(false)
  const [runUsage, setRunUsage] = useState(null)
  const runRef = useRef({ runId: null, controller: null })

  // Another project: its own conversation (render-time adjustment).
  if (loadedKey !== storageKey) {
    const next = readSaved(storageKey)
    setLoadedKey(storageKey)
    setSaved(next)
    setItems(next?.items || [])
    setConversationId(next?.conversationId || null)
    // The model picks follow the viewer unless that project kept its own.
    if (next?.choices && typeof next.choices === 'object') setChoices(next.choices)
    setRunUsage(null)
  }

  useEffect(() => {
    let cancelled = false
    fetchAgentProviders()
      .then((data) => {
        if (cancelled) return
        setProviders(data.providers || [])
        setProvider(prev => prev || data.selected || 'claude_code')
      })
      .catch(err => { if (!cancelled) setProvidersError(err.message) })
    return () => { cancelled = true }
  }, [settingsVersion])

  // The chosen provider's models (again after a Settings change: a new key or
  // server lists other models).
  useEffect(() => {
    if (!provider) return undefined
    let cancelled = false
    fetchAgentModels(provider)
      .then((data) => { if (!cancelled) setCatalog({ provider, data, error: '' }) })
      .catch((err) => { if (!cancelled) setCatalog({ provider, data: null, error: err.message }) })
    return () => { cancelled = true }
  }, [provider, settingsVersion])

  const extraJson = JSON.stringify(extra ?? null)
  useEffect(() => {
    if (loadedKey !== storageKey) return
    writeSaved(storageKey, { provider, choices, conversationId, items, extra: JSON.parse(extraJson) })
  }, [storageKey, loadedKey, provider, choices, conversationId, items, extraJson])
  // Leaving the Workspace stops a run in flight.
  useEffect(() => () => runRef.current.controller?.abort(), [])

  const current = providers.find(p => p.id === provider) || null
  const models = catalog.provider === provider ? catalog.data : null
  const modelsError = catalog.provider === provider ? (catalog.error || models?.error || '') : ''
  const choice = choices[provider] || {}
  const model = choice.model || ''
  // An effort the chosen model does not take falls back to the default.
  const listed = models?.models?.find(m => m.id === model)
  const efforts = listed ? listed.efforts : (models?.efforts || [])
  const effort = efforts.includes(choice.effort) ? choice.effort : ''
  const choose = patch => setChoices(prev => ({ ...prev, [provider]: { ...prev[provider], ...patch } }))
  const setModel = value => choose({ model: value })
  const setEffort = value => choose({ effort: value })

  const push = item => setItems(prev => [...prev, item])
  const patchLast = (kind, fn) => setItems((prev) => {
    for (let i = prev.length - 1; i >= 0; i -= 1) {
      if (prev[i].kind === kind) {
        const next = prev.slice()
        next[i] = fn(prev[i])
        return next
      }
      if (prev[i].kind === 'user') break
    }
    return prev
  })

  /**
   * Send one message. `request` is the run's body beyond the message, the
   * conversation and the provider ({ projectId, assetId, mode, draftId... }).
   * `onEvent` also sees every event (asset, draft, done...) for the panel's
   * own reactions; `assetItem(ev)` turns an asset event into a transcript item
   * (return null to show none).
   */
  const send = async (prompt, request, { onEvent, assetItem } = {}) => {
    push({ kind: 'user', text: prompt })
    setRunning(true)
    setRunUsage(null)
    const controller = new AbortController()
    runRef.current = { runId: null, controller }
    let streaming = false
    try {
      await runAgentMessage({ ...request, message: prompt, conversationId, provider, model, effort }, (ev) => {
        if (ev.type === 'start') {
          runRef.current.runId = ev.runId
          setConversationId(ev.conversationId)
        } else if (ev.type === 'text') {
          if (!streaming) { push({ kind: 'assistant', text: ev.delta }); streaming = true } else patchLast('assistant', item => ({ ...item, text: item.text + ev.delta }))
        } else if (ev.type === 'turn_end') {
          streaming = false
        } else if (ev.type === 'note') {
          streaming = false
          push({ kind: 'note', text: ev.text })
        } else if (ev.type === 'tool') {
          streaming = false
          push({ kind: 'tool', id: ev.id, name: ev.name, status: 'running' })
        } else if (ev.type === 'tool_result') {
          setItems(prev => prev.map(item => (item.kind === 'tool' && item.id === ev.id
            ? { ...item, status: ev.isError ? 'error' : 'done', summary: ev.summary }
            : item)))
        } else if (ev.type === 'image') {
          push({ kind: 'image', data: ev.data, mimeType: ev.mimeType, tool: ev.tool })
        } else if (ev.type === 'asset') {
          const item = assetItem ? assetItem(ev) : { kind: 'asset', assetId: ev.assetId, clip: ev.clip, tool: ev.tool }
          if (item) push(item)
        } else if (ev.type === 'usage') {
          setRunUsage(prev => ({
            inputTokens: (prev?.inputTokens || 0) + (ev.inputTokens || 0),
            cacheReadTokens: (prev?.cacheReadTokens || 0) + (ev.cacheReadTokens || 0),
            cacheWriteTokens: (prev?.cacheWriteTokens || 0) + (ev.cacheWriteTokens || 0),
            outputTokens: (prev?.outputTokens || 0) + (ev.outputTokens || 0),
            costUsd: ev.costUsd ?? prev?.costUsd,
            subscription: Boolean(ev.subscription),
            model: ev.model || prev?.model || ''
          }))
        } else if (ev.type === 'error') {
          push({ kind: 'error', text: ev.message })
        } else if (ev.type === 'done') {
          setConversationId(ev.conversationId)
        }
        onEvent?.(ev)
      }, controller.signal)
    } catch (err) {
      if (!controller.signal.aborted) push({ kind: 'error', text: err.message || 'The AI run failed.' })
    } finally {
      setRunning(false)
      runRef.current = { runId: null, controller: null }
    }
  }

  const stop = () => {
    cancelAgentRun(runRef.current.runId)
    runRef.current.controller?.abort()
    push({ kind: 'note', text: 'Stopped.' })
  }

  const newConversation = () => {
    if (running) return
    setItems([])
    setConversationId(null)
    setRunUsage(null)
  }

  return {
    saved,
    providers,
    provider,
    setProvider,
    providersError,
    current,
    models,
    modelsError,
    model,
    setModel,
    effort,
    setEffort,
    efforts,
    items,
    push,
    running,
    runUsage,
    send,
    stop,
    newConversation
  }
}
