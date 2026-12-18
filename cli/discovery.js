import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { checkAborted, createReader, StudioError, validateOptions } from './client.js'

const operation = 'connect'

function explicitOrigin(value) {
  try {
    if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) throw new Error()
    const url = new URL(value)
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error()
    return url.origin
  } catch {
    throw new StudioError('INVALID_ARGUMENT', operation)
  }
}

function validPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

function loopbackOrigin(port) {
  return `http://127.0.0.1:${port}`
}

function runtimeDirectories({ env, platform, cwd, home }) {
  const dirs = []
  if (env.GENSTUDIO_DATA_ROOT) dirs.push(env.GENSTUDIO_DATA_ROOT)
  dirs.push(cwd)
  let appData
  if (platform === 'win32') appData = env.APPDATA
  else if (platform === 'darwin') appData = path.join(home, 'Library', 'Application Support')
  else appData = env.XDG_CONFIG_HOME || path.join(home, '.config')
  if (appData) dirs.push(path.join(appData, '3DGenStudio'))
  return dirs
}

function* candidates({ baseUrl }, context) {
  const { env, readRuntime } = context
  if (baseUrl !== undefined) {
    yield explicitOrigin(baseUrl)
    return
  }
  if (env.GENSTUDIO_URL) {
    yield explicitOrigin(env.GENSTUDIO_URL)
    return
  }
  if (env.PORT) {
    const port = /^\d+$/.test(env.PORT) ? Number(env.PORT) : NaN
    if (!validPort(port)) throw new StudioError('INVALID_ARGUMENT', operation)
    yield loopbackOrigin(port)
    return
  }
  for (const dir of runtimeDirectories(context)) {
    try {
      const info = JSON.parse(readRuntime(path.join(dir, 'data', 'runtime.json')))
      if (validPort(info?.port)) yield loopbackOrigin(info.port)
    } catch {
      // The runtime file can be absent, unreadable or stale.
    }
  }
  yield loopbackOrigin(3001)
}

const defaultContext = () => ({
  env: process.env,
  platform: process.platform,
  cwd: process.cwd(),
  home: homedir(),
  readRuntime: file => readFileSync(file, 'utf8'),
  probe: (origin, options) => createReader(origin)('/api/health', options),
})

export async function discover(options = {}, context = defaultContext()) {
  validateOptions(options, operation)
  const { signal } = options
  checkAborted(signal, operation)
  const seen = new Set()
  let lastFailure
  for (const origin of candidates(options, context)) {
    checkAborted(signal, operation)
    if (seen.has(origin)) continue
    seen.add(origin)
    try {
      const health = await context.probe(origin, { signal })
      checkAborted(signal, operation)
      if (health?.ok !== true || typeof health.mode !== 'string' || typeof health.version !== 'string') {
        throw new StudioError('INVALID_RESPONSE', operation)
      }
      return { origin, mode: health.mode, version: health.version }
    } catch (error) {
      checkAborted(signal, operation)
      if (error.code === 'ACCESS_DENIED' || error.code === 'ABORTED') throw error
      lastFailure = error
    }
  }
  throw lastFailure
}
