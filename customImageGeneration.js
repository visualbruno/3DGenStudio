import { Buffer } from 'node:buffer';

function fillPrompt(value, prompt) {
  // Support the Settings example and the single braces used by other templates.
  if (typeof value === 'string') return value.replace(/\{\{prompt\}\}|\{prompt\}/g, () => prompt);
  if (Array.isArray(value)) return value.map(item => fillPrompt(item, prompt));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fillPrompt(item, prompt)]));
  }
  return value;
}

function imageType(bytes) {
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  throw new Error('Custom API did not return a supported PNG, JPEG or WebP image');
}

export async function generateCustomImage({ url, headers, body, prompt }, send = fetch) {
  let response;
  try {
    response = await send(url, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(fillPrompt(body, prompt))
    });
  } catch {
    throw new Error('Custom image request failed. Check the provider for a completed job before retrying.');
  }
  if (!response.ok) throw new Error(`Custom image API returned HTTP ${response.status}`);

  let bytes;
  let metadata = {};
  if (response.headers.get('content-type')?.startsWith('image/')) {
    bytes = Buffer.from(await response.arrayBuffer());
  } else {
    const result = await response.json().catch(() => null);
    const data = result?.data?.[0]?.b64_json;
    if (typeof data !== 'string' || !data) {
      throw new Error('Expected inline image data. Configure the custom API to return b64_json or image bytes.');
    }
    bytes = Buffer.from(data, 'base64');
    metadata = { model: result.model, created: result.created, usage: result.usage };
  }
  return { bytes, mimeType: imageType(bytes), metadata };
}
