const messages = {
  ACCESS_DENIED: 'Studio denied the request',
  NOT_FOUND: 'The requested resource was not found',
  HTTP_ERROR: 'Studio returned an unsuccessful HTTP status',
  INVALID_ARGUMENT: 'An invalid argument was supplied',
  INVALID_RESPONSE: 'Studio returned an unexpected response',
  TIMEOUT: 'The Studio request timed out',
  UNREACHABLE: 'Could not reach Studio',
  ABORTED: 'The Studio request was cancelled',
}

export class StudioError extends Error {
  constructor(code, operation, status) {
    super(messages[code] ?? 'The Studio operation failed')
    this.name = 'StudioError'
    this.code = code
    this.operation = operation
    if (status !== undefined) this.status = status
  }
}

export function checkAborted(signal, operation) {
  if (signal?.aborted) throw new StudioError('ABORTED', operation)
}

export function validateOptions(options, operation) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new StudioError('INVALID_ARGUMENT', operation)
  }
  if (options.signal !== undefined && !(options.signal instanceof AbortSignal)) {
    throw new StudioError('INVALID_ARGUMENT', operation)
  }
}

export function createReader(origin) {
  return async function get(path, options = {}) {
    const operation = `GET ${path.split('?')[0]}`
    validateOptions(options, operation)
    const { signal } = options
    checkAborted(signal, operation)
    const controller = new AbortController()
    const requestSignal = controller.signal
    const cancel = () => controller.abort()
    signal?.addEventListener('abort', cancel, { once: true })
    let timedOut = false
    const timeout = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, 5000)
    try {
      const response = await fetch(`${origin}${path}`, { signal: requestSignal, redirect: 'manual' })
      if (!response.ok) {
        // Cancel rather than reading potentially sensitive error records.
        void response.body?.cancel().catch(() => {})
        const { status } = response
        const code = status === 401 || status === 403 ? 'ACCESS_DENIED'
          : status === 404 ? 'NOT_FOUND' : 'HTTP_ERROR'
        throw new StudioError(code, operation, status)
      }
      try {
        return await response.json()
      } catch (error) {
        if (requestSignal.aborted) throw error
        if (error instanceof SyntaxError) throw new StudioError('INVALID_RESPONSE', operation)
        throw error
      }
    } catch (error) {
      if (error instanceof StudioError) throw error
      checkAborted(signal, operation)
      if (timedOut) throw new StudioError('TIMEOUT', operation)
      throw new StudioError('UNREACHABLE', operation)
    } finally {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', cancel)
    }
  }
}
