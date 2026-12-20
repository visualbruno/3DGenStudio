// pelt.unfold in C++: remove the flipped triangles of a layout by moving only
// their vertices. Each vertex of a flipped triangle goes, in turn, to where its
// surrounding triangles are all correctly oriented:
//   1. the best clearance any position (within a box) allows: maximise t with
//      n_i . v - t >= c_i for every surrounding triangle i (n_i the unit
//      inward normal of the edge opposite v, so n_i . v - c_i is v's distance
//      to that edge, signed);
//   2. the SMALLEST move (L1) that clears every triangle by half of it -- so
//      the fix stays local.
// Both are tiny 2D linear programs (a vertex has 4-12 triangles), solved
// exactly by trying every candidate corner: an LP optimum lies where 3
// constraints (problem 1, in x, y, t) or 2 lines (problem 2) meet.
// autouv/pelt.py holds the same enumeration in Python as the fallback.

#include "kernels.hpp"

#include <algorithm>
#include <cmath>
#include <vector>

namespace autouv {
namespace {

struct Plane {  // a*x + b*y + c*t >= d
  double a, b, c, d;
};

// Solve the 3x3 system of three planes taken as equalities (Cramer).
bool solve3(const Plane& p, const Plane& q, const Plane& r, double& x, double& y, double& t) {
  const double det = p.a * (q.b * r.c - q.c * r.b) - p.b * (q.a * r.c - q.c * r.a) + p.c * (q.a * r.b - q.b * r.a);
  if (std::fabs(det) < 1e-14) return false;
  x = (p.d * (q.b * r.c - q.c * r.b) - p.b * (q.d * r.c - q.c * r.d) + p.c * (q.d * r.b - q.b * r.d)) / det;
  y = (p.a * (q.d * r.c - q.c * r.d) - p.d * (q.a * r.c - q.c * r.a) + p.c * (q.a * r.d - q.d * r.a)) / det;
  t = (p.a * (q.b * r.d - q.d * r.b) - p.b * (q.a * r.d - q.d * r.a) + p.d * (q.a * r.b - q.b * r.a)) / det;
  return true;
}

inline double signed_area(const double* uv, const i64* f) {
  const i64 a = f[0], b = f[1], c = f[2];
  return 0.5 * ((uv[2 * b] - uv[2 * a]) * (uv[2 * c + 1] - uv[2 * a + 1]) -
                (uv[2 * c] - uv[2 * a]) * (uv[2 * b + 1] - uv[2 * a + 1]));
}

}  // namespace

// Move vertex (x0, y0) given its triangles' constraints n_i . v >= c_i (+t).
// Returns false when no better position exists.
bool unfold_vertex(const std::vector<double>& nx, const std::vector<double>& ny, const std::vector<double>& c,
                   double x0, double y0, double r, double& out_x, double& out_y) {
  const size_t k = nx.size();
  double cur = 1e300;
  for (size_t i = 0; i < k; ++i) cur = std::min(cur, nx[i] * x0 + ny[i] * y0 - c[i]);
  // --- 1. best clearance t over the box
  std::vector<Plane> P;
  for (size_t i = 0; i < k; ++i) P.push_back({nx[i], ny[i], -1.0, c[i]});
  const size_t na = P.size();
  P.push_back({1, 0, 0, x0 - r});
  P.push_back({-1, 0, 0, -(x0 + r)});
  P.push_back({0, 1, 0, y0 - r});
  P.push_back({0, -1, 0, -(y0 + r)});
  bool found = false;
  double bx = x0, by = y0, bt = -1e300;
  const size_t m = P.size();
  for (size_t i = 0; i < m; ++i)
    for (size_t j = i + 1; j < m; ++j)
      for (size_t l = j + 1; l < m; ++l) {
        if (i >= na) continue;  // t must be held by a triangle constraint
        double x, y, t;
        if (!solve3(P[i], P[j], P[l], x, y, t)) continue;
        bool ok = true;
        for (size_t q = 0; q < m && ok; ++q) {
          const Plane& p = P[q];
          const double lhs = p.a * x + p.b * y + p.c * t;
          ok = lhs >= p.d - 1e-12 * (1.0 + std::fabs(p.d));
        }
        if (ok && t > bt) { found = true; bt = t; bx = x; by = y; }
      }
  if (!found || bt <= cur + 1e-15) return false;
  out_x = bx;
  out_y = by;
  if (bt <= 0) return true;  // no position clears them all: take the best one
  // --- 2. smallest L1 move clearing every triangle by half the best margin
  const double mgn = 0.5 * bt;
  // lines: n_i . v = c_i + mgn, plus x = x0 and y = y0 (where |.| kinks)
  std::vector<std::array<double, 3>> L;  // a x + b y = d
  for (size_t i = 0; i < k; ++i) L.push_back({nx[i], ny[i], c[i] + mgn});
  L.push_back({1, 0, x0});
  L.push_back({0, 1, y0});
  double best_cost = 1e300;
  for (size_t i = 0; i < L.size(); ++i)
    for (size_t j = i + 1; j < L.size(); ++j) {
      const double det = L[i][0] * L[j][1] - L[i][1] * L[j][0];
      if (std::fabs(det) < 1e-14) continue;
      const double x = (L[i][2] * L[j][1] - L[i][1] * L[j][2]) / det;
      const double y = (L[i][0] * L[j][2] - L[i][2] * L[j][0]) / det;
      bool ok = true;
      for (size_t q = 0; q < k && ok; ++q) {
        const double dd = c[q] + mgn;
        ok = nx[q] * x + ny[q] * y >= dd - 1e-12 * (1.0 + std::fabs(dd));
      }
      if (!ok) continue;
      const double cost = std::fabs(x - x0) + std::fabs(y - y0);
      if (cost < best_cost) { best_cost = cost; out_x = x; out_y = y; }
    }
  return true;
}

}  // namespace autouv

using namespace autouv;

// pelt.unfold: uv (nv, 2) is updated in place; returns the flips left.
AUTOUV_API i64 autouv_unfold(double* uv, i64 nv, const i64* lf, i64 nf, int max_passes) {
  i64 pos = 0, neg = 0;
  for (i64 t = 0; t < nf; ++t) {
    const double s = signed_area(uv, lf + 3 * t);
    pos += s > 0;
    neg += s < 0;
  }
  const double sgn = pos >= neg ? 1.0 : -1.0;
  std::vector<std::vector<i64>> ring(nv);
  for (i64 t = 0; t < nf; ++t)
    for (int q = 0; q < 3; ++q) ring[lf[3 * t + q]].push_back(t);
  auto flipped_count = [&]() {
    i64 n = 0;
    for (i64 t = 0; t < nf; ++t) n += sgn * signed_area(uv, lf + 3 * t) <= 0;
    return n;
  };
  std::vector<double> nx, ny, c;
  for (int pass = 0; pass < max_passes; ++pass) {
    std::vector<char> todo(nv, 0);
    bool any = false;
    for (i64 t = 0; t < nf; ++t)
      if (sgn * signed_area(uv, lf + 3 * t) <= 0) {
        any = true;
        for (int q = 0; q < 3; ++q) todo[lf[3 * t + q]] = 1;
      }
    if (!any) return 0;
    bool moved = false;
    for (i64 v = 0; v < nv; ++v) {
      if (!todo[v]) continue;
      nx.clear(); ny.clear(); c.clear();
      double lox = 1e300, loy = 1e300, hix = -1e300, hiy = -1e300;
      for (i64 t : ring[v]) {
        const i64* f = lf + 3 * t;
        const int kq = f[0] == v ? 0 : (f[1] == v ? 1 : 2);
        const i64 a = f[(kq + 1) % 3], b = f[(kq + 2) % 3];
        const double dx = uv[2 * b] - uv[2 * a], dy = uv[2 * b + 1] - uv[2 * a + 1];
        double ln = std::sqrt(dx * dx + dy * dy);
        if (ln == 0) ln = 1e-30;
        const double ux = sgn * -dy / ln, uy = sgn * dx / ln;
        nx.push_back(ux);
        ny.push_back(uy);
        c.push_back(ux * uv[2 * a] + uy * uv[2 * a + 1]);
        for (int q = 0; q < 3; ++q) {
          const i64 w = f[q];
          lox = std::min(lox, uv[2 * w]); hix = std::max(hix, uv[2 * w]);
          loy = std::min(loy, uv[2 * w + 1]); hiy = std::max(hiy, uv[2 * w + 1]);
        }
      }
      const double r = std::max(std::max(hix - lox, hiy - loy), 1e-12);
      double x, y;
      if (unfold_vertex(nx, ny, c, uv[2 * v], uv[2 * v + 1], r, x, y)) {
        uv[2 * v] = x;
        uv[2 * v + 1] = y;
        moved = true;
      }
    }
    if (!moved) break;
  }
  return flipped_count();
}
