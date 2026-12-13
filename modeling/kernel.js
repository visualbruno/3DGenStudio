// The geometry kernel: manifold-3d (WASM), loaded once per process.
//
// Manifold objects live on the WASM heap and are NOT garbage collected - every
// Manifold / CrossSection / Mesh must be delete()d or the heap grows with each
// compile. An Arena records every object a compile creates and frees them all
// at the end, so op code can chain calls freely (a.translate().rotate()...)
// without tracking each intermediate.
import Module from 'manifold-3d';

let wasmPromise = null;

/** The initialised manifold module (cached). */
export function loadKernel() {
  if (!wasmPromise) {
    wasmPromise = Module().then((wasm) => {
      wasm.setup();
      return wasm;
    }).catch((err) => {
      wasmPromise = null;
      throw err;
    });
  }
  return wasmPromise;
}

const WRAPPED = Symbol('arenaWrapped');

/**
 * Records WASM objects for one compile. `wrap(wasm)` returns proxies of the
 * Manifold / CrossSection classes whose constructors, static constructors and
 * methods all register their results.
 */
export class Arena {
  constructor() {
    // A Set: a JS-level method may call another patched method internally and
    // hand back the same object, which must be freed once.
    this.objects = new Set();
  }

  track(value) {
    if (value && typeof value === 'object') {
      if (typeof value.delete === 'function') this.objects.add(value);
      else if (Array.isArray(value)) value.forEach(v => this.track(v));
    }
    return value;
  }

  free() {
    for (const obj of this.objects) {
      try { obj.delete(); } catch { /* already freed */ }
    }
    this.objects.clear();
  }
}

/** Patch a class's prototype once so every method result is tracked by the current arena. */
let currentArena = null;

function patchClass(cls) {
  if (!cls || cls[WRAPPED]) return;
  cls[WRAPPED] = true;
  const proto = cls.prototype;
  for (const name of Object.getOwnPropertyNames(proto)) {
    if (name === 'constructor' || name === 'delete' || name.startsWith('_')) continue;
    const desc = Object.getOwnPropertyDescriptor(proto, name);
    if (!desc || typeof desc.value !== 'function') continue;
    const original = desc.value;
    proto[name] = function patched(...args) {
      const out = original.apply(this, args);
      if (currentArena) currentArena.track(out);
      return out;
    };
  }
  for (const name of Object.getOwnPropertyNames(cls)) {
    if (['length', 'name', 'prototype', 'arguments', 'caller'].includes(name) || name.startsWith('_')) continue;
    const desc = Object.getOwnPropertyDescriptor(cls, name);
    if (!desc || typeof desc.value !== 'function') continue;
    const original = desc.value;
    cls[name] = function patchedStatic(...args) {
      const out = original.apply(this, args);
      if (currentArena) currentArena.track(out);
      return out;
    };
  }
}

/**
 * Run `fn(kernel)` with a fresh arena; every WASM object created inside is
 * freed afterwards. `fn` must copy whatever it needs (meshes as typed arrays)
 * before it returns. Not re-entrant: compiles run one at a time per process.
 */
let chain = Promise.resolve();
export function withKernel(fn) {
  const run = chain.then(async () => {
    const wasm = await loadKernel();
    patchClass(wasm.Manifold);
    patchClass(wasm.CrossSection);
    const arena = new Arena();
    currentArena = arena;
    try {
      const kernel = {
        wasm,
        Manifold: wasm.Manifold,
        CrossSection: wasm.CrossSection,
        Mesh: wasm.Mesh,
        triangulate: wasm.triangulate,
        track: v => arena.track(v),
        newManifold: (mesh) => arena.track(new wasm.Manifold(mesh)),
        newCrossSection: (contours) => arena.track(new wasm.CrossSection(contours))
      };
      return await fn(kernel);
    } finally {
      currentArena = null;
      arena.free();
    }
  });
  chain = run.catch(() => {});
  return run;
}
