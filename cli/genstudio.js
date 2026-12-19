#!/usr/bin/env node
// genstudio — command-line interface to a running 3D Gen Studio.
//
// The CLI is an MCP client of the app's own MCP server (POST /mcp). It does
// not hard-code a single tool: commands, flags, types and help text all come
// from the server's tools/list at runtime, so the CLI always matches the app
// it talks to, and adding an MCP tool adds a CLI command for free.
//
//   genstudio tools                       list every command, by group
//   genstudio describe <tool>             parameters, types, defaults
//   genstudio <tool> --param value ...    run a tool; JSON result on stdout
//   genstudio status                      which app it found, and its version
//
// stdout carries only the JSON result, so it pipes into jq or a script;
// progress, saved-image paths and errors go to stderr.
// Exit codes: 0 ok, 1 the tool reported an error, 2 usage error,
// 3 the app could not be reached, 130 interrupted.
import process from 'node:process';
import path from 'node:path';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { findBackend } from '../mcp/discover.js';
import { UsageError, splitGlobals, parseToolArgs, describeParams, kebab, PATH_PARAM } from './args.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
})();

// Display order for `genstudio tools`. Membership is asked of the server
// (tools/list with ?tools=<group>), so this list only orders the output; a
// group the server does not know is skipped, and a tool no listed group
// claims is shown under "other".
const GROUPS = [
  'projects', 'cards', 'graph', 'batch', 'workflows', 'actions', 'mesh',
  'tree', 'vfx', 'building', 'animation', 'modeling', 'assets', 'settings'
];

const DEFAULT_TIMEOUT_S = 3600;
const LOOPBACK = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

class ConnectionError extends Error {}

const out = text => process.stdout.write(`${text}\n`);
const err = text => process.stderr.write(`${text}\n`);

function wrap(text, indent = 0, width = Math.min(process.stdout.columns || 100, 110)) {
  const pad = ' '.repeat(indent);
  const lines = [];
  for (const paragraph of String(text).split('\n')) {
    let line = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (line && pad.length + line.length + 1 + word.length > width) {
        lines.push(pad + line);
        line = word;
      } else {
        line = line ? `${line} ${word}` : word;
      }
    }
    lines.push(pad + line);
  }
  return lines.join('\n');
}

function usage() {
  return `genstudio ${VERSION}: drive a running 3D Gen Studio from the command line

Usage:
  genstudio tools [--group <name>] [--json]   List the commands (every MCP tool), by group
  genstudio describe <tool>                   Show a tool's parameters (same as: <tool> --help)
  genstudio <tool> [--param value ...]        Run a tool and print its JSON result
  genstudio status                            Show which app instance the CLI talks to

Parameters:
  --project-id 3  or  --projectId=3           Names from 'describe'; kebab or camel case
  --flag / --no-flag                          Booleans
  --ids 1,2,3  or  --tags a --tags b          Lists: comma-separated numbers, or repeat the flag
  --settings '{"k": 1}'                       Objects as JSON
  --args '<json>' | @file.json | -            All parameters at once (flags override them)

Options:
  --url <url>        App URL (default: discovered; env GENSTUDIO_URL)
  --token <token>    Bearer token for a remote app (env GENSTUDIO_TOKEN)
  --timeout <sec>    Give up after this long without progress (default ${DEFAULT_TIMEOUT_S}; 0 = never)
  --out-dir <dir>    Where returned images are saved (default: current directory)
  --compact          One-line JSON output
  -q, --quiet        No progress on stderr
  -h, --help         This help, or a tool's help after its name
  -v, --version      CLI version

Exit codes: 0 ok, 1 tool error, 2 usage error, 3 app not reachable, 130 interrupted.
The app must be running: start the desktop app, or 'npm run dev' in a checkout.`;
}

// ---------------------------------------------------------------- connection

async function resolveBackend(globals) {
  const { baseUrl, tried } = await findBackend({ url: globals.url });
  if (!baseUrl) {
    throw new ConnectionError(
      `3D Gen Studio is not reachable. Tried: ${tried.join(', ')}.\n`
      + 'Start the app first (desktop app, or npm run dev), or pass --url http://<host>:<port>.'
    );
  }
  return baseUrl;
}

async function connect(baseUrl, globals, groups) {
  const url = new URL(`${baseUrl}/mcp`);
  if (groups) url.searchParams.set('tools', groups);
  const token = globals.token || process.env.GENSTUDIO_TOKEN;
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : undefined
  });
  const client = new Client({ name: 'genstudio-cli', version: VERSION });
  try {
    await client.connect(transport);
  } catch (error) {
    const message = String(error?.message || error);
    if (/\b401\b|Unauthorized/i.test(message)) {
      throw new ConnectionError(`${baseUrl} requires a token: pass --token or set GENSTUDIO_TOKEN (Settings > MCP).`);
    }
    if (/\b403\b|Forbidden/i.test(message)) {
      throw new ConnectionError(`${baseUrl} only accepts local clients until an MCP token is set in its Settings; then pass --token.`);
    }
    if (/\b404\b|disabled/i.test(message)) {
      throw new ConnectionError(`The MCP server is disabled in ${baseUrl}'s Settings; the CLI needs it on.`);
    }
    throw new ConnectionError(`Could not open an MCP session with ${baseUrl}: ${message}`);
  }
  return client;
}

async function listTools(client) {
  const tools = [];
  let cursor;
  do {
    const page = await client.listTools(cursor ? { cursor } : {});
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);
  return tools;
}

// --------------------------------------------------------------------- tools

function levenshtein(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const next = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = next;
    }
  }
  return row[b.length];
}

function findTool(tools, name) {
  const wanted = String(name).replace(/-/g, '_').toLowerCase();
  const tool = tools.find(t => t.name.toLowerCase() === wanted);
  if (tool) return tool;
  const close = tools
    .map(t => ({ name: t.name, score: t.name.includes(wanted) ? 0 : levenshtein(wanted, t.name) }))
    .filter(t => t.score <= Math.max(3, Math.floor(wanted.length / 3)))
    .sort((a, b) => a.score - b.score)
    .slice(0, 5)
    .map(t => t.name);
  throw new UsageError(
    `Unknown command "${name}".${close.length ? ` Did you mean: ${close.join(', ')}?` : ''} Run 'genstudio tools' for the list.`
  );
}

async function groupMembership(baseUrl, globals, fullCount) {
  const byGroup = await Promise.all(GROUPS.map(async group => {
    const client = await connect(baseUrl, globals, group);
    try {
      const names = (await listTools(client)).map(t => t.name);
      // An unknown group makes the server fall back to every tool: skip it.
      return [group, names.length === fullCount && GROUPS.length > 1 ? [] : names];
    } finally {
      await client.close();
    }
  }));
  const groupOf = new Map();
  for (const [group, names] of byGroup) for (const name of names) if (!groupOf.has(name)) groupOf.set(name, group);
  return groupOf;
}

async function commandTools(baseUrl, globals, params) {
  let group;
  let json = false;
  for (let i = 0; i < params.length; i++) {
    const token = params[i];
    if (token === '--json') json = true;
    else if (token === '--group') group = params[++i];
    else if (token.startsWith('--group=')) group = token.slice('--group='.length);
    else throw new UsageError(`'tools' takes only --group <name> and --json (got "${token}")`);
  }

  const client = await connect(baseUrl, globals);
  let tools;
  try {
    tools = await listTools(client);
  } finally {
    await client.close();
  }
  const groupOf = await groupMembership(baseUrl, globals, tools.length);
  const rows = tools.map(t => ({ name: t.name, title: t.title || t.annotations?.title || '', group: groupOf.get(t.name) || 'other' }));

  if (group) {
    const g = group.toLowerCase();
    if (![...GROUPS, 'other'].includes(g)) throw new UsageError(`Unknown group "${group}". Groups: ${GROUPS.join(', ')}`);
    rows.splice(0, rows.length, ...rows.filter(r => r.group === g));
  }

  if (json) {
    out(JSON.stringify(rows, null, globals.compact ? 0 : 2));
    return 0;
  }
  const width = Math.max(...rows.map(r => r.name.length), 4) + 2;
  for (const g of [...GROUPS, 'other']) {
    const inGroup = rows.filter(r => r.group === g);
    if (inGroup.length === 0) continue;
    out(`\n${g} (${inGroup.length})`);
    for (const r of inGroup) out(`  ${r.name.padEnd(width)}${r.title}`);
  }
  out(`\n${rows.length} commands. 'genstudio describe <tool>' shows a tool's parameters.`);
  return 0;
}

function formatToolHelp(tool) {
  const lines = [];
  lines.push(`${tool.name}${tool.title ? ` — ${tool.title}` : ''}`);
  if (tool.annotations?.readOnlyHint) lines.push('(read-only)');
  lines.push('');
  if (tool.description) lines.push(wrap(tool.description), '');

  const params = describeParams(tool.inputSchema);
  if (params.length === 0) {
    lines.push('No parameters.');
  } else {
    lines.push('Parameters:');
    for (const p of params) {
      lines.push(`  ${p.flag} <${p.type}>${p.notes.length ? `  (${p.notes.join('; ')})` : ''}`);
      if (p.description) lines.push(wrap(p.description, 6));
    }
  }

  const required = (tool.inputSchema?.required || []).map(name => `--${kebab(name)} <${name}>`);
  lines.push('', `Usage: genstudio ${tool.name}${required.length ? ` ${required.join(' ')}` : ''}${params.length > required.length ? ' [options]' : ''}`);
  return lines.join('\n');
}

async function readArgsOption(value) {
  let text = value;
  if (value === '-') {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    text = Buffer.concat(chunks).toString('utf8');
  } else if (value.startsWith('@')) {
    text = await fs.readFile(path.resolve(value.slice(1)), 'utf8');
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // fall through to the usage error
  }
  throw new UsageError('--args expects a JSON object, @file.json, or - (read from stdin)');
}

// A relative path means nothing to the server, whose cwd is not ours. For a
// local app resolve it against the caller's cwd; a remote app reads paths on
// its own disk, which the caller has to name in full.
function resolvePaths(args, baseUrl) {
  if (!LOOPBACK.test(baseUrl)) return args;
  const resolved = { ...args };
  for (const [key, value] of Object.entries(args)) {
    if (!PATH_PARAM.test(key)) continue;
    if (typeof value === 'string' && value) resolved[key] = path.resolve(value);
    else if (Array.isArray(value)) resolved[key] = value.map(v => (typeof v === 'string' && v ? path.resolve(v) : v));
  }
  return resolved;
}

function progressPrinter(quiet) {
  if (quiet) return { update: undefined, done() {} };
  const tty = Boolean(process.stderr.isTTY);
  let last = '';
  return {
    update({ progress, total, message }) {
      const pct = total ? `${Math.round((progress / total) * 100)}%` : `${progress}`;
      const line = `[${pct.padStart(4)}] ${message || ''}`.trimEnd();
      if (tty) {
        process.stderr.write(`\r\x1b[K${line.slice(0, (process.stderr.columns || 100) - 1)}`);
      } else if (line !== last) {
        err(line);
      }
      last = line;
    },
    done() {
      if (tty && last) process.stderr.write('\r\x1b[K');
    }
  };
}

// Most tools answer with one JSON text item, but some prefix human notes
// ("Shown at 512x512 ...") on lines before the JSON. Split those off so the
// JSON can go to stdout on its own. Returns { value, note }; value is
// undefined when the text holds no JSON at all.
function splitNotes(text) {
  try {
    return { value: JSON.parse(text), note: '' };
  } catch {
    // look for the line where a JSON document starts
  }
  const lines = String(text).split('\n');
  for (let i = 1; i < lines.length; i++) {
    if (!/^\s*[[{]/.test(lines[i])) continue;
    try {
      return { value: JSON.parse(lines.slice(i).join('\n')), note: lines.slice(0, i).join('\n').trim() };
    } catch {
      // not JSON from here; keep looking
    }
  }
  return { value: undefined, note: String(text).trim() };
}

const IMAGE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

async function commandCall(baseUrl, globals, toolName, params) {
  const client = await connect(baseUrl, globals);
  const controller = new AbortController();
  let interrupted = false;
  const onSigint = () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    err('\nInterrupted: asking the app to cancel (Ctrl+C again to quit at once).');
    controller.abort();
  };

  try {
    const tool = findTool(await listTools(client), toolName);
    if (globals.help) {
      out(formatToolHelp(tool));
      return 0;
    }

    const base = globals.args ? await readArgsOption(globals.args) : {};
    const args = resolvePaths(parseToolArgs(params, tool.inputSchema, base), baseUrl);

    const seconds = globals.timeout === undefined ? DEFAULT_TIMEOUT_S : Number(globals.timeout);
    if (!Number.isFinite(seconds) || seconds < 0) throw new UsageError('--timeout expects seconds (0 = never)');
    const timeout = seconds === 0 ? 2 ** 31 - 1 : seconds * 1000;

    const progress = progressPrinter(globals.quiet);
    process.on('SIGINT', onSigint);
    let result;
    try {
      result = await client.callTool({ name: tool.name, arguments: args }, undefined, {
        timeout,
        resetTimeoutOnProgress: true,
        onprogress: progress.update,
        signal: controller.signal
      });
    } finally {
      progress.done();
      process.off('SIGINT', onSigint);
    }

    const values = [];
    const notes = [];
    let imageIndex = 0;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    for (const item of result.content || []) {
      if (item.type === 'text') {
        const { value, note } = splitNotes(item.text);
        if (note) {
          notes.push(note);
          if (!result.isError) err(note); // an error prints them in its message below
        }
        if (value !== undefined) values.push(value);
      } else if (item.type === 'image') {
        const dir = path.resolve(globals.outDir || '.');
        await fs.mkdir(dir, { recursive: true });
        const file = path.join(dir, `${tool.name}-${stamp}-${++imageIndex}.${IMAGE_EXT[item.mimeType] || 'bin'}`);
        await fs.writeFile(file, Buffer.from(item.data, 'base64'));
        err(`saved image: ${file}`);
      }
    }

    if (result.isError) {
      const detail = [...notes, ...values.map(v => JSON.stringify(v))].join('\n');
      err(`${tool.name} failed: ${detail}`);
      return 1;
    }
    // stdout is JSON only, so a script can always parse it: notes went to
    // stderr above. A tool that answered in prose alone gets it as a string.
    let value = values.length === 1 ? values[0] : values.length > 1 ? values : null;
    if (value === null && notes.length > 0) value = notes.join('\n');
    out(JSON.stringify(value, null, globals.compact ? 0 : 2));
    return 0;
  } catch (error) {
    if (interrupted) {
      err('Cancelled.');
      return 130;
    }
    if (error instanceof UsageError) throw error;
    // McpError -32001 = request timeout in the SDK.
    if (error?.code === -32001) {
      err(`${toolName} timed out after ${globals.timeout ?? DEFAULT_TIMEOUT_S}s without progress (raise --timeout).`);
      return 1;
    }
    throw error;
  } finally {
    await client.close().catch(() => {});
  }
}

async function commandStatus(baseUrl, globals) {
  const client = await connect(baseUrl, globals);
  try {
    const server = client.getServerVersion();
    const tools = await listTools(client);
    out(JSON.stringify({
      url: baseUrl,
      server: server?.name,
      version: server?.version,
      tools: tools.length,
      cli: VERSION
    }, null, globals.compact ? 0 : 2));
    return 0;
  } finally {
    await client.close();
  }
}

// ---------------------------------------------------------------------- main

async function main(argv) {
  const { globals, rest } = splitGlobals(argv);
  if (globals.version) {
    out(VERSION);
    return 0;
  }
  const [command, ...params] = rest;
  if (!command || (command === 'help' && params.length === 0)) {
    out(usage());
    return command || globals.help ? 0 : 2;
  }

  const baseUrl = await resolveBackend(globals);
  switch (command) {
    case 'status':
      return commandStatus(baseUrl, globals);
    case 'tools':
      return commandTools(baseUrl, globals, params);
    case 'describe':
    case 'help':
      if (params.length !== 1) throw new UsageError(`Usage: genstudio ${command} <tool>`);
      return commandCall(baseUrl, { ...globals, help: true }, params[0], []);
    case 'call':
      // Escape hatch should a tool ever share a name with a built-in command.
      if (params.length === 0) throw new UsageError('Usage: genstudio call <tool> [--param value ...]');
      return commandCall(baseUrl, globals, params[0], params.slice(1));
    default:
      return commandCall(baseUrl, globals, command, params);
  }
}

main(process.argv.slice(2)).then(
  code => {
    process.exitCode = code;
  },
  error => {
    if (error instanceof UsageError) {
      err(`genstudio: ${error.message}`);
      process.exitCode = 2;
    } else if (error instanceof ConnectionError) {
      err(`genstudio: ${error.message}`);
      process.exitCode = 3;
    } else {
      err(`genstudio: ${error?.stack || error}`);
      process.exitCode = 3;
    }
  }
);
