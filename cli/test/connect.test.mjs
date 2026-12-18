import assert from 'node:assert/strict'
import { test } from 'node:test'
import path from 'node:path'
import { Studio, StudioError } from '../studio.js'
import { discover } from '../discovery.js'
import { createReader } from '../client.js'
import { fixture, json } from './fixture.mjs'

const health = { ok: true, mode: 'desktop', version: '' }
const sentinel = 'private-record-sentinel'
function context(overrides = {}) {
  return {
    env: {}, platform: 'linux', cwd: '/cwd', home: '/home',
    readRuntime: () => { throw new Error('absent') },
    probe: async () => health,
    ...overrides,
  }
}

test('explicit connect accepts the empty version fallback', async t => {
  const { origin, requests } = await fixture(t, (_, res) => json(res, health))
  const studio = await Studio.connect({ baseUrl: `${origin}/` })
  assert.deepEqual([studio.origin, studio.mode, studio.version], [origin, 'desktop', ''])
  assert.deepEqual(requests, ['GET /api/health'])
})

test('invalid options and signals are rejected before discovery or HTTP requests', async t => {
  const { origin, requests } = await fixture(t, (_, res) => json(res, health))
  const invalidOptions = [null, true, 123, [], 'invalid', { signal: null }, { signal: {} }, { signal: 'invalid' }]
  let runtimeReads = 0
  let probes = 0
  const ctx = context({
    readRuntime: () => { runtimeReads++; return JSON.stringify({ port: 4100 }) },
    probe: async () => { probes++; return health },
  })
  for (const options of invalidOptions) {
    await assert.rejects(Studio.connect(options), { name: 'StudioError', code: 'INVALID_ARGUMENT' })
    await assert.rejects(discover(options, ctx), { code: 'INVALID_ARGUMENT', operation: 'connect' })
    await assert.rejects(createReader(origin)('/api/health', options), {
      code: 'INVALID_ARGUMENT', operation: 'GET /api/health',
    })
  }
  assert.equal(runtimeReads, 0)
  assert.equal(probes, 0)
  assert.deepEqual(requests, [])
})

test('explicit target and environment URL override PORT and never fall back', async () => {
  const explicitOrigin = 'http://127.0.0.1:4001'
  const env = { GENSTUDIO_URL: 'http://127.0.0.1:4002', PORT: '4003' }
  const probes = []
  const ctx = context({ env, probe: async origin => {
    probes.push(origin)
    throw new StudioError('UNREACHABLE', 'connect')
  } })
  await assert.rejects(discover({ baseUrl: explicitOrigin }, ctx), { code: 'UNREACHABLE' })
  assert.deepEqual(probes, [explicitOrigin])
  probes.length = 0
  await assert.rejects(discover({}, ctx), { code: 'UNREACHABLE' })
  assert.deepEqual(probes, [env.GENSTUDIO_URL])
  probes.length = 0
  await assert.rejects(discover({}, { ...ctx, env: { PORT: '4003' } }), { code: 'UNREACHABLE' })
  assert.deepEqual(probes, ['http://127.0.0.1:4003'])
})

test('discovery skips malformed, unsafe and duplicate ports and stale HTML', async t => {
  const { origin } = await fixture(t, (_, res) => res.end('<html>other app</html>'))
  const probes = []
  const records = [JSON.stringify({ port: 4100, origin: 'https://remote.example' }), '{bad', JSON.stringify({ port: 4100 })]
  const found = await discover({}, context({
    env: { GENSTUDIO_DATA_ROOT: '/root' },
    readRuntime: () => records.shift(),
    probe: async candidate => {
      probes.push(candidate)
      if (candidate.endsWith(':4100')) await Studio.connect({ baseUrl: origin })
      return health
    },
  }))
  assert.deepEqual(probes, ['http://127.0.0.1:4100', 'http://127.0.0.1:3001'])
  assert.equal(found.origin, 'http://127.0.0.1:3001')
  for (const port of [0, -1, 65536, 4.5, '4100', null]) {
    const result = await discover({}, context({ readRuntime: () => JSON.stringify({ port }) }))
    assert.equal(result.origin, 'http://127.0.0.1:3001')
  }
})

for (const [platform, env, appDir] of [
  ['win32', { APPDATA: 'C:/appdata' }, 'C:/appdata/3DGenStudio'],
  ['darwin', {}, '/home/Library/Application Support/3DGenStudio'],
  ['linux', { XDG_CONFIG_HOME: '/config' }, '/config/3DGenStudio'],
  ['linux', {}, '/home/.config/3DGenStudio'],
]) {
  test(`runtime discovery paths for ${platform} ${appDir}`, async () => {
    const paths = []
    const found = await discover({}, context({ platform, env: { ...env, GENSTUDIO_DATA_ROOT: '/root' },
      readRuntime: file => {
        paths.push(file)
        if (paths.length < 3) throw new Error('missing')
        return JSON.stringify({ port: 4101 })
      },
    }))
    assert.deepEqual(paths, ['/root', '/cwd', appDir].map(dir => path.join(dir, 'data', 'runtime.json')))
    assert.equal(found.origin, 'http://127.0.0.1:4101')
  })
}

test('denial and caller cancellation stop implicit discovery', async t => {
  const { origin, requests } = await fixture(t, (_, res) => json(res, { secret: sentinel }, 403))
  let fallbackCalls = 0
  const ctx = context({ readRuntime: () => JSON.stringify({ port: Number(new URL(origin).port) }),
    probe: async (candidate, options) => {
      if (candidate !== origin) fallbackCalls++
      return Studio.connect({ baseUrl: candidate, ...options })
    },
  })
  await assert.rejects(discover({}, ctx), { code: 'ACCESS_DENIED', status: 403 })
  assert.equal(fallbackCalls, 0)
  assert.equal(requests.length, 1)
  let cancelledCalls = 0
  await assert.rejects(discover({ signal: AbortSignal.abort() }, {
    ...ctx, probe: async () => { cancelledCalls++; return health },
  }), { code: 'ABORTED' })
  assert.equal(cancelledCalls, 0)
})

for (const [status, code] of [[401, 'ACCESS_DENIED'], [403, 'ACCESS_DENIED'], [404, 'NOT_FOUND'], [500, 'HTTP_ERROR']]) {
  test(`HTTP ${status} has safe structured error`, async t => {
    const { origin } = await fixture(t, (_, res) => json(res, { data: sentinel }, status))
    await assert.rejects(Studio.connect({ baseUrl: origin }), error => {
      assert.ok(error instanceof StudioError)
      assert.equal(error.code, code)
      assert.equal(error.status, status)
      assert.equal(typeof error.operation, 'string')
      assert.ok(!String(error).includes(sentinel))
      return true
    })
  })
}

test('invalid explicit URL and explicit HTML never trigger discovery', async t => {
  const { origin } = await fixture(t, (_, res) => res.end(`<html>${sentinel}</html>`))
  await assert.rejects(Studio.connect({ baseUrl: 'invalid' }), { code: 'INVALID_ARGUMENT' })
  await assert.rejects(Studio.connect({ baseUrl: origin }), error => {
    assert.equal(error.code, 'INVALID_RESPONSE')
    assert.ok(!String(error).includes(sentinel))
    return true
  })
})

test('redirects are never followed', async t => {
  const { origin, requests } = await fixture(t, (_, res) => {
    res.writeHead(302, { Location: '/other' }); res.end()
  })
  await assert.rejects(Studio.connect({ baseUrl: origin }), { code: 'HTTP_ERROR', status: 302 })
  assert.deepEqual(requests, ['GET /api/health'])
})

test('response-body timeout and caller cancellation terminate requests', async t => {
  const { origin } = await fixture(t, (_, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{')
  })
  const controller = new AbortController()
  const pending = Studio.connect({ baseUrl: origin, signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, { code: 'ABORTED' })
  await assert.rejects(Studio.connect({ baseUrl: origin }), { code: 'TIMEOUT' })
})

test('connection refusal returns UNREACHABLE', async t => {
  const { createServer } = await import('node:net')
  const { once } = await import('node:events')
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  await new Promise(resolve => server.close(resolve))
  await assert.rejects(Studio.connect({ baseUrl: origin }), { code: 'UNREACHABLE' })
})

test('caller abort during an implicit probe prevents fallback', async t => {
  const controller = new AbortController()
  const { origin, requests } = await fixture(t, () => controller.abort())
  const candidates = []
  await assert.rejects(discover({ signal: controller.signal }, context({
    readRuntime: () => JSON.stringify({ port: Number(new URL(origin).port) }),
    probe: (candidate, options) => {
      candidates.push(candidate)
      return Studio.connect({ baseUrl: candidate, ...options })
    },
  })), { code: 'ABORTED' })
  assert.deepEqual(requests, ['GET /api/health'])
  assert.deepEqual(candidates, [origin])
})

test('invalid health shapes are rejected and exhausted discovery retains the last failure', async () => {
  for (const health of [{ ok: false, mode: 'desktop', version: '' }, { ok: true }, { ok: true, mode: 1, version: '' }]) {
    await assert.rejects(discover({}, context({ probe: async () => health })), { code: 'INVALID_RESPONSE' })
  }
  const last = new StudioError('NOT_FOUND', 'connect', 404)
  await assert.rejects(discover({}, context({
    readRuntime: () => JSON.stringify({ port: 4100 }),
    probe: async candidate => {
      throw candidate.endsWith(':3001') ? last : new StudioError('UNREACHABLE', 'connect')
    },
  })), error => error === last)
})

test('caller cancellation works without AbortSignal.any', async t => {
  const originalAny = AbortSignal.any
  AbortSignal.any = undefined
  t.after(() => { AbortSignal.any = originalAny })
  const controller = new AbortController()
  const { origin } = await fixture(t, () => controller.abort())
  await assert.rejects(Studio.connect({ baseUrl: origin, signal: controller.signal }), { code: 'ABORTED' })
})
