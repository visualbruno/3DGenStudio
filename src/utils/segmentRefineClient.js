// Main-thread handle on segmentRefine.worker.js. Falls back to running the
// same code inline when Workers are unavailable, so callers never branch.
import { buildSegmentSurface, refineSegmentBoundaries } from './segmentRefine'

export function createSegmentRefiner() {
  let worker = null
  try {
    worker = new Worker(new URL('./segmentRefine.worker.js', import.meta.url), { type: 'module' })
  } catch {
    worker = null
  }

  let nextId = 1
  const pending = new Map()           // id/token -> { resolve, reject }
  let inlineSurface = null
  let inlineToken = null

  if (worker) {
    worker.onmessage = (event) => {
      const msg = event.data || {}
      const key = msg.type === 'surface' ? msg.token : msg.id
      const waiter = pending.get(key)
      if (!waiter) return
      pending.delete(key)
      if (msg.type === 'error') waiter.reject(new Error(msg.message))
      else waiter.resolve(msg.type === 'refined' ? msg.labels : msg.token)
    }
    worker.onerror = (event) => {
      for (const waiter of pending.values()) waiter.reject(new Error(event.message || 'Refinement worker failed'))
      pending.clear()
    }
  }

  return {
    /**
     * Build the surface for a geometry. The arrays are COPIED before they are
     * transferred: handing over the geometry's own buffers would detach them
     * from the mesh on screen.
     */
    setSurface(positions, index, { convexEta = 0.12 } = {}) {
      const token = `s${nextId++}`
      if (!worker) {
        inlineSurface = buildSegmentSurface(positions, index, { convexEta })
        inlineToken = token
        return Promise.resolve(token)
      }
      const p = new Float32Array(positions)
      const i = index instanceof Uint32Array ? new Uint32Array(index) : Uint32Array.from(index)
      return new Promise((resolve, reject) => {
        pending.set(token, { resolve, reject })
        worker.postMessage({ type: 'surface', token, positions: p, index: i, convexEta }, [p.buffer, i.buffer])
      })
    },

    /** Refined copy of `labels` (which is left untouched). */
    refine(token, labels, rings) {
      if (!worker) {
        if (token !== inlineToken) return Promise.reject(new Error('stale surface'))
        return Promise.resolve(refineSegmentBoundaries(inlineSurface, labels, { rings }))
      }
      const id = nextId++
      const copy = Int32Array.from(labels)
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        worker.postMessage({ type: 'refine', id, token, labels: copy, rings }, [copy.buffer])
      })
    },

    dispose() {
      for (const waiter of pending.values()) waiter.reject(new Error('disposed'))
      pending.clear()
      worker?.terminate()
      worker = null
      inlineSurface = null
    },
  }
}
