// Shared declarations of the autouv_native kernels (see flatten.cpp).
#pragma once

#include <array>
#include <cstdint>
#include <vector>

#if defined(_WIN32)
#define AUTOUV_API extern "C" __declspec(dllexport)
#else
#define AUTOUV_API extern "C" __attribute__((visibility("default")))
#endif

namespace autouv {

using i64 = std::int64_t;

constexpr double kEps = 1e-12;           // metrics._EPS / param eps
constexpr double kCap = 50.0;            // param.distortion cap
constexpr double kOverlapWeight = 10.0;  // param.OVERLAP_WEIGHT
constexpr double kOverlapTol = 0.02;     // param.OVERLAP_TOL

// Bumped whenever a signature or a result layout changes; _native.py refuses a
// library whose ABI it does not know (a stale build left in python-server/bin).
constexpr int kAbiVersion = 10;

struct Mesh {
  const double* v;  // (nv, 3)
  i64 nv;
  const i64* f;     // (nf, 3)
  i64 nf;
  double vx(i64 i, int k) const { return v[3 * i + k]; }
  i64 fv(i64 t, int k) const { return f[3 * t + k]; }
};

enum Method { kAuto = 0, kLscm = 1, kArap = 2, kPlanar = 3 };

struct Candidate {
  int name = 0;  // Method of the layout (kLscm / kArap / kPlanar)
  std::vector<double> uv;
  double ad = 0, ar = 0, ov = 0;
  i64 flips = 0;
};

// param._flatten
bool flatten_best(const Mesh& m, int method, int arap_iters, Candidate& out);
// param._score's second key (the first is the flip count)
inline double candidate_score(const Candidate& c) { return c.ad + 2.0 * c.ar + kOverlapWeight * c.ov; }

}  // namespace autouv
