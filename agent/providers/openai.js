// OpenAI and any OpenAI-COMPATIBLE server (LM Studio, Ollama, vLLM, llama.cpp
// server...) through Chat Completions - the one endpoint every compatible
// server implements. API key = token billing (or free, for a local model).
//
// Tool results are text-only in Chat Completions, so preview images are sent
// right after the tool messages as a user message with image parts - for
// models that can see (setting `images`); a text-only local model gets the
// numbers alone, which the tools are written to make sufficient.
import { postJson } from '../postJson.js';
import { nearestEffort, parseEffortList, rememberEfforts } from '../models.js';

function cleanSchema(schema) {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} };
  const rest = { ...schema };
  delete rest.$schema;
  return rest;
}

// Puts a streamed reply back together: the same message a reply that is not
// streamed carries, with the text sent on as it arrives.
function replyCollector(onText) {
  const message = { role: 'assistant', content: '' };
  const calls = [];
  const out = { message, finished: false, usage: null, model: '' };
  const addCall = (part) => {
    // Pieces of a call share its index. Some servers leave the index out or
    // send 0 for every call, so a new id also starts a new call.
    const last = calls[calls.length - 1];
    let call = part.index == null ? last : calls.findLast(c => c.index === part.index);
    if (!call || (part.id && call.id && part.id !== call.id)) {
      call = { index: part.index ?? calls.length, id: '', name: '', arguments: '' };
      calls.push(call);
    }
    if (part.id) call.id = part.id;
    if (part.function?.name) call.name = part.function.name;
    const args = part.function?.arguments;
    if (args) call.arguments += typeof args === 'string' ? args : JSON.stringify(args);
  };
  out.onEvent = (event) => {
    if (event?.error) throw new Error(`The AI server stopped with an error: ${event.error.message || JSON.stringify(event.error).slice(0, 300)}`);
    if (event?.model) out.model = event.model;
    if (event?.usage) out.usage = event.usage;
    const choice = event?.choices?.[0];
    if (!choice) return;
    const delta = choice.delta || {};
    if (delta.content) { message.content += delta.content; onText(delta.content); }
    // The thinking goes back to the model with its message, under the name the
    // server gave it (as it does when the reply is not streamed).
    for (const key of ['reasoning_content', 'reasoning']) {
      if (typeof delta[key] === 'string' && delta[key]) message[key] = (message[key] || '') + delta[key];
    }
    for (const part of delta.tool_calls || []) addCall(part);
    if (choice.finish_reason) out.finished = true;
  };
  out.finish = () => {
    if (calls.length) {
      message.tool_calls = calls.map((c, i) => ({
        id: c.id || `call_${Date.now().toString(36)}_${i}`,
        type: 'function',
        function: { name: c.name, arguments: c.arguments }
      }));
    }
    return message;
  };
  return out;
}

export async function runOpenAI({ baseUrl, apiKey, model, effort = '', system, session, history, userText, emit, signal, images = true, maxTurns = 40 }) {
  if (!model) throw new Error('No model set for this provider. Choose one in Settings > AI Agent.');
  const url = `${String(baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '')}/chat/completions`;
  const tools = session.tools.map(t => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: cleanSchema(t.inputSchema) }
  }));
  const messages = history.length
    ? [...history, { role: 'user', content: userText }]
    : [{ role: 'system', content: `${system}\n\n${session.instructions}` }, { role: 'user', content: userText }];

  // Reasoning effort only for models that take it: a model that refuses the
  // field is asked again without it, once per run.
  let reasoningEffort = effort || '';
  const isOpenAiApi = /api\.openai\.com/i.test(url);
  // Streamed, so that a slow model is never silent for long: servers and
  // gateways in front of one (Strata's, for example) give up on a reply that
  // takes more than 5 minutes to start. A server that refuses to stream is
  // asked again without it.
  let stream = true;
  let streamUsage = true;
  for (let turn = 0; turn < maxTurns; turn += 1) {
    if (signal.aborted) break;
    const reply = replyCollector(delta => emit({ type: 'text', delta }));
    let res;
    try {
      res = await postJson(
        url,
        {
          model,
          messages,
          tools,
          tool_choice: 'auto',
          ...(stream ? { stream: true, ...(streamUsage ? { stream_options: { include_usage: true } } : {}) } : {}),
          ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
          // Thinking off: llama.cpp-style servers (Strata, LM Studio) also
          // read the chat template switch, and some read only that.
          ...(reasoningEffort === 'none' && !isOpenAiApi ? { chat_template_kwargs: { enable_thinking: false } } : {})
        },
        { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, signal, onEvent: reply.onEvent }
      );
    } catch (err) {
      if (signal.aborted) break;
      throw err;
    }
    let { body } = res;
    if (res.streamed) {
      // A server that fails half-way may just end the stream.
      if (!reply.finished && !res.done) throw new Error(`${url} ended the reply before it was complete. Check the AI server's log.`);
      body = { choices: [{ message: reply.finish() }], usage: reply.usage, model: reply.model };
    }
    if (!res.ok && res.status === 400 && reasoningEffort && /reasoning[_ ]effort|chat_template/i.test(JSON.stringify(body))) {
      // A server that names the levels it takes ("use off, low, high or
      // xhigh"): take the nearest one, and remember them for the picker.
      const found = parseEffortList(JSON.stringify(body));
      const nearest = found && nearestEffort(effort, found.efforts);
      const wire = nearest === 'none' ? found?.offWord : nearest;
      if (found && wire && wire !== reasoningEffort) {
        rememberEfforts(baseUrl, model, found);
        emit({ type: 'note', text: `${model} takes the efforts ${found.efforts.join(', ')}: using ${nearest} instead of ${effort}.` });
        reasoningEffort = wire;
        turn -= 1;
        continue;
      }
      emit({ type: 'note', text: `${model} does not take an effort level - continuing without it.` });
      reasoningEffort = '';
      turn -= 1;
      continue;
    }
    if (!res.ok && [400, 422].includes(res.status) && stream && /stream/i.test(JSON.stringify(body))) {
      if (streamUsage && /stream_options|include_usage/i.test(JSON.stringify(body))) streamUsage = false;
      else stream = false;
      turn -= 1;
      continue;
    }
    if (!res.ok) {
      const detail = body?.error?.message || JSON.stringify(body).slice(0, 300);
      if (res.status === 401) throw new Error(`The API key was rejected (401): ${detail}`);
      if (res.status === 429) throw new Error(`Rate limited (429): ${detail}`);
      throw new Error(`${url} returned ${res.status}: ${detail}`);
    }
    const choice = body.choices?.[0];
    const msg = choice?.message || { role: 'assistant', content: '' };
    messages.push(msg);
    if (msg.content && !res.streamed) emit({ type: 'text', delta: msg.content });
    emit({ type: 'turn_end' });
    if (body.usage) emit({ type: 'usage', inputTokens: body.usage.prompt_tokens, outputTokens: body.usage.completion_tokens, model: body.model || model });

    const calls = msg.tool_calls || [];
    if (!calls.length) break;
    const pictures = [];
    for (const call of calls) {
      if (signal.aborted) break;
      let args = {};
      try {
        args = call.function?.arguments ? JSON.parse(call.function.arguments) : {};
      } catch {
        messages.push({ role: 'tool', tool_call_id: call.id, content: 'Error: the arguments were not valid JSON. Send the call again with valid JSON.' });
        continue;
      }
      const outcome = await session.runTool(call.id, call.function?.name, args);
      const text = (outcome.result?.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n') || '(no output)';
      messages.push({ role: 'tool', tool_call_id: call.id, content: outcome.result?.isError ? `Error: ${text}` : text });
      for (const b of outcome.result?.content || []) if (b.type === 'image') pictures.push({ name: call.function?.name, b });
    }
    if (signal.aborted) break;
    if (images && pictures.length) {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: `Images returned by ${[...new Set(pictures.map(p => p.name))].join(', ')}:` },
          ...pictures.map(p => ({ type: 'image_url', image_url: { url: `data:${p.b.mimeType || 'image/png'};base64,${p.b.data}` } }))
        ]
      });
    }
  }
  return { history: messages };
}
