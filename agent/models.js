// The models (and effort levels) each agent provider offers, for the model
// pickers in the Workspace's "Animate with AI" / "Model with AI" panels.
//
//   anthropic    the Models API, filtered to models that take adaptive thinking
//                (the provider always sends it); effort levels from each
//                model's capabilities
//   claude_code  Claude Code's aliases first (`opus`, `sonnet`... always the
//                newest of each line, so a new release needs no code change),
//                then the current models by full name (`--model`), effort
//                low..max (`--effort`, checked against `claude --help` 2.1.x)
//   openai       GET /v1/models, chat models only; reasoning effort is offered
//                but a model may refuse it (the provider then retries without)
//   compatible   GET <server>/models (LM Studio, Ollama...), no effort
//   codex        free text only (no Codex install to list from), effort sent as
//                model_reasoning_effort
// Lists are cached for 10 minutes per provider and key, and a failed lookup
// falls back to the built-in list (or to free text) with the reason.
import Anthropic from '@anthropic-ai/sdk';

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const OPENAI_EFFORTS = ['minimal', 'low', 'medium', 'high'];

// Current Claude models (newest first). Every one takes adaptive thinking and
// effort low..max. Update this list when Anthropic releases a model (the
// Claude API provider lists them itself; Claude Code also has the aliases).
const CLAUDE_MODELS = [
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
  { id: 'claude-opus-5-6', label: 'Claude Opus 5.6' },
  { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' }
].map(m => ({ ...m, efforts: EFFORTS }));

// Claude Code resolves these to the newest model of each line itself.
const CLAUDE_CODE_ALIASES = [
  { id: 'fable', label: 'Latest Fable' },
  { id: 'opus', label: 'Latest Opus' },
  { id: 'sonnet', label: 'Latest Sonnet' },
  { id: 'haiku', label: 'Latest Haiku' }
].map(m => ({ ...m, efforts: EFFORTS }));

const TTL = 10 * 60 * 1000;
const cache = new Map(); // key -> { at, value }

async function cached(key, load) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.value;
  const value = await load();
  if (!value.error) cache.set(key, { at: Date.now(), value });
  return value;
}

// A short, non-secret tag for a key, so a new key lists again.
const keyTag = key => (key ? `${key.length}:${key.slice(-6)}` : 'none');

async function anthropicModels(apiKey) {
  if (!apiKey) return { models: CLAUDE_MODELS, note: 'No API key yet: showing the current models.' };
  try {
    const client = new Anthropic({ apiKey, timeout: 15000, maxRetries: 1 });
    const models = [];
    for await (const m of client.models.list({ limit: 100 })) {
      const caps = m.capabilities;
      // Unknown capabilities: keep it, with the full ladder.
      if (caps && caps.thinking?.types?.adaptive?.supported === false) continue;
      const efforts = !caps ? EFFORTS : (caps.effort?.supported ? EFFORTS.filter(e => caps.effort?.[e]?.supported) : []);
      models.push({ id: m.id, label: m.display_name || m.id, efforts });
    }
    return { models: models.length ? models : CLAUDE_MODELS };
  } catch (err) {
    return { models: CLAUDE_MODELS, error: `Could not list the API's models (${err?.message || err}): showing the current models.` };
  }
}

// Chat models in an OpenAI /models list: drop embeddings, audio, images,
// moderation and other endpoints the chat loop cannot use.
const NOT_CHAT = /(embed|whisper|tts|dall-e|image|audio|realtime|transcribe|moderation|search|davinci|babbage|instruct|computer-use|sora)/i;

async function openAiStyleModels(baseUrl, apiKey, { filterChat }) {
  const url = `${String(baseUrl).replace(/\/+$/, '')}/models`;
  try {
    const res = await fetch(url, { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    const ids = (Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [])
      .map(m => String(m?.id || m?.name || m?.model || ''))
      .filter(Boolean)
      .filter(id => !filterChat || !NOT_CHAT.test(id));
    return { ids: [...new Set(ids)].sort((a, b) => a.localeCompare(b)) };
  } catch (err) {
    return { ids: [], error: `Could not list the models at ${url} (${err?.message || err}): type the model name.` };
  }
}

/**
 * { provider, models: [{ id, label, efforts }], efforts, custom, defaultModel,
 *   defaultEffort, note?, error? } for one provider. `efforts` is the
 * provider-wide list (empty = no effort setting); `custom` = a free-text model
 * name is allowed too.
 */
export async function listModels(settings, provider) {
  const agent = settings?.agent || {};
  const apis = settings?.apis || {};
  const defaults = { defaultModel: agent.models?.[provider] || '', defaultEffort: '' };
  if (provider === 'anthropic') {
    const key = apis.anthropic?.apiKey || '';
    const out = await cached(`anthropic:${keyTag(key)}`, () => anthropicModels(key));
    return { provider, ...out, efforts: EFFORTS, custom: true, ...defaults, defaultModel: defaults.defaultModel || 'claude-opus-5-5', defaultEffort: agent.effort || 'medium' };
  }
  if (provider === 'claude_code') {
    return { provider, models: [...CLAUDE_CODE_ALIASES, ...CLAUDE_MODELS], efforts: EFFORTS, custom: true, ...defaults };
  }
  if (provider === 'codex') {
    return { provider, models: [], efforts: OPENAI_EFFORTS.slice(1), custom: true, ...defaults, note: 'Type a Codex model name, or keep Codex\'s default.' };
  }
  if (provider === 'openai') {
    const key = apis.openai?.apiKey || '';
    if (!key) return { provider, models: [], efforts: OPENAI_EFFORTS, custom: true, ...defaults, error: 'No OpenAI API key in Settings.' };
    const out = await cached(`openai:${keyTag(key)}`, () => openAiStyleModels('https://api.openai.com/v1', key, { filterChat: true }));
    return { provider, models: out.ids.map(id => ({ id, label: id, efforts: OPENAI_EFFORTS })), efforts: OPENAI_EFFORTS, custom: true, ...defaults, ...(out.error ? { error: out.error } : {}) };
  }
  if (provider === 'compatible') {
    const base = agent.compatible?.baseUrl || '';
    if (!base) return { provider, models: [], efforts: [], custom: true, ...defaults, error: 'Set the server URL in Settings.' };
    const out = await cached(`compatible:${base}:${keyTag(agent.compatible?.apiKey || '')}`, () => openAiStyleModels(base, agent.compatible?.apiKey || '', { filterChat: false }));
    return { provider, models: out.ids.map(id => ({ id, label: id, efforts: [] })), efforts: [], custom: true, ...defaults, ...(out.error ? { error: out.error } : {}) };
  }
  return { provider, models: [], efforts: [], custom: false, ...defaults, error: `Unknown provider "${provider}".` };
}

/** A model name or effort level from a request, or '' when it is not one. */
export function cleanModel(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  return /^[\w.:/@+-]{1,200}$/.test(s) ? s : '';
}

export function cleanEffort(value) {
  return typeof value === 'string' && [...EFFORTS, 'minimal'].includes(value) ? value : '';
}
