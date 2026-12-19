// Blender scripts of "Model with AI" (the `script` op), on the backend.
//
// The op runs wherever the MCP tools run - inside this backend, or in the
// stdio MCP process - and always reaches Blender through these routes, so the
// gates below hold for both:
//
//  - the user allowed scripts (settings.agent.allowScripts, off by default);
//  - the caller is this machine (loopback address AND loopback Host header -
//    a DNS-rebinding page has a foreign Host) and sends X-GenStudio-Script
//    (a cross-site page cannot add a header without a CORS preflight);
//  - the code was APPROVED: written through model_ops on this install. A model
//    document read from a saved GLB that came from elsewhere carries scripts
//    nobody here wrote, and those never run on their own;
//  - the Mesh Tools service is on this machine: a script never runs on a
//    remote GPU PC.
//
// Results (geometry, or the script's error) are cached on disk by code and
// params: every model_ops call recompiles the whole document, and a script
// may take minutes. A cached result is served even when scripts are later
// turned off: serving it runs no code.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const CACHE_VERSION = 1; // bump when the worker's output changes
const MAX_CACHE_FILES = 200;
const MAX_CACHE_BYTES = 512 * 1024 * 1024;
const MAX_APPROVED = 5000;
export const MAX_SCRIPT_CHARS = 200000;
export const DEFAULT_MAX_TRIANGLES = 300000;
const MAX_INPUTS = 32;
const INPUT_NAME = /^[A-Za-z0-9_-]{1,63}$/;

/** The user's triangle limit for one script (Settings > AI Agent), clamped. */
export function scriptTriangleLimit(settings) {
  const n = Math.round(Number(settings?.agent?.scriptMaxTriangles));
  return Number.isFinite(n) && n > 0 ? Math.max(10000, Math.min(5000000, n)) : DEFAULT_MAX_TRIANGLES;
}

/** Shapes sent into the scene (the op's `inputs`), checked; null when malformed. */
function cleanInputs(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_INPUTS) return null;
  const out = [];
  for (const i of raw) {
    if (!i || !INPUT_NAME.test(String(i.name)) || typeof i.positions_b64 !== 'string' || typeof i.indices_b64 !== 'string') return null;
    const m = i.material && typeof i.material === 'object' ? i.material : null;
    const unit = v => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : null);
    out.push({
      name: String(i.name),
      positions_b64: i.positions_b64,
      indices_b64: i.indices_b64,
      material: m ? {
        name: typeof m.name === 'string' ? m.name.slice(0, 63) : null,
        color: Array.isArray(m.color) && m.color.length === 3 ? m.color.map(unit) : null,
        roughness: unit(m.roughness),
        metallic: unit(m.metallic)
      } : null
    });
  }
  return out;
}

export const SCRIPTS_DISABLED = 'Blender scripts are turned off. The user can allow them in Settings > AI Agent > "Allow AI Blender scripts". Until then, build this with the other ops.';
export const SCRIPT_NOT_APPROVED = 'this script was not written in this app (it came with a model from elsewhere), so it was not run. Show the user the code and add it again with model_ops only if they agree.';

const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');
export const scriptHash = code => sha256(String(code));

function hostName(header) {
  const h = String(header || '').trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(1, h.indexOf(']'));
  return h.split(':')[0];
}

/** Only this machine, with the script header. Sends the 403 itself. */
function allowedCaller(req, res) {
  if (!LOOPBACK_ADDRESSES.has(req.socket.remoteAddress) || !LOOPBACK_HOSTS.has(hostName(req.headers.host))) {
    res.status(403).json({ error: 'Blender scripts run only for callers on this machine.' });
    return false;
  }
  if (req.headers['x-genstudio-script'] !== '1') {
    res.status(403).json({ error: 'Missing the X-GenStudio-Script header.' });
    return false;
  }
  return true;
}

function cleanParams(raw) {
  const out = {};
  for (const [k, v] of Object.entries(raw && typeof raw === 'object' ? raw : {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  }
  return out;
}

const sseData = obj => `data: ${JSON.stringify(obj)}\n\n`;

export function mountModelScripts(app, { dataDir, getSettings, ensureMeshTools, meshToolsBaseUrl }) {
  const root = path.join(dataDir, 'modeling-scripts');
  const cacheDir = path.join(root, 'cache');
  const approvedFile = path.join(root, 'approved.json');
  let approved = null;

  async function approvedSet() {
    if (approved) return approved;
    try {
      approved = new Set(JSON.parse(await fs.readFile(approvedFile, 'utf8')));
    } catch {
      approved = new Set();
    }
    return approved;
  }
  async function saveApproved() {
    await fs.mkdir(root, { recursive: true });
    const list = [...approved].slice(-MAX_APPROVED);
    approved = new Set(list);
    const tmp = `${approvedFile}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(list));
    await fs.rename(tmp, approvedFile);
  }

  async function readCache(key) {
    const file = path.join(cacheDir, `${key}.json`);
    try {
      const value = JSON.parse(await fs.readFile(file, 'utf8'));
      const now = new Date();
      await fs.utimes(file, now, now).catch(() => {}); // least recently used goes first
      return value;
    } catch {
      return null;
    }
  }
  async function writeCache(key, value) {
    await fs.mkdir(cacheDir, { recursive: true });
    await fs.writeFile(path.join(cacheDir, `${key}.json`), JSON.stringify(value));
    const names = (await fs.readdir(cacheDir)).filter(n => n.endsWith('.json'));
    const files = [];
    for (const name of names) {
      const stat = await fs.stat(path.join(cacheDir, name)).catch(() => null);
      if (stat) files.push({ name, mtime: stat.mtimeMs, size: stat.size });
    }
    files.sort((a, b) => b.mtime - a.mtime);
    let bytes = 0;
    for (const [i, f] of files.entries()) {
      bytes += f.size;
      if (i >= MAX_CACHE_FILES || bytes > MAX_CACHE_BYTES) await fs.rm(path.join(cacheDir, f.name), { force: true });
    }
  }

  // model_ops approves the scripts the AI writes, before compiling them.
  app.post('/api/meshes/script/approve', async (req, res) => {
    if (!allowedCaller(req, res)) return;
    const codes = Array.isArray(req.body?.codes) ? req.body.codes.filter(c => typeof c === 'string' && c.length <= MAX_SCRIPT_CHARS).slice(0, 50) : [];
    const set = await approvedSet();
    let added = 0;
    for (const code of codes) {
      const hash = scriptHash(code);
      if (!set.has(hash)) { set.add(hash); added += 1; }
    }
    if (added) await saveApproved();
    res.json({ approved: codes.length });
  });

  // Run (or recall) one script: SSE progress, then one `done` event carrying
  // the worker's result - its meshes, or the error in the script.
  app.post('/api/meshes/script', async (req, res) => {
    if (!allowedCaller(req, res)) return;
    const code = req.body?.code;
    if (typeof code !== 'string' || !code.trim()) return res.status(400).json({ error: 'code is required' });
    if (code.length > MAX_SCRIPT_CHARS) return res.status(400).json({ error: `a script holds at most ${MAX_SCRIPT_CHARS} characters` });
    if (!(await approvedSet()).has(scriptHash(code))) return res.status(403).json({ error: SCRIPT_NOT_APPROVED });

    const params = cleanParams(req.body?.params);
    const paramNames = Array.isArray(req.body?.param_names) ? req.body.param_names.filter(n => typeof n === 'string').slice(0, 200) : Object.keys(params);
    const inputs = cleanInputs(req.body?.inputs);
    if (!inputs) return res.status(400).json({ error: `inputs: at most ${MAX_INPUTS} shapes, each {name, positions_b64, indices_b64, material}` });
    // The limit is part of the key: raising it reruns a script that hit it.
    const settings = await getSettings();
    const maxTriangles = scriptTriangleLimit(settings);
    const key = sha256(JSON.stringify([CACHE_VERSION, code, params, maxTriangles, inputs]));
    const cached = await readCache(key);
    if (cached) {
      res.status(200).set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform' });
      return res.end(sseData({ type: 'done', ...cached, cached: true }));
    }

    if (settings?.agent?.allowScripts !== true) return res.status(403).json({ error: SCRIPTS_DISABLED });
    const baseUrl = meshToolsBaseUrl(settings);
    const serviceHost = hostName(new URL(baseUrl).host);
    if (!LOOPBACK_HOSTS.has(serviceHost)) {
      return res.status(400).json({ error: `Blender scripts run only with the Mesh Tools service on this PC (it is set to ${serviceHost}).` });
    }
    await ensureMeshTools();

    const abort = new AbortController();
    let finished = false;
    res.on('close', () => { if (!finished) abort.abort(); });
    let upstream;
    try {
      upstream = await fetch(`${baseUrl}/meshes/script`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-GenStudio-Script': '1' },
        // Every param name, for the error of a script that asks for one the
        // model lacks; not part of the cache key (it changes no geometry).
        body: JSON.stringify({ code, params, param_names: paramNames, max_triangles: maxTriangles, inputs }),
        signal: abort.signal
      });
    } catch (err) {
      return res.status(502).json({ error: `Could not reach the Mesh Tools (Python) service at ${baseUrl} (${err?.message || err}). Is it running?` });
    }
    if (!upstream.ok) {
      const detail = await upstream.text().catch(() => '');
      return res.status(upstream.status).json({ error: `Blender script failed (${upstream.status})`, detail: detail.slice(0, 2000) });
    }

    res.status(200).set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive' });
    res.flushHeaders?.();
    // Forward progress and keep-alives as they come; hold the `done` event
    // back until it is cached.
    let done = null;
    let buffer = '';
    const decoder = new TextDecoder();
    const handle = (raw) => {
      if (!raw.trim()) return;
      const data = raw.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('');
      if (data) {
        try {
          const evt = JSON.parse(data);
          if (evt?.type === 'done') { done = evt; return; }
        } catch { /* not JSON: forward as is */ }
      }
      res.write(`${raw}\n\n`);
    };
    try {
      const reader = upstream.body.getReader();
      for (;;) {
        const { done: end, value } = await reader.read();
        if (end) break;
        buffer += decoder.decode(value, { stream: true });
        let sep;
        while ((sep = buffer.indexOf('\n\n')) >= 0) {
          handle(buffer.slice(0, sep));
          buffer = buffer.slice(sep + 2);
        }
      }
      handle(buffer);
    } catch (err) {
      finished = true;
      if (!abort.signal.aborted) res.end(sseData({ type: 'error', detail: `The Blender script stream broke: ${err?.message || err}` }));
      return;
    }
    finished = true;
    if (!done) return res.end(sseData({ type: 'error', detail: 'Blender finished without a result.' }));
    const { type: _type, ...result } = done;
    await writeCache(key, result).catch(err => console.warn('[modeling] could not cache a script result:', err?.message || err));
    res.end(sseData(done));
  });
}
