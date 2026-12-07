// Server-side MikkTSpace tangents for the GLBs the backend writes normal maps
// into: the Bake stage and /api/meshes/apply-maps (applyBakedMapsToGlb), and the
// PBR stage (applyPbrFromAlbedoToGlb). The browser adds them in exportGlb; this
// is the same code (src/utils/glbTangents.js) for the files that never pass
// through a browser. Why tangents at all: see that file's header.
//
// The wasm generator is loaded once, here, at module load — so the writers can
// stay synchronous (pbr.js runs on a worker thread and is called inline by its
// tests) instead of every caller learning to await.
import { Buffer } from 'node:buffer';
import { addTangentsToGlbWith, loadTangentGenerator } from '../src/utils/glbTangents.js';

const generator = await loadTangentGenerator();

// Returns { buffer, primitives, splitVertices, skipped } with `buffer` a Node
// Buffer. Never throws: a GLB that cannot take tangents goes out as it came,
// still a valid file, only shaded with the viewer's own frame.
export function addMissingTangents(glbBuffer) {
  try {
    const result = addTangentsToGlbWith(generator, glbBuffer);
    return { ...result, buffer: result.primitives ? Buffer.from(result.buffer.buffer, result.buffer.byteOffset, result.buffer.byteLength) : glbBuffer };
  } catch (error) {
    console.warn('Could not add tangents to the GLB; writing it without them.', error);
    return { buffer: glbBuffer, primitives: 0, splitVertices: 0, skipped: [String(error?.message || error)] };
  }
}
