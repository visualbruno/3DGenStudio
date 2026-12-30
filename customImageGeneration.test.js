import assert from 'node:assert/strict';
import test from 'node:test';
import { generateCustomImage } from './customImageGeneration.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const options = {
  url: 'https://images.example/v1/images/generations',
  headers: { 'X-Route': 'preview' },
  body: { model: 'custom', prompt: '{{prompt}}', inputs: ['{prompt}', 3] },
  prompt: '  A "quote"\n$& {prompt}  '
};

test('posts once to the exact endpoint and expands both prompt spellings literally', async () => {
  const calls = [];
  const image = await generateCustomImage(options, async (url, init) => {
    calls.push({ url, init });
    return Response.json({ data: [{ b64_json: png }], created: 123 });
  });
  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(url, options.url);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers['X-Route'], 'preview');
  assert.deepEqual(JSON.parse(init.body), { model: 'custom', prompt: options.prompt, inputs: [options.prompt, 3] });
  assert.equal(options.body.prompt, '{{prompt}}');
  assert.equal(image.mimeType, 'image/png');
  assert.equal(image.metadata.created, 123);
  assert.deepEqual(image.bytes, Buffer.from(png, 'base64'));
});

test('recognizes raw bytes instead of assuming all providers return PNG', async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
  const response = new Response(jpeg, { headers: { 'Content-Type': 'image/jpeg' } });
  const image = await generateCustomImage(options, async () => response);
  assert.equal(image.mimeType, 'image/jpeg');
  assert.deepEqual(image.bytes, jpeg);
});

test('rejects URL-only results, invalid bytes and HTTP errors without making a second request', async () => {
  for (const [response, reason] of [
    [Response.json({ data: [{ url: 'https://files.example/image' }] }), /inline image/],
    [Response.json({ data: [{ b64_json: 'bm90IGFuIGltYWdl' }] }), /supported/],
    [new Response('unexpected', { status: 502 }), /HTTP 502/]
  ]) {
    let requests = 0;
    await assert.rejects(generateCustomImage(options, async () => {
      requests++;
      return response;
    }), reason);
    assert.equal(requests, 1);
  }
});
