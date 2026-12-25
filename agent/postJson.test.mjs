// node --test agent/postJson.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { postJson } from './postJson.js';
import { runOpenAI } from './providers/openai.js';
import { learnedEfforts } from './models.js';

async function serve(t, handler) {
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', d => { text += d; });
    req.on('end', () => handler(req, res, text));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}/v1`;
}

const run = (baseUrl, extra = {}) => {
  const events = [];
  return runOpenAI({
    baseUrl, model: 'm', system: 's', session: { tools: [], instructions: '' }, history: [], userText: 'héllo',
    emit: e => events.push(e), signal: new AbortController().signal, ...extra
  }).then(out => ({ ...out, events }));
};

test('sends the request and returns the reply', async (t) => {
  let seen;
  const base = await serve(t, (req, res, text) => {
    seen = { url: req.url, auth: req.headers.authorization, body: JSON.parse(text) };
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'olá' } }] }));
  });
  const { events, history } = await run(base, { apiKey: 'k' });
  assert.equal(seen.url, '/v1/chat/completions');
  assert.equal(seen.auth, 'Bearer k');
  assert.equal(seen.body.messages[1].content, 'héllo');
  assert.equal(events.find(e => e.type === 'text').delta, 'olá');
  assert.equal(history.length, 3);
});

test('a model that refuses reasoning_effort is asked again without it', async (t) => {
  const bodies = [];
  const base = await serve(t, (req, res, text) => {
    bodies.push(JSON.parse(text));
    if (bodies.length === 1) { res.statusCode = 400; res.end(JSON.stringify({ error: { message: 'unknown field reasoning_effort' } })); return; }
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
  });
  await run(base, { effort: 'high' });
  assert.equal(bodies[0].reasoning_effort, 'high');
  assert.equal(bodies[1].reasoning_effort, undefined);
});

test('a server that names its efforts gets the nearest one, and is remembered', async (t) => {
  const bodies = [];
  const base = await serve(t, (req, res, text) => {
    const body = JSON.parse(text);
    bodies.push(body);
    if (!['off', 'low', 'high', 'xhigh'].includes(body.reasoning_effort)) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: `unknown reasoning effort '${body.reasoning_effort}': use off, low, high or xhigh` } }));
      return;
    }
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
  });
  const out = await run(base, { effort: 'medium', model: 'strata-model' });
  assert.deepEqual(bodies.map(b => b.reasoning_effort), ['medium', 'high']);
  assert.ok(out.events.some(e => e.type === 'note' && /none, low, high, xhigh: using high instead of medium/.test(e.text)));
  assert.deepEqual(learnedEfforts(base, 'strata-model').efforts, ['none', 'low', 'high', 'xhigh']);
  bodies.length = 0;
  await run(base, { effort: 'none', model: 'other' });
  assert.deepEqual(bodies.map(b => b.reasoning_effort), ['none', 'off'], 'thinking off is sent the way the server names it');
  assert.deepEqual(bodies[0].chat_template_kwargs, { enable_thinking: false });
});

test('HTTP errors and non-JSON answers', async (t) => {
  const base = await serve(t, (req, res) => { res.statusCode = 500; res.end('<html>'); });
  assert.deepEqual(await postJson(base, {}), { ok: false, status: 500, body: {} });
  await assert.rejects(run(base), /returned 500/);
});

test('says when nothing listens on the port', async (t) => {
  const server = http.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  await assert.rejects(run(`http://127.0.0.1:${port}/v1`), /connection refused/);
  await assert.rejects(run(`http://localhost:${port}/v1`), /connection refused/);
  await assert.rejects(run('not a url'), /Could not reach/);
});

test('says when the server drops the connection, before or during the answer', async (t) => {
  const before = await serve(t, (req) => req.socket.destroy());
  await assert.rejects(run(before), /connection .* was lost after/);
  const during = await serve(t, (req, res) => { res.write('{"choices":'); setTimeout(() => req.socket.destroy(), 50); });
  await assert.rejects(run(during), /connection .* was lost after/);
});

test('Stop ends the wait and closes the connection', async (t) => {
  const controller = new AbortController();
  let closed;
  const gone = new Promise(resolve => { closed = resolve; });
  const base = await serve(t, (req) => { req.socket.on('close', closed); controller.abort(); });
  const { history } = await run(base, { signal: controller.signal });
  assert.equal(history.length, 2);
  await gone;
});

const sse = (res, events, { done = true } = {}) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.end(`: keep-alive\n\n${events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('')}${done ? 'data: [DONE]' : ''}`);
};
const delta = (d, finish = null) => ({ model: 'real', choices: [{ index: 0, delta: d, finish_reason: finish }] });

test('a streamed reply: text as it comes, tool calls put back together', async (t) => {
  const bodies = [];
  const base = await serve(t, (req, res, text) => {
    bodies.push(JSON.parse(text));
    if (bodies.length === 1) {
      sse(res, [
        delta({ role: 'assistant', content: '' }), delta({ reasoning_content: 'th' }), delta({ reasoning_content: 'ink' }),
        delta({ content: 'Adding ' }), delta({ content: 'shapes' }),
        delta({ tool_calls: [{ index: 0, id: 'a', type: 'function', function: { name: 'add', arguments: '' } }] }),
        delta({ tool_calls: [{ index: 0, function: { arguments: '{"n":' } }] }), delta({ tool_calls: [{ index: 0, function: { arguments: '1}' } }] }),
        delta({ tool_calls: [{ index: 1, id: 'b', function: { name: 'add', arguments: '{"n":2}' } }] }),
        delta({}, 'tool_calls'), { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } }
      ]);
    } else sse(res, [delta({ content: 'done' }, 'stop')]);
  });
  const ran = [];
  const session = { instructions: '', tools: [{ name: 'add', inputSchema: {} }], runTool: async (id, name, args) => { ran.push([id, name, args]); return { result: { content: [{ type: 'text', text: `r${args.n}` }] } }; } };
  const { events } = await run(base, { session });
  assert.equal(bodies[0].stream, true);
  assert.deepEqual(events.filter(e => e.type === 'text').map(e => e.delta), ['Adding ', 'shapes', 'done']);
  assert.deepEqual(ran, [['a', 'add', { n: 1 }], ['b', 'add', { n: 2 }]]);
  assert.deepEqual(events.find(e => e.type === 'usage'), { type: 'usage', inputTokens: 7, outputTokens: 3, model: 'real' });
  const sent = bodies[1].messages.slice(2);
  assert.equal(sent[0].content, 'Adding shapes');
  assert.equal(sent[0].reasoning_content, 'think');
  assert.deepEqual(sent.slice(1).map(m => [m.tool_call_id, m.content]), [['a', 'r1'], ['b', 'r2']]);
});

test('streamed calls that all say index 0 stay separate', async (t) => {
  let n = 0;
  const base = await serve(t, (req, res) => {
    n += 1;
    if (n > 1) return sse(res, [delta({ content: 'ok' }, 'stop')]);
    return sse(res, [delta({ tool_calls: [{ index: 0, id: 'a', function: { name: 'x', arguments: '{}' } }] }), delta({ tool_calls: [{ index: 0, id: 'b', function: { name: 'y', arguments: '{}' } }] }, 'tool_calls')]);
  });
  const ran = [];
  await run(base, { session: { instructions: '', tools: [], runTool: async (id, name) => { ran.push(name); return { result: { content: [] } }; } } });
  assert.deepEqual(ran, ['x', 'y']);
});

test('a server that refuses to stream is asked again without it', async (t) => {
  const bodies = [];
  const base = await serve(t, (req, res, text) => {
    const body = JSON.parse(text);
    bodies.push(body);
    if (body.stream_options) { res.statusCode = 400; return res.end(JSON.stringify({ error: { message: 'stream_options is not supported' } })); }
    if (body.stream) { res.statusCode = 400; return res.end(JSON.stringify({ error: { message: 'must be verified to stream this model' } })); }
    return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'plain' } }] }));
  });
  const { events } = await run(base);
  assert.equal(bodies.length, 3);
  assert.equal(events.find(e => e.type === 'text').delta, 'plain');
});

test('a stream that fails half-way is an error, not a short answer', async (t) => {
  const cut = await serve(t, (req, res) => sse(res, [delta({ content: 'half' })], { done: false }));
  await assert.rejects(run(cut), /before it was complete/);
  const failed = await serve(t, (req, res) => sse(res, [delta({ content: 'half' }), { error: { message: 'out of memory' } }]));
  await assert.rejects(run(failed), /out of memory/);
});
