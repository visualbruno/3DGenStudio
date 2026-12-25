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
//   compatible   GET <server>/models (LM Studio, Ollama, Strata...); effort
//                none (thinking off) / low / medium / high as reasoning_effort,
//                which llama.cpp-style servers read (Strata, LM Studio for
//                reasoning models); a server that refuses it is asked again
//                without it
//   codex        free text only (no Codex install to list from), effort sent as
//                model_reasoning_effort
// Lists are cached for 10 minutes per provider and key, and a failed lookup
// falls back to the built-in list (or to free text) with the reason.
import Anthropic from '@anthropic-ai/sdk';

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const OPENAI_EFFORTS = ['minimal', 'low', 'medium', 'high'];
const LOCAL_EFFORTS = ['none', 'low', 'medium', 'high'];

// Every level a server may name, in order (none = thinking off; a server that
// says "off" means the same).
const LADDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const learned = new Map(); // `${base}|${model}` -> { efforts, offWord }
const learnedKey = (base, model) => `${String(base || '').replace(/\/+$/, '')}|${model}`;

/**
 * The levels a server lists when it refuses one, e.g. Strata's "unknown
 * reasoning effort 'x': use off, low, high or xhigh". null when the message
 * names none.
 */
export function parseEffortList(message) {
  const m = /\buse\s+((?:[a-z_-]+\s*(?:,|\bor\b|\band\b)?\s*){2,})/i.exec(String(message || ''));
  if (!m) return null;
  const words = m[1].split(/,|\bor\b|\band\b/i).map(w => w.trim().toLowerCase()).filter(Boolean);
  const efforts = [...new Set(words.map(w => (w === 'off' ? 'none' : w === 'x-high' || w === 'extra_high' ? 'xhigh' : w)).filter(w => LADDER.includes(w)))];
  if (efforts.length < 2) return null;
  efforts.sort((a, b) => LADDER.indexOf(a) - LADDER.indexOf(b));
  return { efforts, offWord: words.includes('off') ? 'off' : 'none' };
}

export function rememberEfforts(base, model, found) {
  if (found?.efforts?.length) learned.set(learnedKey(base, model), found);
}

export function learnedEfforts(base, model) {
  return learned.get(learnedKey(base, model)) || null;
}

/** The level of `list` closest to `wanted` (a tie goes to the higher one). */
export function nearestEffort(wanted, list) {
  const at = LADDER.indexOf(wanted);
  if (!list?.length) return '';
  if (at < 0) return list[0];
  let best = list[0];
  for (const e of list) {
    const d = Math.abs(LADDER.indexOf(e) - at), bd = Math.abs(LADDER.indexOf(best) - at);
    if (d < bd || (d === bd && LADDER.indexOf(e) > LADDER.indexOf(best))) best = e;
  }
  return best;
}

/**
 * Ask a Strata server which levels its loaded model takes: an unknown level is
 * refused at once, before any generation, with the list. Only the LOADED
 * model is asked - a request for another one would make Strata load it.
 */
async function probeEfforts(base, apiKey, model) {
  try {
    const res = await fetch(`${String(base).replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: '.' }], max_tokens: 1, reasoning_effort: '__levels__' }),
      signal: AbortSignal.timeout(8000)
    });
    if (res.ok) return null; // the server ignores the field: nothing to learn
    const found = parseEffortList(await res.text());
    if (found) rememberEfforts(base, model, found);
    return found;
  } catch {
    return null;
  }
}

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
    const entries = (Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [])
      .map(m => ({ id: String(m?.id || m?.name || m?.model || ''), ownedBy: String(m?.owned_by || ''), loaded: m?.status?.value === 'loaded' }))
      .filter(m => m.id)
      .filter(m => !filterChat || !NOT_CHAT.test(m.id));
    const ids = [...new Set(entries.map(m => m.id))].sort((a, b) => a.localeCompare(b));
    return { ids, entries };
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
    if (!base) return { provider, models: [], efforts: LOCAL_EFFORTS, custom: true, ...defaults, error: 'Set the server URL in Settings.' };
    const apiKey = agent.compatible?.apiKey || '';
    const out = await cached(`compatible:${base}:${keyTag(apiKey)}`, () => openAiStyleModels(base, apiKey, { filterChat: false }));
    // A model's own levels when known: learned from a refusal, or asked from
    // Strata for its loaded model.
    const models = [];
    for (const id of out.ids) {
      const entry = (out.entries || []).find(m => m.id === id);
      let found = learnedEfforts(base, id);
      if (!found && entry?.ownedBy === 'strata' && entry.loaded) found = await probeEfforts(base, apiKey, id);
      models.push({ id, label: id, efforts: found?.efforts || LOCAL_EFFORTS });
    }
    const chosen = models.find(m => m.id === defaults.defaultModel) || (models.length === 1 ? models[0] : null);
    return { provider, models, efforts: chosen?.efforts || LOCAL_EFFORTS, custom: true, ...defaults, ...(out.error ? { error: out.error } : {}) };
  }
  return { provider, models: [], efforts: [], custom: false, ...defaults, error: `Unknown provider "${provider}".` };
}

/** A model name or effort level from a request, or '' when it is not one. */
export function cleanModel(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  return /^[\w.:/@+-]{1,200}$/.test(s) ? s : '';
}

export function cleanEffort(value) {
  return typeof value === 'string' && [...EFFORTS, 'minimal', 'none'].includes(value) ? value : '';
}
