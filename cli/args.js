// Schema-driven argument parsing for the genstudio CLI.
//
// Every tool's parameters come from the server's tools/list as JSON Schema, so
// the CLI never hard-codes a tool: `--project-id 3` becomes { projectId: 3 }
// because the schema says projectId is an integer. Pure functions only (no
// I/O) so they can be unit-tested without a running app.

export class UsageError extends Error {}

const camel = name => name.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
export const kebab = name => name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/_/g, '-').toLowerCase();

// Parameters whose value is a path on the server's disk. A relative path means
// nothing to the server (its cwd is not the caller's), so the CLI resolves it
// against the caller's cwd — only when talking to a local server.
export const PATH_PARAM = /(path|paths|folder|dir|directory)$/i;

// The schema a value must satisfy, with nullable/optional unions collapsed:
// zod's .nullable() shows up as anyOf [{type: X}, {type: 'null'}].
function effectiveSchema(schema = {}) {
  const variants = schema.anyOf || schema.oneOf;
  if (Array.isArray(variants)) {
    const real = variants.filter(v => v?.type !== 'null');
    if (real.length === 1) return { ...schema, ...effectiveSchema(real[0]), anyOf: undefined, oneOf: undefined };
  }
  return schema;
}

export function schemaType(schema) {
  const s = effectiveSchema(schema);
  if (Array.isArray(s.type)) return s.type.find(t => t !== 'null') || 'string';
  if (s.type) return s.type;
  if (s.enum) return typeof s.enum[0] === 'number' ? 'number' : 'string';
  if (s.anyOf || s.oneOf) return 'any';
  return 'any';
}

function tryJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

// Convert one command-line string to the type the schema asks for.
export function coerce(raw, schema, flag) {
  const s = effectiveSchema(schema);
  const type = schemaType(s);
  if (raw === 'null' && (schema?.anyOf || schema?.oneOf || Array.isArray(schema?.type))) return null;

  switch (type) {
    case 'integer':
    case 'number': {
      const n = Number(raw);
      if (raw === '' || !Number.isFinite(n)) throw new UsageError(`${flag} expects a number, got "${raw}"`);
      if (type === 'integer' && !Number.isInteger(n)) throw new UsageError(`${flag} expects an integer, got "${raw}"`);
      return n;
    }
    case 'boolean': {
      const v = String(raw).toLowerCase();
      if (['true', '1', 'yes', 'on'].includes(v)) return true;
      if (['false', '0', 'no', 'off'].includes(v)) return false;
      throw new UsageError(`${flag} expects true or false, got "${raw}"`);
    }
    case 'object': {
      const parsed = tryJson(raw);
      if (!parsed.ok || typeof parsed.value !== 'object' || parsed.value === null || Array.isArray(parsed.value)) {
        throw new UsageError(`${flag} expects a JSON object, e.g. ${flag} '{"key": "value"}'`);
      }
      return parsed.value;
    }
    case 'array': {
      const trimmed = String(raw).trim();
      if (trimmed.startsWith('[')) {
        const parsed = tryJson(trimmed);
        if (!parsed.ok || !Array.isArray(parsed.value)) throw new UsageError(`${flag} expects a JSON array`);
        return parsed.value;
      }
      // Numbers and enum values never contain commas, so "1,2,3" is a list.
      // Free strings might (prompts), so they are only ever split by repeating
      // the flag: --tags a --tags "b, c".
      const itemType = schemaType(s.items);
      const items = ['integer', 'number'].includes(itemType) || s.items?.enum
        ? trimmed.split(',').map(part => part.trim()).filter(Boolean)
        : [raw];
      return items.map(item => coerce(item, s.items || {}, flag));
    }
    case 'string': {
      if (s.enum && !s.enum.includes(raw)) {
        throw new UsageError(`${flag} must be one of: ${s.enum.join(', ')} (got "${raw}")`);
      }
      return raw;
    }
    default: {
      // Unions and untyped values: JSON when it parses, the bare string otherwise.
      const parsed = tryJson(raw);
      return parsed.ok ? parsed.value : raw;
    }
  }
}

// Find the schema property a flag names, accepting --projectId, --project-id
// and --project_id.
function resolveProperty(properties, flagName) {
  if (Object.hasOwn(properties, flagName)) return flagName;
  const asCamel = camel(flagName);
  if (Object.hasOwn(properties, asCamel)) return asCamel;
  const lower = flagName.replace(/[-_]/g, '').toLowerCase();
  return Object.keys(properties).find(key => key.replace(/[-_]/g, '').toLowerCase() === lower);
}

/**
 * Parse a tool's flags against its input schema.
 * @param {string[]} argv tokens after the tool name, global options already removed
 * @param {object} inputSchema the tool's JSON Schema
 * @param {object} [base] arguments from --args, which flags override
 * @returns {object} the arguments object for tools/call
 */
// Resolve a dotted flag body ("options.simplify-ratio", "no-preserve-uvs",
// "options.no-aggressive") to the property path it names and its schema.
function resolveFlag(inputSchema, body) {
  const segments = body.split('.');
  const keys = [];
  let schema = inputSchema;
  let negated = false;
  for (let s = 0; s < segments.length; s++) {
    const properties = effectiveSchema(schema).properties || {};
    let key = resolveProperty(properties, segments[s]);
    // --no-<flag> negates a boolean; on a nested flag it prefixes the last segment.
    if (!key && s === segments.length - 1 && segments[s].startsWith('no-')) {
      const positive = resolveProperty(properties, segments[s].slice(3));
      if (positive && schemaType(properties[positive]) === 'boolean') {
        key = positive;
        negated = true;
      }
    }
    if (!key) {
      const prefix = keys.length ? `--${keys.map(kebab).join('.')}.` : '--';
      const known = Object.keys(properties).map(name => `${prefix}${kebab(name)}`).join(', ') || '(none)';
      const where = keys.length ? `--${keys.map(kebab).join('.')} takes` : 'This tool takes';
      throw new UsageError(`Unknown parameter --${body}. ${where}: ${known}`);
    }
    keys.push(key);
    schema = properties[key];
  }
  return { keys, schema, negated, flag: `--${keys.map(kebab).join('.')}` };
}

// Copy-on-write path access, so a base object from --args is never mutated.
function getPath(obj, keys) {
  return keys.reduce((node, key) => (node && typeof node === 'object' ? node[key] : undefined), obj);
}

function setPath(obj, keys, value) {
  const [key, ...restKeys] = keys;
  if (restKeys.length === 0) return { ...obj, [key]: value };
  const child = obj[key];
  const next = child && typeof child === 'object' && !Array.isArray(child) ? child : {};
  return { ...obj, [key]: setPath(next, restKeys, value) };
}

export function parseToolArgs(argv, inputSchema = {}, base = {}) {
  let args = { ...base };
  const repeated = new Set();

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      throw new UsageError(`Unexpected argument "${token}". Parameters are passed as --name value.`);
    }
    let body = token.slice(2);
    let inline;
    const eq = body.indexOf('=');
    if (eq !== -1) {
      inline = body.slice(eq + 1);
      body = body.slice(0, eq);
    }

    const { keys, schema, negated, flag } = resolveFlag(inputSchema, body);
    const type = schemaType(schema);

    if (type === 'boolean' && inline === undefined) {
      // A bare --flag is true; an explicit next value is accepted too.
      const next = argv[i + 1];
      if (!negated && next !== undefined && /^(true|false|1|0|yes|no|on|off)$/i.test(next)) {
        args = setPath(args, keys, coerce(next, schema, flag));
        i++;
      } else {
        args = setPath(args, keys, !negated);
      }
      continue;
    }
    if (negated) throw new UsageError(`${flag.replace(/([^.-]+)$/, 'no-$1')} takes no value`);

    let raw = inline;
    if (raw === undefined) {
      if (i + 1 >= argv.length) throw new UsageError(`${flag} needs a value`);
      raw = argv[++i];
    }

    const value = coerce(raw, schema, flag);
    const id = keys.join('.');
    if (type === 'array' && !String(raw).trim().startsWith('[') && repeated.has(id)) {
      args = setPath(args, keys, [...getPath(args, keys), ...value]); // repeated flag accumulates
    } else {
      args = setPath(args, keys, value);
    }
    repeated.add(id);
  }

  const missing = (inputSchema.required || []).filter(name => args[name] === undefined);
  if (missing.length > 0) {
    throw new UsageError(`Missing required parameter(s): ${missing.map(name => `--${kebab(name)}`).join(', ')}`);
  }
  return args;
}

// Split global options (which may appear anywhere) from the rest. None of
// these may collide with a tool parameter name (update_batch_group takes
// `group`, which is why `tools --group` is parsed by that command instead).
const GLOBAL_WITH_VALUE = new Set(['--url', '--token', '--timeout', '--out-dir', '--args']);
const GLOBAL_FLAGS = new Set(['--help', '-h', '--quiet', '-q', '--compact', '--version', '-v']);

export function splitGlobals(argv) {
  const globals = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const eq = token.indexOf('=');
    const name = token.startsWith('--') && eq !== -1 ? token.slice(0, eq) : token;
    if (GLOBAL_WITH_VALUE.has(name)) {
      let value = eq !== -1 && token.startsWith('--') ? token.slice(eq + 1) : undefined;
      if (value === undefined) {
        if (i + 1 >= argv.length) throw new UsageError(`${name} needs a value`);
        value = argv[++i];
      }
      globals[camel(name.slice(2))] = value;
    } else if (GLOBAL_FLAGS.has(token)) {
      const key = { '-h': 'help', '-q': 'quiet', '-v': 'version' }[token] || camel(token.slice(2));
      globals[key] = true;
    } else {
      rest.push(token);
    }
  }
  return { globals, rest };
}

// One line per parameter for `genstudio describe` / `genstudio <tool> --help`.
// zod's .int() emits ±MAX_SAFE_INTEGER bounds, which say nothing to a reader.
const meaningfulBound = value => value !== undefined && Math.abs(value) < Number.MAX_SAFE_INTEGER;

// An object parameter with documented fields is listed field by field as
// dotted flags (--options.simplify-ratio), recursively.
export function describeParams(inputSchema = {}, prefix = []) {
  const properties = effectiveSchema(inputSchema).properties || {};
  const required = new Set(effectiveSchema(inputSchema).required || []);
  return Object.entries(properties).flatMap(([name, raw]) => {
    const schema = effectiveSchema(raw);
    let type = schemaType(schema);
    if (type === 'array') type = `${schemaType(schema.items)}[]`;
    const notes = [];
    if (required.has(name)) notes.push('required');
    if (schema.enum) notes.push(`one of: ${schema.enum.join(' | ')}`);
    else if (schema.items?.enum) notes.push(`each one of: ${schema.items.enum.join(' | ')}`);
    const min = meaningfulBound(schema.minimum) ? schema.minimum : undefined;
    const max = meaningfulBound(schema.maximum) ? schema.maximum : undefined;
    if (min !== undefined || max !== undefined) notes.push(`range: ${min ?? '…'}..${max ?? '…'}`);
    if (schema.default !== undefined) notes.push(`default: ${JSON.stringify(schema.default)}`);
    const path = [...prefix, name];
    const row = {
      flag: `--${path.map(kebab).join('.')}`,
      type,
      notes,
      description: raw.description || schema.description || ''
    };
    const children = type === 'object' && schema.properties ? describeParams(schema, path) : [];
    return [row, ...children];
  });
}
