// Find the running 3D Gen Studio backend. Shared by the stdio bridge
// (mcp/stdio.js) and the genstudio CLI (cli/genstudio.js), so both attach to
// the same instance the same way.
//
// The backend does not always live on 3001: the desktop shell moves it when
// something else holds that port. It publishes where it landed to
// <data dir>/runtime.json (server.js: publishRuntimeInfo), so look there before
// falling back. Candidate order: explicit URL/PORT -> published file(s) -> 3001,
// each PROBED in turn because a published file can name a port that is dead.
import process from 'node:process';
import path from 'node:path';
import os from 'node:os';
import { readFileSync } from 'node:fs';

function runtimeDataDirs() {
  const dirs = [];
  if (process.env.GENSTUDIO_DATA_ROOT) dirs.push(path.join(process.env.GENSTUDIO_DATA_ROOT, 'data'));
  dirs.push(path.join(process.cwd(), 'data')); // repo checkout / Docker mount
  // The desktop app runs the backend with cwd = Electron's userData dir, so the
  // published file lands under the per-platform app-data path, not the checkout.
  const home = os.homedir();
  if (process.platform === 'win32' && process.env.APPDATA) {
    dirs.push(path.join(process.env.APPDATA, '3DGenStudio', 'data'));
  } else if (process.platform === 'darwin') {
    dirs.push(path.join(home, 'Library', 'Application Support', '3DGenStudio', 'data'));
  } else {
    dirs.push(path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), '3DGenStudio', 'data'));
  }
  return dirs;
}

// A published runtime.json can outlive the server that wrote it: 'exit' does not
// run for a signal-terminated process, so a file naming a DEAD port survives a
// hard kill. Returning the first file found therefore aims the client at a port
// nothing is listening on — the "not reachable at :3002 while the app serves on
// :3001" failure. Collect every candidate in priority order instead and let the
// probe below pick the one that actually answers.
export function candidateBaseUrls({ url } = {}) {
  const urls = [];
  const add = value => {
    if (!value) return;
    const clean = String(value).replace(/[/]+$/, '');
    if (clean && !urls.includes(clean)) urls.push(clean);
  };
  add(url);
  if (process.env.GENSTUDIO_URL) add(process.env.GENSTUDIO_URL);
  if (process.env.PORT) add(`http://127.0.0.1:${process.env.PORT}`);
  for (const dir of runtimeDataDirs()) {
    try {
      const info = JSON.parse(readFileSync(path.join(dir, 'runtime.json'), 'utf8'));
      if (info?.port) add(info.origin || `http://127.0.0.1:${info.port}`);
    } catch {
      // not there, or stale/corrupt — try the next location
    }
  }
  add('http://127.0.0.1:3001');
  return urls;
}

// The timeout matters as much as the probe: a port that accepts the connection
// and then never answers would hang the MCP handshake indefinitely, which the
// client surfaces as the same opaque "Connection closed".
export async function isLive(url) {
  try {
    const res = await fetch(`${url}/api/projects`, { signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch {
    return false;
  }
}

// An explicit URL/PORT is an override, not a hint: if the caller named an
// instance and it is down, say so rather than quietly attaching to a different
// one they never asked for. Resolves to { baseUrl, tried }; baseUrl is
// undefined when nothing answered.
export async function findBackend({ url } = {}) {
  const explicit = Boolean(url || process.env.GENSTUDIO_URL || process.env.PORT);
  const all = candidateBaseUrls({ url });
  const tried = explicit ? all.slice(0, 1) : all;
  for (const candidate of tried) {
    if (await isLive(candidate)) return { baseUrl: candidate, tried };
  }
  return { baseUrl: undefined, tried };
}
