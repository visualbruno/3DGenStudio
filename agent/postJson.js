// POST JSON to a chat server and wait for the answer for as long as it takes.
//
// NOT fetch: Node's fetch gives up when a server sends nothing for 5 minutes
// (UND_ERR_HEADERS_TIMEOUT) and reports it as a bare "fetch failed". A local
// model can be silent for longer than that while it reads a long prompt.
// node:http has no such limit; the Stop button (`signal`) is what ends a
// request that takes too long.
import { Buffer } from 'node:buffer';
import http from 'node:http';
import https from 'node:https';

function waited(ms) {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

function describe(err, url, connected, startedAt) {
  // A host with several addresses fails with an AggregateError: empty message,
  // the code on the error itself.
  const reason = err.message || err.code || 'unknown error';
  if (connected) return `The connection to ${url} was lost after ${waited(Date.now() - startedAt)} (${reason}). The AI server may have stopped or crashed.`;
  if (err.code === 'ECONNREFUSED') return `Could not reach ${url}: connection refused. Is the AI server running, and is the port right?`;
  if (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN') return `Could not reach ${url}: the host name was not found.`;
  return `Could not reach ${url}: ${reason}`;
}

/**
 * Resolves { ok, status, body } - body is {} when the answer is not JSON.
 * A streamed answer (text/event-stream) goes to `onEvent` instead, one parsed
 * `data:` object at a time, and resolves { ok, status, streamed: true, done }:
 * `done` = the server sent its closing [DONE].
 * Rejects with a readable message when there is no answer, or on abort.
 */
export function postJson(url, payload, { headers = {}, signal, onEvent } = {}) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    let connected = false;
    const fail = (err) => reject(new Error(describe(err, url, connected, startedAt), { cause: err }));
    let req;
    try {
      const target = new URL(url);
      const data = Buffer.from(JSON.stringify(payload));
      req = (target.protocol === 'https:' ? https : http).request(target, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, ...headers },
        // A connection of its own: a pooled one may have been closed by the
        // server while the tools were running.
        agent: false,
        signal
      });
      req.on('error', fail);
      req.on('socket', (socket) => {
        // With no time limit, this is what notices a machine that went away.
        socket.setKeepAlive(true, 30000);
        socket.once(target.protocol === 'https:' ? 'secureConnect' : 'connect', () => { connected = true; });
      });
      req.on('response', (res) => {
        const ok = res.statusCode >= 200 && res.statusCode < 300;
        if (ok && onEvent && /^text\/event-stream/i.test(res.headers['content-type'] || '')) {
          let buffer = '';
          let done = false;
          const line = (text) => {
            if (!text.startsWith('data:')) return; // a comment (keep-alive) or another field
            const data = text.slice(5).trim();
            if (data === '[DONE]') { done = true; return; }
            let event;
            try { event = JSON.parse(data); } catch { return; }
            onEvent(event);
          };
          const feed = (text) => {
            buffer += text;
            const lines = buffer.split('\n');
            buffer = lines.pop();
            try {
              lines.forEach(line);
            } catch (err) {
              reject(err);
              req.destroy();
            }
          };
          res.setEncoding('utf8');
          res.on('data', feed);
          res.on('error', fail);
          res.on('end', () => {
            feed('\n'); // a last line without its line break
            resolve({ ok, status: res.statusCode, streamed: true, done });
          });
          return;
        }
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', fail);
        res.on('end', () => {
          let body = {};
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) || {}; } catch { /* not JSON */ }
          resolve({ ok, status: res.statusCode, body });
        });
      });
      req.end(data);
    } catch (err) {
      fail(err);
    }
  });
}
