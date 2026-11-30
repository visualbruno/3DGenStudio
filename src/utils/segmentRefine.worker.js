// Boundary refinement off the main thread (see segmentRefine.js). The surface
// is built once per analysis and kept here; each refine request sends only the
// label array. Messages:
//   { type: 'surface', token, positions, index, convexEta }  -> { type: 'surface', token }
//   { type: 'refine', id, token, labels, rings }              -> { type: 'refined', id, labels }
//   any failure                                               -> { type: 'error', id|token, message }
import { buildSegmentSurface, refineSegmentBoundaries } from './segmentRefine'

let surface = null
let surfaceToken = null

self.onmessage = (event) => {
  const msg = event.data || {}
  try {
    if (msg.type === 'surface') {
      surface = buildSegmentSurface(msg.positions, msg.index, { convexEta: msg.convexEta })
      surfaceToken = msg.token
      self.postMessage({ type: 'surface', token: msg.token })
    } else if (msg.type === 'refine') {
      if (!surface || surfaceToken !== msg.token) {
        self.postMessage({ type: 'error', id: msg.id, message: 'stale surface' })
        return
      }
      const labels = refineSegmentBoundaries(surface, msg.labels, { rings: msg.rings })
      self.postMessage({ type: 'refined', id: msg.id, labels }, [labels.buffer])
    } else if (msg.type === 'drop') {
      surface = null
      surfaceToken = null
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: msg.id ?? msg.token, message: err?.message || String(err) })
  }
}
