// node --test cli/args.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseToolArgs, splitGlobals, describeParams, coerce, UsageError } from './args.js';

// Shapes as zod-to-json-schema emits them for the MCP tools.
const schema = {
  type: 'object',
  properties: {
    projectId: { type: 'integer' },
    prompt: { type: 'string' },
    ratio: { type: 'number', minimum: 0, maximum: 1, default: 0.5 },
    preserveUvs: { type: 'boolean' },
    preset: { type: 'string', enum: ['graph', 'kanban'] },
    assetIds: { type: 'array', items: { type: 'integer' } },
    tags: { type: 'array', items: { type: 'string' } },
    metadata: { type: 'object', additionalProperties: {} },
    nodeId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    group: { anyOf: [{ type: 'integer' }, { type: 'string' }] }
  },
  required: ['projectId']
};

test('kebab, camel and snake flags map to the schema property', () => {
  assert.deepEqual(parseToolArgs(['--project-id', '3'], schema), { projectId: 3 });
  assert.deepEqual(parseToolArgs(['--projectId=3'], schema), { projectId: 3 });
  assert.deepEqual(parseToolArgs(['--project_id', '3'], schema), { projectId: 3 });
});

test('values are coerced to the schema type', () => {
  const args = parseToolArgs(['--project-id', '3', '--ratio', '0.25', '--prompt', 'a red robot, smiling'], schema);
  assert.deepEqual(args, { projectId: 3, ratio: 0.25, prompt: 'a red robot, smiling' });
});

test('booleans: bare flag, --no-flag, explicit value', () => {
  assert.equal(parseToolArgs(['--project-id', '1', '--preserve-uvs'], schema).preserveUvs, true);
  assert.equal(parseToolArgs(['--project-id', '1', '--no-preserve-uvs'], schema).preserveUvs, false);
  assert.equal(parseToolArgs(['--project-id', '1', '--preserve-uvs', 'false'], schema).preserveUvs, false);
  assert.equal(parseToolArgs(['--project-id', '1', '--preserve-uvs=no'], schema).preserveUvs, false);
});

test('number arrays split on commas; string arrays only by repeating the flag', () => {
  assert.deepEqual(parseToolArgs(['--project-id', '1', '--asset-ids', '4,5,6'], schema).assetIds, [4, 5, 6]);
  assert.deepEqual(parseToolArgs(['--project-id', '1', '--asset-ids', '4', '--asset-ids', '5'], schema).assetIds, [4, 5]);
  assert.deepEqual(parseToolArgs(['--project-id', '1', '--tags', 'hero, red', '--tags', 'prop'], schema).tags, ['hero, red', 'prop']);
  assert.deepEqual(parseToolArgs(['--project-id', '1', '--tags', '["a","b"]'], schema).tags, ['a', 'b']);
});

test('objects as JSON, nullable as null, unions as JSON-or-string', () => {
  const args = parseToolArgs(
    ['--project-id', '1', '--metadata', '{"k":1}', '--node-id', 'null', '--group', '2'],
    schema
  );
  assert.deepEqual(args, { projectId: 1, metadata: { k: 1 }, nodeId: null, group: 2 });
  assert.equal(parseToolArgs(['--project-id', '1', '--group', 'hero row'], schema).group, 'hero row');
  assert.equal(parseToolArgs(['--project-id', '1', '--node-id', 'n12'], schema).nodeId, 'n12');
});

test('flags override --args; required is checked after the merge', () => {
  assert.deepEqual(parseToolArgs(['--ratio', '0.1'], schema, { projectId: 9, ratio: 0.9 }), { projectId: 9, ratio: 0.1 });
  assert.throws(() => parseToolArgs([], schema), /Missing required parameter\(s\): --project-id/);
});

test('usage errors name the problem', () => {
  assert.throws(() => parseToolArgs(['--project-id', 'x'], schema), UsageError);
  assert.throws(() => parseToolArgs(['--project-id', '1.5'], schema), /integer/);
  assert.throws(() => parseToolArgs(['--project-id', '1', '--preset', 'tree'], schema), /one of: graph, kanban/);
  assert.throws(() => parseToolArgs(['--project-id', '1', '--colour', 'red'], schema), /Unknown parameter --colour/);
  assert.throws(() => parseToolArgs(['--project-id'], schema), /needs a value/);
  assert.throws(() => parseToolArgs(['3'], schema), /Unexpected argument/);
  assert.throws(() => parseToolArgs(['--project-id', '1', '--metadata', '[1]'], schema), /JSON object/);
});

test('negative numbers are values, not flags', () => {
  assert.equal(coerce('-2.5', { type: 'number' }, '--x'), -2.5);
  const offset = { type: 'object', properties: { y: { type: 'number' } } };
  assert.deepEqual(parseToolArgs(['--y', '-1'], offset), { y: -1 });
});

test('global options are pulled out from anywhere', () => {
  const { globals, rest } = splitGlobals(['generate_image', '--url', 'http://x:1', '--prompt', 'p', '-q', '--timeout=5', '--compact']);
  assert.deepEqual(globals, { url: 'http://x:1', quiet: true, timeout: '5', compact: true });
  assert.deepEqual(rest, ['generate_image', '--prompt', 'p']);
  // --group belongs to update_batch_group's schema, never to the CLI.
  assert.deepEqual(splitGlobals(['update_batch_group', '--group', '2']).rest, ['update_batch_group', '--group', '2']);
});

test('describeParams lists type, required, enum, range and default', () => {
  const rows = describeParams(schema);
  const ratio = rows.find(r => r.flag === '--ratio');
  assert.equal(ratio.type, 'number');
  assert.deepEqual(ratio.notes, ['range: 0..1', 'default: 0.5']);
  assert.deepEqual(rows.find(r => r.flag === '--project-id').notes, ['required']);
  assert.equal(rows.find(r => r.flag === '--asset-ids').type, 'integer[]');
  assert.equal(rows.find(r => r.flag === '--node-id').type, 'string');
});

const nested = {
  type: 'object',
  properties: {
    assetId: { type: 'integer', minimum: -9007199254740991, maximum: 9007199254740991 },
    options: {
      type: 'object',
      default: {},
      properties: {
        simplify_ratio: { type: 'number', minimum: 0.01, maximum: 1 },
        allow_seam_breaking: { type: 'boolean' },
        lod: { type: 'object', properties: { levels: { type: 'integer' } } }
      }
    }
  },
  required: ['assetId']
};

test('dotted flags set nested object fields, kebab or snake', () => {
  const args = parseToolArgs(
    ['--asset-id', '7', '--options.simplify-ratio', '0.3', '--options.allow_seam_breaking', '--options.lod.levels=4'],
    nested
  );
  assert.deepEqual(args, { assetId: 7, options: { simplify_ratio: 0.3, allow_seam_breaking: true, lod: { levels: 4 } } });
  assert.equal(parseToolArgs(['--asset-id', '7', '--options.no-allow-seam-breaking'], nested).options.allow_seam_breaking, false);
});

test('dotted flags merge into --args without mutating it', () => {
  const base = { assetId: 7, options: { simplify_ratio: 0.9, allow_seam_breaking: true } };
  const args = parseToolArgs(['--options.simplify-ratio', '0.2'], nested, base);
  assert.deepEqual(args.options, { simplify_ratio: 0.2, allow_seam_breaking: true });
  assert.equal(base.options.simplify_ratio, 0.9);
});

test('an unknown nested field lists that object\'s fields', () => {
  assert.throws(
    () => parseToolArgs(['--asset-id', '7', '--options.ratio', '0.3'], nested),
    /--options takes: --options\.simplify-ratio, --options\.allow-seam-breaking, --options\.lod/
  );
});

test('help lists nested fields and drops the ±2^53 integer bounds', () => {
  const rows = describeParams(nested);
  assert.deepEqual(rows.map(r => r.flag), ['--asset-id', '--options', '--options.simplify-ratio', '--options.allow-seam-breaking', '--options.lod', '--options.lod.levels']);
  assert.deepEqual(rows[0].notes, ['required']); // no 'range: -9007199254740991..'
  assert.deepEqual(rows[2].notes, ['range: 0.01..1']);
});
