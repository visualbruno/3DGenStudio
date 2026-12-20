// autouv_native: the per-chart kernels of python-server/app/services/autouv in
// C++ (Eigen for the sparse solves), called from Python through ctypes
// (autouv/_native.py). Each function mirrors the Python routine named in its
// comment, step by step, so the two stay comparable: the Python code is the
// reference, and tools/parity in _native.py checks them against each other.
//
// Results agree with numpy/scipy to round-off, not bit for bit: Eigen's sparse
// LDLT is not SuperLU, and C++ sums in a different order than numpy's pairwise
// reductions. Build with floating-point contraction OFF (CMakeLists.txt) so at
// least every platform agrees with every other.
//
// Conventions: vertices (nv, 3) and uv (nv, 2) are row-major doubles, faces
// (nf, 3) row-major int64. Every exported function returns a status code
// (>= 0 success) and writes into caller-allocated buffers -- no allocation
// crosses the boundary.

#include "kernels.hpp"

#include <Eigen/Sparse>
#include <Eigen/SparseCholesky>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <limits>
#include <unordered_map>
#include <vector>

namespace autouv {

using SpMat = Eigen::SparseMatrix<double>;
using Trip = Eigen::Triplet<double>;

// ------------------------------------------------------------ metrics.py --

// metrics.triangle_frames: isometric 2D corners (corner 0 at the origin,
// corner 1 on +x) and the 3D area; a zero-length first edge gets area 0.
void triangle_frames(const Mesh& m, std::vector<std::array<double, 6>>& P,
                     std::vector<double>& area) {
  P.assign(m.nf, {0, 0, 0, 0, 0, 0});
  area.assign(m.nf, 0.0);
  for (i64 t = 0; t < m.nf; ++t) {
    const i64 a = m.fv(t, 0), b = m.fv(t, 1), c = m.fv(t, 2);
    double e1[3], e2[3];
    for (int k = 0; k < 3; ++k) {
      e1[k] = m.vx(b, k) - m.vx(a, k);
      e2[k] = m.vx(c, k) - m.vx(a, k);
    }
    const double len1 = std::sqrt(e1[0] * e1[0] + e1[1] * e1[1] + e1[2] * e1[2]);
    const double safe = len1 < kEps ? 1.0 : len1;
    double x[3] = {e1[0] / safe, e1[1] / safe, e1[2] / safe};
    const double proj = e2[0] * x[0] + e2[1] * x[1] + e2[2] * x[2];
    double perp[3] = {e2[0] - proj * x[0], e2[1] - proj * x[1], e2[2] - proj * x[2]};
    const double h = std::sqrt(perp[0] * perp[0] + perp[1] * perp[1] + perp[2] * perp[2]);
    P[t] = {0.0, 0.0, len1, 0.0, proj, h};
    area[t] = len1 < kEps ? 0.0 : 0.5 * len1 * h;
  }
}

// metrics.signed_uv_area
inline double signed_uv_area(const double* uv, const i64* f, i64 t) {
  const i64 a = f[3 * t], b = f[3 * t + 1], c = f[3 * t + 2];
  return 0.5 * ((uv[2 * b] - uv[2 * a]) * (uv[2 * c + 1] - uv[2 * a + 1]) -
                (uv[2 * c] - uv[2 * a]) * (uv[2 * b + 1] - uv[2 * a + 1]));
}

// param.count_flips: triangles on the minority side of the UV orientation.
i64 count_flips(const double* uv, const i64* f, i64 nf) {
  i64 pos = 0, neg = 0;
  for (i64 t = 0; t < nf; ++t) {
    const double s = signed_uv_area(uv, f, t);
    if (s > 0) ++pos;
    else if (s < 0) ++neg;
  }
  return std::min(pos, neg);
}

// param.distortion: area-weighted mean quasi-conformal angle distortion
// (capped) and the RMS deviation of the normalised area ratio.
void distortion(const Mesh& m, const double* uv, double& angle_d, double& area_d) {
  std::vector<std::array<double, 6>> P;
  std::vector<double> a3;
  triangle_frames(m, P, a3);
  double sum_a3 = 0, sum_qc = 0, sum_a2 = 0;
  std::vector<double> ka3, ka2;
  ka3.reserve(m.nf);
  ka2.reserve(m.nf);
  bool any_keep = false;
  for (i64 t = 0; t < m.nf; ++t) {
    if (!(a3[t] >= kEps)) continue;
    any_keep = true;
    const auto& p = P[t];
    // Pm columns: p1 - p0, p2 - p0 (p0 is the origin)
    const double pa = p[2], pb = p[4], pc = p[3], pd = p[5];  // [[pa pb],[pc pd]]
    const double det = pa * pd - pb * pc;
    if (!(std::fabs(det) > kEps)) continue;
    const i64 i0 = m.fv(t, 0), i1 = m.fv(t, 1), i2 = m.fv(t, 2);
    const double qa = uv[2 * i1] - uv[2 * i0], qb = uv[2 * i2] - uv[2 * i0];
    const double qc_ = uv[2 * i1 + 1] - uv[2 * i0 + 1], qd = uv[2 * i2 + 1] - uv[2 * i0 + 1];
    // inv(Pm)
    const double ia = pd / det, ib = -pb / det, ic = -pc / det, id = pa / det;
    // J = Qm @ inv
    const double ja = qa * ia + qb * ic, jb = qa * ib + qb * id;
    const double jc = qc_ * ia + qd * ic, jd = qc_ * ib + qd * id;
    // metrics.singular_values (closed form)
    const double e = ja * ja + jb * jb + jc * jc + jd * jd;
    const double dj = ja * jd - jb * jc;
    const double disc = std::sqrt(std::max(e * e - 4.0 * dj * dj, 0.0));
    double s1 = std::sqrt(std::max(0.5 * (e + disc), 0.0));
    double s2 = std::sqrt(std::max(0.5 * (e - disc), 0.0));
    s1 = std::max(s1, kEps);
    s2 = std::max(s2, kEps);
    const double qcv = std::min(0.5 * (s1 / s2 + s2 / s1), kCap);
    const double a2 = std::fabs(signed_uv_area(uv, m.f, t));
    sum_a3 += a3[t];
    sum_qc += a3[t] * qcv;
    sum_a2 += a2;
    ka3.push_back(a3[t]);
    ka2.push_back(a2);
  }
  if (!any_keep || ka3.empty()) {
    angle_d = kCap;
    area_d = kCap;
    return;
  }
  angle_d = sum_qc / sum_a3;
  if (sum_a2 > 0) {
    double norm = 0;
    for (size_t i = 0; i < ka3.size(); ++i) norm += (ka2[i] / ka3[i]) * ka3[i];
    norm /= sum_a3;
    double acc = 0;
    for (size_t i = 0; i < ka3.size(); ++i) {
      const double r = (ka2[i] / ka3[i]) / norm - 1.0;
      acc += r * r * ka3[i];
    }
    area_d = std::sqrt(acc / sum_a3);
  } else {
    area_d = kCap;
  }
}

// metrics.uv_overlap: rasterise at `res`^2 by pixel centre with a strict
// inside test; returns the doubly-covered share of covered texels and, when
// face_mask is given, marks faces covering a doubly-covered texel.
double uv_overlap(const double* uv, const i64* f, i64 nf, int res, std::uint8_t* face_mask) {
  if (nf == 0) return 0.0;
  std::vector<std::int32_t> cover(static_cast<size_t>(res) * res, 0);
  struct Tri { i64 t; int lx, ly, hx, hy; double T[6]; int sgn; };
  std::vector<Tri> tris;
  tris.reserve(nf);
  for (i64 t = 0; t < nf; ++t) {
    const double s = signed_uv_area(uv, f, t);
    const int sgn = (s > 0) - (s < 0);
    if (sgn == 0) continue;
    Tri r;
    r.t = t;
    r.sgn = sgn;
    double mnx = 1e300, mny = 1e300, mxx = -1e300, mxy = -1e300;
    for (int k = 0; k < 3; ++k) {
      const i64 vi = f[3 * t + k];
      const double x = std::min(std::max(uv[2 * vi], 0.0), 1.0) * res;
      const double y = std::min(std::max(uv[2 * vi + 1], 0.0), 1.0) * res;
      r.T[2 * k] = x;
      r.T[2 * k + 1] = y;
      mnx = std::min(mnx, x); mxx = std::max(mxx, x);
      mny = std::min(mny, y); mxy = std::max(mxy, y);
    }
    auto clampi = [res](i64 q) { return static_cast<int>(std::min<i64>(std::max<i64>(q, 0), res - 1)); };
    r.lx = clampi(static_cast<i64>(std::ceil(mnx - 0.5)));
    r.ly = clampi(static_cast<i64>(std::ceil(mny - 0.5)));
    r.hx = clampi(static_cast<i64>(std::floor(mxx - 0.5)));
    r.hy = clampi(static_cast<i64>(std::floor(mxy - 0.5)));
    if (r.hx < r.lx || r.hy < r.ly) continue;
    tris.push_back(r);
  }
  auto inside = [](const Tri& r, double cx, double cy) {
    for (int k = 0; k < 3; ++k) {
      const double a0x = r.T[2 * k], a0y = r.T[2 * k + 1];
      const int k1 = (k + 1) % 3;
      const double a1x = r.T[2 * k1], a1y = r.T[2 * k1 + 1];
      const double e = (a1x - a0x) * (cy - a0y) - (a1y - a0y) * (cx - a0x);
      if (!(e * r.sgn > 0)) return false;
    }
    return true;
  };
  for (const Tri& r : tris)
    for (int py = r.ly; py <= r.hy; ++py)
      for (int px = r.lx; px <= r.hx; ++px)
        if (inside(r, px + 0.5, py + 0.5)) ++cover[static_cast<size_t>(py) * res + px];
  i64 covered = 0, dbl = 0;
  for (std::int32_t c : cover) {
    covered += c > 0;
    dbl += c >= 2;
  }
  if (face_mask && dbl > 0) {
    for (const Tri& r : tris) {
      bool hit = false;
      for (int py = r.ly; py <= r.hy && !hit; ++py)
        for (int px = r.lx; px <= r.hx; ++px)
          if (cover[static_cast<size_t>(py) * res + px] >= 2 && inside(r, px + 0.5, py + 0.5)) {
            hit = true;
            break;
          }
      if (hit) face_mask[r.t] = 1;
    }
  }
  return covered ? static_cast<double>(dbl) / static_cast<double>(covered) : 0.0;
}

inline double orient(double ax, double ay, double bx, double by, double cx, double cy) {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

// metrics.boundary_crosses: do two boundary edges of the island properly
// cross? Candidate pairs share a cell of a grid sized to the longest edge.
bool boundary_crosses(const double* uv, i64 nv, const i64* f, i64 nf) {
  std::unordered_map<i64, int> count;
  count.reserve(static_cast<size_t>(nf) * 3);
  const i64 stride = nv + 1;
  for (i64 t = 0; t < nf; ++t)
    for (int k = 0; k < 3; ++k) {
      const i64 a = f[3 * t + k], b = f[3 * t + (k + 1) % 3];
      ++count[std::min(a, b) * stride + std::max(a, b)];
    }
  std::vector<std::array<i64, 2>> be;
  for (const auto& kv : count)
    if (kv.second == 1) be.push_back({kv.first / stride, kv.first % stride});
  const size_t B = be.size();
  if (B < 4) return false;
  std::sort(be.begin(), be.end());
  std::vector<double> mnx(B), mny(B), mxx(B), mxy(B);
  double cell = 0, ox = 1e300, oy = 1e300;
  for (size_t i = 0; i < B; ++i) {
    const double px = uv[2 * be[i][0]], py = uv[2 * be[i][0] + 1];
    const double qx = uv[2 * be[i][1]], qy = uv[2 * be[i][1] + 1];
    mnx[i] = std::min(px, qx); mxx[i] = std::max(px, qx);
    mny[i] = std::min(py, qy); mxy[i] = std::max(py, qy);
    cell = std::max(cell, std::max(mxx[i] - mnx[i], mxy[i] - mny[i]));
    ox = std::min(ox, mnx[i]);
    oy = std::min(oy, mny[i]);
  }
  if (cell <= kEps) return false;
  std::unordered_map<i64, std::vector<i64>> grid;
  const i64 W = 1 << 30;
  for (size_t i = 0; i < B; ++i) {
    const i64 x0 = static_cast<i64>(std::floor((mnx[i] - ox) / cell));
    const i64 x1 = static_cast<i64>(std::floor((mxx[i] - ox) / cell));
    const i64 y0 = static_cast<i64>(std::floor((mny[i] - oy) / cell));
    const i64 y1 = static_cast<i64>(std::floor((mxy[i] - oy) / cell));
    for (i64 cx = x0; cx <= x1; ++cx)
      for (i64 cy = y0; cy <= y1; ++cy) grid[cx * W + cy].push_back(static_cast<i64>(i));
  }
  for (const auto& kv : grid) {
    const auto& es = kv.second;
    for (size_t u = 0; u < es.size(); ++u)
      for (size_t w = u + 1; w < es.size(); ++w) {
        const i64 i = es[u], j = es[w];
        const i64 a0 = be[i][0], a1 = be[i][1], b0 = be[j][0], b1 = be[j][1];
        if (a0 == b0 || a0 == b1 || a1 == b0 || a1 == b1) continue;
        if (!(mnx[i] <= mxx[j] && mnx[j] <= mxx[i] && mny[i] <= mxy[j] && mny[j] <= mxy[i])) continue;
        const double Px = uv[2 * a0], Py = uv[2 * a0 + 1], Qx = uv[2 * a1], Qy = uv[2 * a1 + 1];
        const double Rx = uv[2 * b0], Ry = uv[2 * b0 + 1], Sx = uv[2 * b1], Sy = uv[2 * b1 + 1];
        const double o1 = orient(Px, Py, Qx, Qy, Rx, Ry), o2 = orient(Px, Py, Qx, Qy, Sx, Sy);
        const double o3 = orient(Rx, Ry, Sx, Sy, Px, Py), o4 = orient(Rx, Ry, Sx, Sy, Qx, Qy);
        if (o1 * o2 < 0 && o3 * o4 < 0) return true;
      }
  }
  return false;
}

// metrics.island_overlap: self-overlap share of one island, rasterised in its
// own bounding box; flip-free islands whose boundary does not cross cannot
// overlap and skip the raster.
double island_overlap(const double* uv, i64 nv, const i64* f, i64 nf, int res) {
  if (nf < 2) return 0.0;
  bool all_pos = true, all_neg = true;
  for (i64 t = 0; t < nf; ++t) {
    const double s = signed_uv_area(uv, f, t);
    all_pos = all_pos && s > 0;
    all_neg = all_neg && s < 0;
  }
  if ((all_pos || all_neg) && !boundary_crosses(uv, nv, f, nf)) return 0.0;
  double mnx = 1e300, mny = 1e300, mxx = -1e300, mxy = -1e300;
  for (i64 i = 0; i < nv; ++i) {
    mnx = std::min(mnx, uv[2 * i]); mxx = std::max(mxx, uv[2 * i]);
    mny = std::min(mny, uv[2 * i + 1]); mxy = std::max(mxy, uv[2 * i + 1]);
  }
  const double ext = std::max(mxx - mnx, mxy - mny);
  if (ext <= kEps) return 0.0;
  std::vector<double> norm(2 * nv);
  const double s = (1.0 - 1e-6);
  for (i64 i = 0; i < nv; ++i) {
    norm[2 * i] = (uv[2 * i] - mnx) / ext * s;
    norm[2 * i + 1] = (uv[2 * i + 1] - mny) / ext * s;
  }
  return uv_overlap(norm.data(), f, nf, res, nullptr);
}

// --------------------------------------------------------------- param.py --

// param._boundary_vertices (sorted ascending, like np.unique)
std::vector<i64> boundary_vertices(const Mesh& m) {
  std::unordered_map<i64, int> count;
  count.reserve(static_cast<size_t>(m.nf) * 3);
  const i64 stride = m.nv + 1;
  for (i64 t = 0; t < m.nf; ++t)
    for (int k = 0; k < 3; ++k) {
      const i64 a = m.fv(t, k), b = m.fv(t, (k + 1) % 3);
      ++count[std::min(a, b) * stride + std::max(a, b)];
    }
  std::vector<char> on(m.nv, 0);
  for (const auto& kv : count)
    if (kv.second == 1) {
      on[kv.first / stride] = 1;
      on[kv.first % stride] = 1;
    }
  std::vector<i64> out;
  for (i64 i = 0; i < m.nv; ++i)
    if (on[i]) out.push_back(i);
  return out;
}

// param.lscm: least-squares conformal map, two boundary vertices pinned at
// (0,0) and (1,0), solved through its normal equations.
bool lscm(const Mesh& m, std::vector<double>& uv) {
  const i64 n = m.nv;
  const std::vector<i64> bnd = boundary_vertices(m);
  if (bnd.size() < 2) return false;
  double c[3] = {0, 0, 0};
  for (i64 b : bnd)
    for (int k = 0; k < 3; ++k) c[k] += m.vx(b, k);
  for (int k = 0; k < 3; ++k) c[k] /= static_cast<double>(bnd.size());
  auto dist = [&](i64 i, const double* q) {
    const double dx = m.vx(i, 0) - q[0], dy = m.vx(i, 1) - q[1], dz = m.vx(i, 2) - q[2];
    return std::sqrt(dx * dx + dy * dy + dz * dz);
  };
  i64 far = bnd[0];
  double best = -1;
  for (i64 b : bnd) {
    const double d = dist(b, c);
    if (d > best) { best = d; far = b; }
  }
  const double fp[3] = {m.vx(far, 0), m.vx(far, 1), m.vx(far, 2)};
  i64 p1 = bnd[0];
  best = -1;
  for (i64 b : bnd) {
    const double d = dist(b, fp);
    if (d > best) { best = d; p1 = b; }
  }
  const i64 p0 = far;
  if (p0 == p1) return false;

  std::vector<std::array<double, 6>> P;
  std::vector<double> area;
  triangle_frames(m, P, area);
  // unknowns: u then v for every vertex, minus the four pinned values
  std::vector<i64> col(2 * n);
  i64 nfree = 0;
  for (i64 j = 0; j < 2 * n; ++j) {
    if (j == p0 || j == n + p0 || j == p1 || j == n + p1) col[j] = -1;
    else col[j] = nfree++;
  }
  std::vector<Trip> trips;
  trips.reserve(static_cast<size_t>(m.nf) * 12);
  Eigen::VectorXd rhs = Eigen::VectorXd::Zero(2 * m.nf);
  for (i64 t = 0; t < m.nf; ++t) {
    const auto& p = P[t];
    if (!(p[2] >= 1e-12)) continue;  // zero-length first edge
    const double x0 = p[0], y0 = p[1], x1 = p[2], y1 = p[3], x2 = p[4], y2 = p[5];
    const double Wre[3] = {x2 - x1, x0 - x2, x1 - x0};
    const double Wim[3] = {y2 - y1, y0 - y2, y1 - y0};
    const double area2 = std::fabs((x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0));
    const double w = 1.0 / std::sqrt(area2 + 1e-12);
    const i64 rr = 2 * t, ri = 2 * t + 1;
    for (int k = 0; k < 3; ++k) {
      const double a = w * Wre[k], b = w * Wim[k];
      const i64 vtx = m.fv(t, k);
      // Real: a*u - b*v      Imag: b*u + a*v
      const i64 cu = vtx, cv = n + vtx;
      const double entries[4][3] = {{static_cast<double>(rr), static_cast<double>(cu), a},
                                    {static_cast<double>(rr), static_cast<double>(cv), -b},
                                    {static_cast<double>(ri), static_cast<double>(cu), b},
                                    {static_cast<double>(ri), static_cast<double>(cv), a}};
      for (const auto& e : entries) {
        const i64 row = static_cast<i64>(e[0]), cj = static_cast<i64>(e[1]);
        if (col[cj] >= 0) trips.emplace_back(static_cast<int>(row), static_cast<int>(col[cj]), e[2]);
        else if (cj == p1) rhs[row] -= e[2] * 1.0;  // pinned u(p1) = 1; others are 0
      }
    }
  }
  SpMat Mf(static_cast<int>(2 * m.nf), static_cast<int>(nfree));
  Mf.setFromTriplets(trips.begin(), trips.end());
  SpMat A = (Mf.transpose() * Mf).pruned();
  Eigen::VectorXd bvec = Mf.transpose() * rhs;
  Eigen::SimplicialLDLT<SpMat> solver;
  solver.compute(A);
  if (solver.info() != Eigen::Success) return false;
  Eigen::VectorXd xf = solver.solve(bvec);
  if (solver.info() != Eigen::Success || !xf.allFinite()) return false;
  uv.assign(2 * n, 0.0);
  for (i64 j = 0; j < 2 * n; ++j) {
    double val;
    if (col[j] >= 0) val = xf[col[j]];
    else val = (j == p1) ? 1.0 : 0.0;
    if (j < n) uv[2 * j] = val;
    else uv[2 * (j - n) + 1] = val;
  }
  return true;
}

// param.planar: project onto the plane of the summed face normal.
void planar(const Mesh& m, std::vector<double>& uv) {
  double nsum[3] = {0, 0, 0};
  for (i64 t = 0; t < m.nf; ++t) {
    const i64 a = m.fv(t, 0), b = m.fv(t, 1), c = m.fv(t, 2);
    double e1[3], e2[3];
    for (int k = 0; k < 3; ++k) {
      e1[k] = m.vx(b, k) - m.vx(a, k);
      e2[k] = m.vx(c, k) - m.vx(a, k);
    }
    nsum[0] += e1[1] * e2[2] - e1[2] * e2[1];
    nsum[1] += e1[2] * e2[0] - e1[0] * e2[2];
    nsum[2] += e1[0] * e2[1] - e1[1] * e2[0];
  }
  double nn = std::sqrt(nsum[0] * nsum[0] + nsum[1] * nsum[1] + nsum[2] * nsum[2]);
  double nrm[3];
  if (nn < 1e-12) { nrm[0] = 0; nrm[1] = 0; nrm[2] = 1; }
  else for (int k = 0; k < 3; ++k) nrm[k] = nsum[k] / nn;
  double ref[3] = {1, 0, 0};
  if (!(std::fabs(nrm[0]) < 0.9)) { ref[0] = 0; ref[1] = 1; }
  double t1[3] = {nrm[1] * ref[2] - nrm[2] * ref[1], nrm[2] * ref[0] - nrm[0] * ref[2],
                  nrm[0] * ref[1] - nrm[1] * ref[0]};
  const double l1 = std::max(std::sqrt(t1[0] * t1[0] + t1[1] * t1[1] + t1[2] * t1[2]), 1e-12);
  for (double& q : t1) q /= l1;
  const double t2[3] = {nrm[1] * t1[2] - nrm[2] * t1[1], nrm[2] * t1[0] - nrm[0] * t1[2],
                        nrm[0] * t1[1] - nrm[1] * t1[0]};
  double c[3] = {0, 0, 0};
  for (i64 i = 0; i < m.nv; ++i)
    for (int k = 0; k < 3; ++k) c[k] += m.vx(i, k);
  for (double& q : c) q /= static_cast<double>(m.nv);
  uv.assign(2 * m.nv, 0.0);
  for (i64 i = 0; i < m.nv; ++i) {
    const double X[3] = {m.vx(i, 0) - c[0], m.vx(i, 1) - c[1], m.vx(i, 2) - c[2]};
    uv[2 * i] = X[0] * t1[0] + X[1] * t1[1] + X[2] * t1[2];
    uv[2 * i + 1] = X[0] * t2[0] + X[1] * t2[1] + X[2] * t2[2];
  }
}

// param.arap: local/global as-rigid-as-possible refinement of uv_init. The
// cotangent Laplacian is factored once; vertex 0 is pinned to uv_init[0]
// (eliminated, which keeps the system symmetric for LDLT -- the same solution
// as Python's row replacement).
bool arap(const Mesh& m, const std::vector<double>& uv_init, int iters, std::vector<double>& uv) {
  const i64 n = m.nv, nf = m.nf;
  if (n < 3 || nf < 1) return false;
  // param._flatten_triangles
  std::vector<std::array<double, 6>> P(nf);
  std::vector<std::array<double, 3>> cot(nf);
  for (i64 t = 0; t < nf; ++t) {
    const i64 a = m.fv(t, 0), b = m.fv(t, 1), c = m.fv(t, 2);
    double e1[3], e2[3];
    for (int k = 0; k < 3; ++k) {
      e1[k] = m.vx(b, k) - m.vx(a, k);
      e2[k] = m.vx(c, k) - m.vx(a, k);
    }
    double len1 = std::sqrt(e1[0] * e1[0] + e1[1] * e1[1] + e1[2] * e1[2]);
    if (len1 < 1e-12) len1 = 1e-12;
    const double x[3] = {e1[0] / len1, e1[1] / len1, e1[2] / len1};
    const double proj = e2[0] * x[0] + e2[1] * x[1] + e2[2] * x[2];
    const double perp[3] = {e2[0] - proj * x[0], e2[1] - proj * x[1], e2[2] - proj * x[2]};
    const double h = std::sqrt(perp[0] * perp[0] + perp[1] * perp[1] + perp[2] * perp[2]);
    P[t] = {0.0, 0.0, len1, 0.0, proj, h};
    const double area = 0.5 * len1 * h;
    double twoA = 2.0 * area;
    if (twoA < 1e-12) twoA = 1e-12;
    const double p0x = 0, p0y = 0, p1x = len1, p1y = 0, p2x = proj, p2y = h;
    cot[t][0] = ((p1x - p0x) * (p2x - p0x) + (p1y - p0y) * (p2y - p0y)) / twoA;
    cot[t][1] = ((p0x - p1x) * (p2x - p1x) + (p0y - p1y) * (p2y - p1y)) / twoA;
    cot[t][2] = ((p0x - p2x) * (p1x - p2x) + (p0y - p2y) * (p1y - p2y)) / twoA;
  }
  static const int E[3][3] = {{0, 1, 2}, {1, 2, 0}, {2, 0, 1}};  // (a, b, opposite corner)

  // Laplacian with vertex 0 eliminated: unknown index = vertex - 1
  std::vector<Trip> trips;
  trips.reserve(static_cast<size_t>(nf) * 12);
  std::vector<double> col0(n, 0.0);  // A[i, 0] for the right-hand side
  for (i64 t = 0; t < nf; ++t)
    for (const auto& e : E) {
      const i64 a = m.fv(t, e[0]), b = m.fv(t, e[1]);
      const double w = cot[t][e[2]];
      const i64 ij[4][2] = {{a, a}, {b, b}, {a, b}, {b, a}};
      const double val[4] = {w, w, -w, -w};
      for (int q = 0; q < 4; ++q) {
        const i64 r = ij[q][0], c = ij[q][1];
        if (r == 0) continue;
        if (c == 0) { col0[r] += val[q]; continue; }
        trips.emplace_back(static_cast<int>(r - 1), static_cast<int>(c - 1), val[q]);
      }
    }
  SpMat A(static_cast<int>(n - 1), static_cast<int>(n - 1));
  A.setFromTriplets(trips.begin(), trips.end());
  Eigen::SimplicialLDLT<SpMat> solver;
  solver.compute(A);
  if (solver.info() != Eigen::Success) return false;

  uv = uv_init;
  const double pin[2] = {uv_init[0], uv_init[1]};
  Eigen::VectorXd rx(n - 1), ry(n - 1);
  for (int it = 0; it < std::max(1, iters); ++it) {
    std::vector<double> rhs(2 * n, 0.0);
    for (i64 t = 0; t < nf; ++t) {
      double S[4] = {0, 0, 0, 0};  // S = sum w * du dP^T
      double dPs[3][2], ws[3];
      i64 ab[3][2];
      for (int k = 0; k < 3; ++k) {
        const auto& e = E[k];
        const auto& p = P[t];
        const double dpx = p[2 * e[0]] - p[2 * e[1]], dpy = p[2 * e[0] + 1] - p[2 * e[1] + 1];
        const i64 a = m.fv(t, e[0]), b = m.fv(t, e[1]);
        const double dux = uv[2 * a] - uv[2 * b], duy = uv[2 * a + 1] - uv[2 * b + 1];
        const double w = cot[t][e[2]];
        S[0] += w * dux * dpx;
        S[1] += w * dux * dpy;
        S[2] += w * duy * dpx;
        S[3] += w * duy * dpy;
        dPs[k][0] = dpx; dPs[k][1] = dpy; ws[k] = w;
        ab[k][0] = a; ab[k][1] = b;
      }
      // closest proper rotation (param.arap's closed form)
      const double th = std::atan2(S[2] - S[1], S[0] + S[3]);
      const double c = std::cos(th), s = std::sin(th);
      for (int k = 0; k < 3; ++k) {
        const double rx_ = (c * dPs[k][0] - s * dPs[k][1]) * ws[k];
        const double ry_ = (s * dPs[k][0] + c * dPs[k][1]) * ws[k];
        rhs[2 * ab[k][0]] += rx_; rhs[2 * ab[k][0] + 1] += ry_;
        rhs[2 * ab[k][1]] -= rx_; rhs[2 * ab[k][1] + 1] -= ry_;
      }
    }
    for (i64 i = 1; i < n; ++i) {
      rx[i - 1] = rhs[2 * i] - col0[i] * pin[0];
      ry[i - 1] = rhs[2 * i + 1] - col0[i] * pin[1];
    }
    const Eigen::VectorXd sx = solver.solve(rx);
    const Eigen::VectorXd sy = solver.solve(ry);
    if (!sx.allFinite() || !sy.allFinite()) return false;
    uv[0] = pin[0];
    uv[1] = pin[1];
    for (i64 i = 1; i < n; ++i) {
      uv[2 * i] = sx[i - 1];
      uv[2 * i + 1] = sy[i - 1];
    }
  }
  return true;
}

void flip_if_mirrored(const Mesh& m, std::vector<double>& uv) {
  // param._flatten's "whole chart came out flipped" test; count_flips is the
  // minority count, so like the Python it only fires on exact halves.
  if (count_flips(uv.data(), m.f, m.nf) > m.nf / 2)
    for (i64 i = 0; i < m.nv; ++i) uv[2 * i + 1] = -uv[2 * i + 1];
}

Candidate make_candidate(const Mesh& m, int name, std::vector<double>&& uv) {
  Candidate c;
  c.name = name;
  c.uv = std::move(uv);
  distortion(m, c.uv.data(), c.ad, c.ar);
  c.flips = count_flips(c.uv.data(), m.f, m.nf);
  c.ov = 1.0;
  return c;
}

// param._flatten: best of LSCM / planar / ARAP by (flips, distortion +
// overlap penalty); the overlap raster only runs on the fewest-flip ones.
bool flatten_best(const Mesh& m, int method, int arap_iters, Candidate& out) {
  std::vector<Candidate> cands;
  std::vector<double> lscm_uv;
  bool have_lscm = false;
  if (method == kAuto || method == kLscm || method == kArap) {
    std::vector<double> uv;
    if (lscm(m, uv)) {
      flip_if_mirrored(m, uv);
      lscm_uv = uv;
      have_lscm = true;
      if (method == kAuto || method == kLscm) cands.push_back(make_candidate(m, kLscm, std::move(uv)));
    }
  }
  if (method == kAuto || method == kPlanar || method == kArap || cands.empty()) {
    std::vector<double> uv;
    planar(m, uv);
    cands.push_back(make_candidate(m, kPlanar, std::move(uv)));
  }
  if ((method == kAuto || method == kArap) && arap_iters > 0) {
    const std::vector<double>& seed = have_lscm ? lscm_uv : cands.back().uv;
    std::vector<double> uv;
    if (arap(m, seed, arap_iters, uv)) {
      flip_if_mirrored(m, uv);
      cands.push_back(make_candidate(m, kArap, std::move(uv)));
    }
  }
  if (cands.empty()) return false;
  i64 fewest = cands[0].flips;
  for (const auto& c : cands) fewest = std::min(fewest, c.flips);
  for (auto& c : cands)
    c.ov = (c.flips == fewest) ? island_overlap(c.uv.data(), m.nv, m.f, m.nf, 64) : 1.0;
  // param._score; ties keep the earlier candidate, like Python's min()
  size_t best = 0;
  for (size_t i = 1; i < cands.size(); ++i) {
    const auto& a = cands[i];
    const auto& b = cands[best];
    if (a.flips < b.flips || (a.flips == b.flips && candidate_score(a) < candidate_score(b))) best = i;
  }
  out = std::move(cands[best]);
  return true;
}

}  // namespace autouv

// ------------------------------------------------------------- C interface --

using namespace autouv;

AUTOUV_API int autouv_abi_version() { return kAbiVersion; }

// param._flatten. out_uv: (nv, 2); out_stats: [angle_d, area_d, flips,
// overlap]; out_method: 1 lscm, 2 arap, 3 planar. Returns 0, or -1 when no
// method produced a layout.
AUTOUV_API int autouv_flatten(const double* verts, i64 nv, const i64* faces, i64 nf, int method,
                              int arap_iters, double* out_uv, double* out_stats, int* out_method) {
  const Mesh m{verts, nv, faces, nf};
  Candidate c;
  if (!flatten_best(m, method, arap_iters, c)) return -1;
  std::copy(c.uv.begin(), c.uv.end(), out_uv);
  out_stats[0] = c.ad;
  out_stats[1] = c.ar;
  out_stats[2] = static_cast<double>(c.flips);
  out_stats[3] = c.ov;
  *out_method = c.name;
  return 0;
}

// The single methods, for parity tests against param.lscm / planar / arap.
AUTOUV_API int autouv_lscm(const double* verts, i64 nv, const i64* faces, i64 nf, double* out_uv) {
  const Mesh m{verts, nv, faces, nf};
  std::vector<double> uv;
  if (!lscm(m, uv)) return -1;
  std::copy(uv.begin(), uv.end(), out_uv);
  return 0;
}

AUTOUV_API int autouv_planar(const double* verts, i64 nv, const i64* faces, i64 nf, double* out_uv) {
  const Mesh m{verts, nv, faces, nf};
  std::vector<double> uv;
  planar(m, uv);
  std::copy(uv.begin(), uv.end(), out_uv);
  return 0;
}

AUTOUV_API int autouv_arap(const double* verts, i64 nv, const i64* faces, i64 nf, const double* uv_init,
                           int iters, double* out_uv) {
  const Mesh m{verts, nv, faces, nf};
  std::vector<double> init(uv_init, uv_init + 2 * nv), uv;
  if (!arap(m, init, iters, uv)) return -1;
  std::copy(uv.begin(), uv.end(), out_uv);
  return 0;
}

// param.distortion -> out[0] angle, out[1] area
AUTOUV_API int autouv_distortion(const double* verts, i64 nv, const i64* faces, i64 nf, const double* uv,
                                 double* out) {
  const Mesh m{verts, nv, faces, nf};
  distortion(m, uv, out[0], out[1]);
  return 0;
}

// metrics.island_overlap
AUTOUV_API double autouv_island_overlap(const double* uv, i64 nv, const i64* faces, i64 nf, int res) {
  return island_overlap(uv, nv, faces, nf, res);
}

// metrics.uv_overlap without hits: share, and the face mask when non-null
AUTOUV_API double autouv_uv_overlap(const double* uv, i64 nv, const i64* faces, i64 nf, int res,
                                    std::uint8_t* face_mask) {
  (void)nv;
  return uv_overlap(uv, faces, nf, res, face_mask);
}

// metrics.boundary_crosses -> 1 / 0
AUTOUV_API int autouv_boundary_crosses(const double* uv, i64 nv, const i64* faces, i64 nf) {
  return boundary_crosses(uv, nv, faces, nf) ? 1 : 0;
}
