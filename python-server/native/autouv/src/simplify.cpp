// Simplification for Auto Retopo's "Hard surface" style (autoretopo/remesh.py,
// decimate_meshopt): meshoptimizer's simplifier, vendored at v1.3 under
// third_party/meshoptimizer (MIT). It keeps a subset of the input vertices --
// it never moves one -- and on hard-surface AI meshes that is what gives the
// hand-made look: a flat panel becomes a few long triangles and box edges stay
// where they were. Measured on a tractor (asset 352) at 10k faces: the largest
// triangle 129x the median face area (quadric decimation with optimal
// placement: 22x) for the same accuracy.
//
// The per-vertex lock is what per-part / per-region detail is built on: lock
// everything outside one region and the simplifier only removes faces there.

#include "kernels.hpp"

#include "../third_party/meshoptimizer/meshoptimizer.h"

#include <vector>

using autouv::i64;

// Simplify (V: nv x 3 float32, F: nf x 3 uint32) to about target_faces
// triangles. `options` takes meshopt_Simplify* flags; `lock` (nv bytes, or
// null) marks vertices that must stay (meshopt_SimplifyVertex_Lock = 1).
// Writes the kept triangles (indices into V) to `out` (room for nf x 3), their
// count to *out_faces and the relative error reached to *out_error.
// Returns 0, or -1 on bad input.
AUTOUV_API int autouv_simplify(const float* V, i64 nv, const unsigned* F, i64 nf, i64 target_faces,
                               float target_error, unsigned options, const unsigned char* lock,
                               unsigned* out, i64* out_faces, float* out_error) {
  if (!V || !F || !out || nv <= 0 || nf <= 0 || target_faces < 0) return -1;
  for (i64 i = 0; i < nf * 3; ++i)
    if (F[i] >= static_cast<unsigned>(nv)) return -1;
  float err = 0.f;
  size_t n;
  if (lock) {
    n = meshopt_simplifyWithAttributes(out, F, static_cast<size_t>(nf * 3), V, static_cast<size_t>(nv),
                                       sizeof(float) * 3, nullptr, 0, nullptr, 0, lock,
                                       static_cast<size_t>(target_faces * 3), target_error, options, &err);
  } else {
    n = meshopt_simplify(out, F, static_cast<size_t>(nf * 3), V, static_cast<size_t>(nv), sizeof(float) * 3,
                         static_cast<size_t>(target_faces * 3), target_error, options, &err);
  }
  *out_faces = static_cast<i64>(n / 3);
  if (out_error) *out_error = err;
  return 0;
}
