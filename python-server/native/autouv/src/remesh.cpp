// Adaptive isotropic remeshing for Auto Retopo (autoretopo/adaptive.py).
//
// The Botsch & Kobbelt (2004) loop -- split long edges, collapse short ones,
// flip toward regular valence, smooth tangentially, project back onto the
// reference surface -- with Dunyach et al.'s (2013) adaptive version: the
// target edge length is a field L(x) given per reference vertex, and an edge
// (a, b) aims at min(L(a), L(b)). The field is built in Python (curvature at
// the target scale, thin-part floors, optional per-part weights); this only
// follows it.
//
// Optionally anisotropic: with a tensor A per reference vertex (unit-free,
// symmetric, ~1 along the normal), the metric at a point is A / L^2 and every
// length test is made in it. Python builds A from the curvature tensor so a
// triangle keeps the area L^2 asks for but is longer along the flat direction
// of a cylinder or crease than across it -- the property that lets a
// hand-made low poly spend few faces on a dress and many on a face. Flips
// then follow the metric Delaunay criterion and smoothing balances metric
// edge lengths; without A everything stays isotropic exactly as before.
//
// The mesh is a face list plus a face list per vertex (no half-edges): every
// operation is a few face replacements, which stays simple and safe on the
// non-ideal meshes AI generators produce. Faces the start mesh cannot hold as
// a manifold (an edge already used twice in that direction) are dropped.

#include "kernels.hpp"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <thread>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace autouv {
namespace remesh {

struct V3 {
  double x = 0, y = 0, z = 0;
  V3() = default;
  V3(double a, double b, double c) : x(a), y(b), z(c) {}
  V3 operator+(const V3& o) const { return {x + o.x, y + o.y, z + o.z}; }
  V3 operator-(const V3& o) const { return {x - o.x, y - o.y, z - o.z}; }
  V3 operator*(double s) const { return {x * s, y * s, z * s}; }
  double dot(const V3& o) const { return x * o.x + y * o.y + z * o.z; }
  V3 cross(const V3& o) const { return {y * o.z - z * o.y, z * o.x - x * o.z, x * o.y - y * o.x}; }
  double norm() const { return std::sqrt(dot(*this)); }
};

// ------------------------------------------------------------ closest point --
// Ericson, Real-Time Collision Detection 5.1.5: closest point on triangle abc.
V3 closest_on_triangle(const V3& p, const V3& a, const V3& b, const V3& c, double& u, double& v, double& w) {
  const V3 ab = b - a, ac = c - a, ap = p - a;
  const double d1 = ab.dot(ap), d2 = ac.dot(ap);
  if (d1 <= 0 && d2 <= 0) { u = 1; v = 0; w = 0; return a; }
  const V3 bp = p - b;
  const double d3 = ab.dot(bp), d4 = ac.dot(bp);
  if (d3 >= 0 && d4 <= d3) { u = 0; v = 1; w = 0; return b; }
  const double vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const double t = d1 / (d1 - d3);
    u = 1 - t; v = t; w = 0;
    return a + ab * t;
  }
  const V3 cp = p - c;
  const double d5 = ab.dot(cp), d6 = ac.dot(cp);
  if (d6 >= 0 && d5 <= d6) { u = 0; v = 0; w = 1; return c; }
  const double vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const double t = d2 / (d2 - d6);
    u = 1 - t; v = 0; w = t;
    return a + ac * t;
  }
  const double va = d3 * d6 - d5 * d4;
  if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
    const double t = (d4 - d3) / ((d4 - d3) + (d5 - d6));
    u = 0; v = 1 - t; w = t;
    return b + (c - b) * t;
  }
  const double den = 1.0 / (va + vb + vc);
  v = vb * den;
  w = vc * den;
  u = 1 - v - w;
  return a + ab * v + ac * w;
}

class BVH {
 public:
  BVH(const std::vector<V3>& P, const std::vector<std::array<i64, 3>>& T) : P_(P), T_(T) {
    const size_t n = T.size();
    idx_.resize(n);
    cen_.resize(n);
    for (size_t i = 0; i < n; ++i) {
      idx_[i] = static_cast<int>(i);
      cen_[i] = (P[T[i][0]] + P[T[i][1]] + P[T[i][2]]) * (1.0 / 3.0);
    }
    nodes_.reserve(2 * n / 4 + 8);
    N_.resize(n);
    for (size_t i = 0; i < n; ++i) N_[i] = (P[T[i][1]] - P[T[i][0]]).cross(P[T[i][2]] - P[T[i][0]]);
    build(0, static_cast<int>(n));
  }
  // closest point on the reference to p: triangle and barycentrics. With a
  // normal `nrm` (non-zero), only triangles facing the same way count: a thin
  // two-sided sheet (a dress hem, a cape) must not pull a vertex of one side
  // onto the other, which is what plain closest-point projection does once
  // the edges are longer than the sheet is thick.
  V3 closest(const V3& p, int& tri, double& u, double& v, double& w, const V3* nrm = nullptr) const {
    double best = 1e300;
    V3 bestq;
    tri = -1;
    int stack[128];
    int sp = 0;
    stack[sp++] = 0;
    while (sp) {
      const Node& nd = nodes_[stack[--sp]];
      if (box_d2(nd, p) >= best) continue;
      if (nd.count) {
        for (int i = nd.start; i < nd.start + nd.count; ++i) {
          const auto& t = T_[idx_[i]];
          if (nrm && N_[idx_[i]].dot(*nrm) <= 0) continue;
          double uu, vv, ww;
          const V3 q = closest_on_triangle(p, P_[t[0]], P_[t[1]], P_[t[2]], uu, vv, ww);
          const double d2 = (q - p).dot(q - p);
          if (d2 < best) { best = d2; bestq = q; tri = idx_[i]; u = uu; v = vv; w = ww; }
        }
      } else {
        const int l = nd.left, r = nd.right;
        const double dl = box_d2(nodes_[l], p), dr = box_d2(nodes_[r], p);
        if (sp + 2 >= 128) continue;
        if (dl < dr) { stack[sp++] = r; stack[sp++] = l; }
        else { stack[sp++] = l; stack[sp++] = r; }
      }
    }
    return bestq;
  }

 private:
  struct Node { V3 lo, hi; int left = 0, right = 0, start = 0, count = 0; };
  static double box_d2(const Node& n, const V3& p) {
    const double dx = std::max({n.lo.x - p.x, 0.0, p.x - n.hi.x});
    const double dy = std::max({n.lo.y - p.y, 0.0, p.y - n.hi.y});
    const double dz = std::max({n.lo.z - p.z, 0.0, p.z - n.hi.z});
    return dx * dx + dy * dy + dz * dz;
  }
  int build(int start, int end) {
    const int id = static_cast<int>(nodes_.size());
    nodes_.emplace_back();
    Node nd;
    nd.lo = {1e300, 1e300, 1e300};
    nd.hi = {-1e300, -1e300, -1e300};
    for (int i = start; i < end; ++i)
      for (int k = 0; k < 3; ++k) {
        const V3& q = P_[T_[idx_[i]][k]];
        nd.lo = {std::min(nd.lo.x, q.x), std::min(nd.lo.y, q.y), std::min(nd.lo.z, q.z)};
        nd.hi = {std::max(nd.hi.x, q.x), std::max(nd.hi.y, q.y), std::max(nd.hi.z, q.z)};
      }
    if (end - start <= 4) {
      nd.start = start;
      nd.count = end - start;
      nodes_[id] = nd;
      return id;
    }
    const V3 ext = nd.hi - nd.lo;
    const int axis = (ext.x > ext.y && ext.x > ext.z) ? 0 : (ext.y > ext.z ? 1 : 2);
    const int mid = (start + end) / 2;
    auto key = [&](int t) { const V3& c = cen_[t]; return axis == 0 ? c.x : (axis == 1 ? c.y : c.z); };
    std::nth_element(idx_.begin() + start, idx_.begin() + mid, idx_.begin() + end,
                     [&](int a, int b) { return key(a) < key(b); });
    nodes_[id] = nd;
    const int l = build(start, mid);
    const int r = build(mid, end);
    nodes_[id].left = l;
    nodes_[id].right = r;
    return id;
  }
  const std::vector<V3>& P_;
  const std::vector<std::array<i64, 3>>& T_;
  std::vector<int> idx_;
  std::vector<V3> cen_;
  std::vector<V3> N_;   // unnormalised triangle normals (only their direction is used)
  std::vector<Node> nodes_;
};

// ------------------------------------------------------------- the mesh --
struct RMesh {
  std::vector<V3> P;
  std::vector<double> L;     // target edge length at each vertex (from the reference)
  std::vector<std::array<int, 3>> F;
  std::vector<char> fdead, vdead;
  std::vector<std::vector<int>> VF;
  bool aniso = false;
  std::vector<std::array<double, 6>> A;   // xx yy zz xy xz yz; the metric is A / L^2 (aniso only)

  int add_vertex(const V3& p, double l) {
    P.push_back(p);
    L.push_back(l);
    vdead.push_back(0);
    VF.emplace_back();
    if (aniso) A.push_back({1, 1, 1, 0, 0, 0});
    return static_cast<int>(P.size()) - 1;
  }
  int add_face(int a, int b, int c) {
    F.push_back({a, b, c});
    fdead.push_back(0);
    const int f = static_cast<int>(F.size()) - 1;
    VF[a].push_back(f);
    VF[b].push_back(f);
    VF[c].push_back(f);
    return f;
  }
  void kill_face(int f) {
    if (fdead[f]) return;
    fdead[f] = 1;
    for (int v : F[f]) {
      auto& vf = VF[v];
      vf.erase(std::remove(vf.begin(), vf.end(), f), vf.end());
    }
  }
  bool has(int f, int v) const { return F[f][0] == v || F[f][1] == v || F[f][2] == v; }
  void edge_faces(int a, int b, std::vector<int>& out) const {
    out.clear();
    for (int f : VF[a])
      if (!fdead[f] && has(f, b)) out.push_back(f);
  }
  void neighbours(int v, std::vector<int>& out) const {
    out.clear();
    for (int f : VF[v])
      for (int u : F[f])
        if (u != v && std::find(out.begin(), out.end(), u) == out.end()) out.push_back(u);
  }
  // does face f run a -> b (so its third vertex is on the left)?
  bool runs(int f, int a, int b) const {
    for (int k = 0; k < 3; ++k)
      if (F[f][k] == a && F[f][(k + 1) % 3] == b) return true;
    return false;
  }
  int third(int f, int a, int b) const {
    for (int v : F[f])
      if (v != a && v != b) return v;
    return -1;
  }
  bool boundary_vertex(int v) const {
    std::unordered_map<int, int> cnt;
    for (int f : VF[v])
      for (int u : F[f])
        if (u != v) ++cnt[u];
    for (const auto& kv : cnt)
      if (kv.second == 1) return true;
    return false;
  }
  V3 normal(int f) const {
    const auto& t = F[f];
    return (P[t[1]] - P[t[0]]).cross(P[t[2]] - P[t[0]]);
  }
  V3 vertex_normal(int v) const {
    V3 n;
    for (int f : VF[v]) n = n + normal(f);
    const double l = n.norm();
    return l > 0 ? n * (1.0 / l) : n;
  }
  double target(int a, int b) const { return std::min(L[a], L[b]); }
  // d^T (A_v / L_v^2) d
  double quad(int v, const V3& d) const {
    const auto& a = A[v];
    const double q = a[0] * d.x * d.x + a[1] * d.y * d.y + a[2] * d.z * d.z +
                     2.0 * (a[3] * d.x * d.y + a[4] * d.x * d.z + a[5] * d.y * d.z);
    return q / (L[v] * L[v]);
  }
  // u^T (A_v / L_v^2) w
  double inner(int v, const V3& u, const V3& w) const {
    const auto& a = A[v];
    const double q = a[0] * u.x * w.x + a[1] * u.y * w.y + a[2] * u.z * w.z +
                     a[3] * (u.x * w.y + u.y * w.x) + a[4] * (u.x * w.z + u.z * w.x) + a[5] * (u.y * w.z + u.z * w.y);
    return q / (L[v] * L[v]);
  }
  // length of the edge vector d between a and b in units of its target:
  // below 4/5 it is too short, above 4/3 too long
  double rel(int a, int b, const V3& d) const {
    if (!aniso) return d.norm() / target(a, b);
    return std::sqrt(std::max(0.0, 0.5 * (quad(a, d) + quad(b, d))));
  }
  std::array<double, 6> mean_a(int a, int b) const {
    std::array<double, 6> r;
    for (int k = 0; k < 6; ++k) r[k] = 0.5 * (A[a][k] + A[b][k]);
    return r;
  }
};

struct Params {
  int iters = 8;
  double flip_max_dihedral_cos = 0.0;   // never flip across a crease sharper than 90 degrees
  double collapse_min_normal_cos = 0.2; // a collapse may not turn a face more than ~78 degrees
  double collapse_min_vertex_cos = -0.17;  // nor join two vertices facing > ~100 degrees apart (a fold)
  i64 max_faces = 5000000;
  double smooth = 0.5;
};

class Remesher {
 public:
  Remesher(RMesh& m, const BVH& bvh, const std::vector<V3>& RP, const std::vector<std::array<i64, 3>>& RT,
           const std::vector<double>& RL, const Params& prm, const std::vector<std::array<double, 6>>* RA = nullptr)
      : m_(m), bvh_(bvh), RP_(RP), RT_(RT), RL_(RL), prm_(prm), RA_(RA) {}

  void run() {
    project_all();
    for (int it = 0; it < prm_.iters; ++it) {
      split_long();
      collapse_short();
      flip_valence();
      smooth_tangential();
      project_all();
    }
  }

 private:
  // ---- splits: every edge longer than 4/3 of its target, longest first --
  void split_long() {
    std::vector<std::pair<int, int>> edges;
    collect_edges(edges);
    std::vector<std::pair<double, std::pair<int, int>>> todo;
    for (const auto& e : edges) {
      const double len = (m_.P[e.first] - m_.P[e.second]).norm();
      const double r = m_.rel(e.first, e.second, m_.P[e.first] - m_.P[e.second]);
      if (r > 4.0 / 3.0) todo.push_back({-(m_.aniso ? r : len), e});
    }
    std::sort(todo.begin(), todo.end());
    std::vector<int> ef;
    i64 alive = alive_faces();
    for (size_t i = 0; i < todo.size(); ++i) {
      if (alive >= prm_.max_faces) break;
      int a = todo[i].second.first, b = todo[i].second.second;
      m_.edge_faces(a, b, ef);
      if (ef.empty()) continue;
      const double len = (m_.P[a] - m_.P[b]).norm();
      if (m_.rel(a, b, m_.P[a] - m_.P[b]) <= 4.0 / 3.0) continue;
      std::array<double, 6> am{};
      if (m_.aniso) am = m_.mean_a(a, b);
      const int mid = m_.add_vertex((m_.P[a] + m_.P[b]) * 0.5, 0.5 * (m_.L[a] + m_.L[b]));
      if (m_.aniso) m_.A[mid] = am;
      for (int f : ef) {
        const bool ab = m_.runs(f, a, b);
        const int c = m_.third(f, a, b);
        m_.kill_face(f);
        if (ab) { m_.add_face(a, mid, c); m_.add_face(mid, b, c); }
        else { m_.add_face(b, mid, c); m_.add_face(mid, a, c); }
        ++alive;
      }
      // the two halves may still be too long: queue them again
      const double half = 0.5 * len;
      const V3 hv = (m_.P[b] - m_.P[a]) * 0.5;
      const double ra = m_.rel(a, mid, hv), rb = m_.rel(mid, b, hv);
      if (ra > 4.0 / 3.0) todo.push_back({-(m_.aniso ? ra : half), {a, mid}});
      if (rb > 4.0 / 3.0) todo.push_back({-(m_.aniso ? rb : half), {mid, b}});
    }
    project_new();
  }

  // ---- collapses: edges shorter than 4/5 of their target, shortest first --
  void collapse_short() {
    std::vector<std::pair<int, int>> edges;
    collect_edges(edges);
    std::vector<std::pair<double, std::pair<int, int>>> todo;
    for (const auto& e : edges) {
      const double len = (m_.P[e.first] - m_.P[e.second]).norm();
      const double r = m_.rel(e.first, e.second, m_.P[e.first] - m_.P[e.second]);
      if (r < 0.8) todo.push_back({m_.aniso ? r : len, e});
    }
    std::sort(todo.begin(), todo.end());
    for (const auto& t : todo) {
      const int a = t.second.first, b = t.second.second;
      if (m_.vdead[a] || m_.vdead[b]) continue;
      if (m_.rel(a, b, m_.P[a] - m_.P[b]) >= 0.8) continue;
      if (!try_collapse(a, b)) try_collapse(b, a);
    }
  }

  // collapse a into b (a disappears)
  bool try_collapse(int a, int b) {
    std::vector<int>& shared = tmp1_;
    m_.edge_faces(a, b, shared);
    if (shared.empty()) return false;
    std::vector<int> opp;
    for (int f : shared) opp.push_back(m_.third(f, a, b));
    std::vector<int>& na = tmp2_;
    std::vector<int>& nb = tmp3_;
    m_.neighbours(a, na);
    m_.neighbours(b, nb);
    // link condition: the only common neighbours are the opposite vertices
    int common = 0;
    for (int u : na)
      if (std::find(nb.begin(), nb.end(), u) != nb.end()) {
        if (std::find(opp.begin(), opp.end(), u) == opp.end()) return false;
        ++common;
      }
    if (common != static_cast<int>(opp.size())) return false;
    // Two vertices facing (nearly) opposite ways sit on either side of a fold:
    // the hem of a cloth band, the rim of a cape. The edge between them is
    // short because the cloth is thin, not because the surface is dense, and
    // collapsing it fuses the two layers -- that stretch of surface vanishes.
    if (m_.vertex_normal(a).dot(m_.vertex_normal(b)) < prm_.collapse_min_vertex_cos) return false;
    const bool ba = m_.boundary_vertex(a), bb = m_.boundary_vertex(b);
    const bool edge_boundary = shared.size() == 1;
    if (ba && !bb) return false;
    if (ba && bb && !edge_boundary) return false;
    if (na.size() <= 3 || nb.size() <= 3) {
      // a tetrahedron-like closed piece or a lone fan: leave it
      if (!ba && !bb) return false;
    }
    const V3 p = (ba || bb) ? m_.P[b] : (m_.P[a] + m_.P[b]) * 0.5;
    // no new edge may be longer than 4/3 of its target
    for (int u : na) {
      if (u == b) continue;
      if (m_.rel(b, u, p - m_.P[u]) > 4.0 / 3.0) return false;
    }
    if (!(ba || bb))
      for (int u : nb) {
        if (u == a) continue;
        if (m_.rel(b, u, p - m_.P[u]) > 4.0 / 3.0) return false;
      }
    // no face may flip or degenerate
    auto check = [&](int f) {
      const V3 n0 = m_.normal(f);
      std::array<V3, 3> q;
      for (int k = 0; k < 3; ++k) {
        const int v = m_.F[f][k];
        q[k] = (v == a || v == b) ? p : m_.P[v];
      }
      const V3 n1 = (q[1] - q[0]).cross(q[2] - q[0]);
      const double l0 = n0.norm(), l1 = n1.norm();
      if (l1 < 1e-14 * (l0 + 1e-300) || l1 == 0) return false;
      return n0.dot(n1) > prm_.collapse_min_normal_cos * l0 * l1;
    };
    for (int f : m_.VF[a])
      if (std::find(shared.begin(), shared.end(), f) == shared.end() && !check(f)) return false;
    for (int f : m_.VF[b])
      if (std::find(shared.begin(), shared.end(), f) == shared.end() && !check(f)) return false;
    // apply
    for (int f : std::vector<int>(shared)) m_.kill_face(f);
    for (int f : std::vector<int>(m_.VF[a])) {
      for (int k = 0; k < 3; ++k)
        if (m_.F[f][k] == a) m_.F[f][k] = b;
      m_.VF[b].push_back(f);
    }
    m_.VF[a].clear();
    m_.vdead[a] = 1;
    m_.P[b] = p;
    m_.L[b] = std::min(m_.L[a], m_.L[b]);
    if (m_.aniso) m_.A[b] = m_.mean_a(a, b);
    return true;
  }

  // ---- flips toward valence 6 (4 on the border) --
  void flip_valence() {
    std::vector<std::pair<int, int>> edges;
    collect_edges(edges);
    std::vector<int> ef, nc;
    for (const auto& e : edges) {
      const int a = e.first, b = e.second;
      if (m_.vdead[a] || m_.vdead[b]) continue;
      m_.edge_faces(a, b, ef);
      if (ef.size() != 2) continue;
      int f1 = ef[0], f2 = ef[1];
      if (!m_.runs(f1, a, b)) std::swap(f1, f2);
      if (!m_.runs(f1, a, b) || !m_.runs(f2, b, a)) continue;  // inconsistent winding
      const int c = m_.third(f1, a, b), d = m_.third(f2, a, b);
      if (c == d || c < 0 || d < 0) continue;
      m_.neighbours(c, nc);
      if (std::find(nc.begin(), nc.end(), d) != nc.end()) continue;  // c-d already an edge
      const V3 n1 = m_.normal(f1), n2 = m_.normal(f2);
      const double l1 = n1.norm(), l2 = n2.norm();
      if (l1 == 0 || l2 == 0) continue;
      if (n1.dot(n2) < prm_.flip_max_dihedral_cos * l1 * l2) continue;  // a crease: keep it
      if (m_.aniso) {
        // metric Delaunay: flip when the two angles facing the edge, measured
        // in the mean metric of the four vertices, add up to more than pi
        // (valence 6 is not what a stretched mesh should aim for)
        const int q4[4] = {a, b, c, d};
        auto ip = [&](const V3& u, const V3& w) {
          double s = 0;
          for (int v : q4) s += m_.inner(v, u, w);
          return s;
        };
        auto angle = [&](int o) {
          const V3 u = m_.P[a] - m_.P[o], w = m_.P[b] - m_.P[o];
          const double den = std::sqrt(std::max(ip(u, u) * ip(w, w), 1e-300));
          return std::acos(std::max(-1.0, std::min(1.0, ip(u, w) / den)));
        };
        if (angle(c) + angle(d) <= 3.14159265358979323846 + 1e-9) continue;
      } else {
        auto tgt = [&](int v) { return m_.boundary_vertex(v) ? 4 : 6; };
        // valence = number of neighbours: faces + 1 on the border, faces inside
        auto va_ = [&](int v) { return m_.boundary_vertex(v) ? static_cast<int>(m_.VF[v].size()) + 1 : static_cast<int>(m_.VF[v].size()); };
        const int A = va_(a), B = va_(b), C = va_(c), D = va_(d);
        const int before = std::abs(A - tgt(a)) + std::abs(B - tgt(b)) + std::abs(C - tgt(c)) + std::abs(D - tgt(d));
        const int after = std::abs(A - 1 - tgt(a)) + std::abs(B - 1 - tgt(b)) + std::abs(C + 1 - tgt(c)) +
                          std::abs(D + 1 - tgt(d));
        if (after >= before) continue;
      }
      // the new triangles (c, a, d) and (d, b, c) must face the same way as the old
      const V3 m1 = (m_.P[a] - m_.P[c]).cross(m_.P[d] - m_.P[c]);
      const V3 m2 = (m_.P[b] - m_.P[d]).cross(m_.P[c] - m_.P[d]);
      const V3 ref = n1 * (1.0 / l1) + n2 * (1.0 / l2);
      if (m1.dot(ref) <= 0 || m2.dot(ref) <= 0 || m1.dot(m2) <= 0) continue;
      m_.kill_face(f1);
      m_.kill_face(f2);
      m_.add_face(c, a, d);
      m_.add_face(d, b, c);
    }
  }

  // ---- tangential relaxation (the normal component is left to projection) --
  void smooth_tangential() {
    const int n = static_cast<int>(m_.P.size());
    std::vector<V3> np(m_.P);
    std::vector<char> border(n, 0);
    for (int v = 0; v < n; ++v)
      if (!m_.vdead[v] && !m_.VF[v].empty()) border[v] = m_.boundary_vertex(v);
    parallel_for(n, [&](int v) {
      if (m_.vdead[v] || m_.VF[v].empty() || border[v]) return;
      std::vector<int> nb;
      m_.neighbours(v, nb);
      if (nb.empty()) return;
      // area-weighted centroid of the incident faces, each face weighted by
      // its area over its target size squared (Dunyach): vertices drift toward
      // where the field asks for smaller triangles, not just to the 1-ring mean
      V3 c;
      if (m_.aniso) {
        // the point that minimises the sum of squared METRIC lengths of the
        // edges to the neighbours (each edge in the mean metric of its ends)
        double S[6] = {0, 0, 0, 0, 0, 0};
        V3 rhs;
        for (int u : nb) {
          double mm[6];
          const double iv = 1.0 / (m_.L[v] * m_.L[v]), iu = 1.0 / (m_.L[u] * m_.L[u]);
          for (int k = 0; k < 6; ++k) mm[k] = 0.5 * (m_.A[v][k] * iv + m_.A[u][k] * iu);
          for (int k = 0; k < 6; ++k) S[k] += mm[k];
          const V3& q = m_.P[u];
          rhs = rhs + V3(mm[0] * q.x + mm[3] * q.y + mm[4] * q.z, mm[3] * q.x + mm[1] * q.y + mm[5] * q.z,
                         mm[4] * q.x + mm[5] * q.y + mm[2] * q.z);
        }
        // S = [[xx xy xz] [xy yy yz] [xz yz zz]]: solve S c = rhs (Cramer)
        const double a11 = S[0], a22 = S[1], a33 = S[2], a12 = S[3], a13 = S[4], a23 = S[5];
        const double c11 = a22 * a33 - a23 * a23, c12 = a13 * a23 - a12 * a33, c13 = a12 * a23 - a13 * a22;
        const double det = a11 * c11 + a12 * c12 + a13 * c13;
        if (!(std::abs(det) > 1e-300)) return;
        const double c22 = a11 * a33 - a13 * a13, c23 = a12 * a13 - a11 * a23, c33 = a11 * a22 - a12 * a12;
        c = V3(c11 * rhs.x + c12 * rhs.y + c13 * rhs.z, c12 * rhs.x + c22 * rhs.y + c23 * rhs.z,
               c13 * rhs.x + c23 * rhs.y + c33 * rhs.z) * (1.0 / det);
      } else {
        double ws = 0;
        for (int f : m_.VF[v]) {
          const auto& t = m_.F[f];
          const V3 cen = (m_.P[t[0]] + m_.P[t[1]] + m_.P[t[2]]) * (1.0 / 3.0);
          const double area = 0.5 * m_.normal(f).norm();
          const double lf = (m_.L[t[0]] + m_.L[t[1]] + m_.L[t[2]]) / 3.0;
          const double w = area / std::max(lf * lf, 1e-30);
          c = c + cen * w;
          ws += w;
        }
        if (ws <= 0) return;
        c = c * (1.0 / ws);
      }
      const V3 nrm = m_.vertex_normal(v);
      V3 d = c - m_.P[v];
      d = d - nrm * nrm.dot(d);
      np[v] = m_.P[v] + d * prm_.smooth;
    });
    m_.P.swap(np);
  }

  // ---- projection onto the reference, and the target length there --
  // The normals are taken BEFORE any vertex of the range moves: a vertex
  // normal reads the neighbours' positions, which other threads are moving, so
  // computing it on the fly made every run differ (and could, rarely, flip a
  // projection onto the other side of a thin sheet and open the mesh).
  void project_range(int lo, int hi) {
    for (int v = lo; v < hi; ++v) {
      if (m_.vdead[v]) continue;
      int tri;
      double u, w0, w1;
      const V3& nv = nrm_[v - nrm_base_];
      V3 q = bvh_.closest(m_.P[v], tri, u, w0, w1, nv.norm() > 0 ? &nv : nullptr);
      if (tri < 0) q = bvh_.closest(m_.P[v], tri, u, w0, w1);
      if (tri < 0) continue;
      m_.P[v] = q;
      const auto& t = RT_[tri];
      m_.L[v] = u * RL_[t[0]] + w0 * RL_[t[1]] + w1 * RL_[t[2]];
      if (m_.aniso)
        for (int k = 0; k < 6; ++k)
          m_.A[v][k] = u * (*RA_)[t[0]][k] + w0 * (*RA_)[t[1]][k] + w1 * (*RA_)[t[2]][k];
    }
  }
  void snapshot_normals(int base, int n) {
    nrm_base_ = base;
    nrm_.assign(n, V3());
    parallel_for(n, [&](int i) {
      const int v = base + i;
      if (!m_.vdead[v] && !m_.VF[v].empty()) nrm_[i] = m_.vertex_normal(v);
    });
  }
  void project_all() {
    const int n = static_cast<int>(m_.P.size());
    snapshot_normals(0, n);
    parallel_for_ranges(n, [&](int lo, int hi) { project_range(lo, hi); });
    projected_ = n;
  }
  void project_new() {
    const int n = static_cast<int>(m_.P.size());
    if (n > projected_) {
      const int base = projected_;
      snapshot_normals(base, n - base);
      parallel_for_ranges(n - base, [&](int lo, int hi) { project_range(base + lo, base + hi); });
    }
    projected_ = n;
  }

  // ---- helpers --
  void collect_edges(std::vector<std::pair<int, int>>& out) {
    out.clear();
    std::unordered_set<std::int64_t> seen;
    seen.reserve(m_.F.size() * 2);
    const std::int64_t N = static_cast<std::int64_t>(m_.P.size()) + 1;
    for (size_t f = 0; f < m_.F.size(); ++f) {
      if (m_.fdead[f]) continue;
      for (int k = 0; k < 3; ++k) {
        int a = m_.F[f][k], b = m_.F[f][(k + 1) % 3];
        if (a > b) std::swap(a, b);
        if (seen.insert(a * N + b).second) out.push_back({a, b});
      }
    }
  }
  i64 alive_faces() const {
    i64 n = 0;
    for (char d : m_.fdead) n += !d;
    return n;
  }
  template <class Fn> static void parallel_for(int n, Fn fn) {
    parallel_for_ranges(n, [&](int lo, int hi) { for (int i = lo; i < hi; ++i) fn(i); });
  }
  template <class Fn> static void parallel_for_ranges(int n, Fn fn) {
    const int hw = std::max(1u, std::thread::hardware_concurrency());
    const int nt = std::min(hw, std::max(1, n / 2000));
    if (nt <= 1) { fn(0, n); return; }
    std::vector<std::thread> ts;
    const int chunk = (n + nt - 1) / nt;
    for (int t = 0; t < nt; ++t) {
      const int lo = t * chunk, hi = std::min(n, lo + chunk);
      if (lo < hi) ts.emplace_back([=, &fn] { fn(lo, hi); });
    }
    for (auto& th : ts) th.join();
  }

  RMesh& m_;
  const BVH& bvh_;
  const std::vector<V3>& RP_;
  const std::vector<std::array<i64, 3>>& RT_;
  const std::vector<double>& RL_;
  Params prm_;
  const std::vector<std::array<double, 6>>* RA_;
  int projected_ = 0;
  std::vector<V3> nrm_;   // vertex normals of the range being projected
  int nrm_base_ = 0;
  std::vector<int> tmp1_, tmp2_, tmp3_;
};

struct Result {
  std::vector<double> V;
  std::vector<i64> F;
  i64 dropped = 0;
};

}  // namespace remesh
}  // namespace autouv

using namespace autouv;
using namespace autouv::remesh;

// Remesh the start mesh (V0, F0) toward the sizing field LR given on the
// reference surface (VR, FR), projecting onto it. AR (nvr x 6: xx yy zz xy xz
// yz, or null) makes it anisotropic: metric A / L^2. Returns an opaque result
// (fetch with autouv_remesh_sizes / autouv_remesh_fetch, release with
// autouv_remesh_free), or null on bad input.
AUTOUV_API void* autouv_remesh_run(const double* V0, i64 nv0, const i64* F0, i64 nf0, const double* VR, i64 nvr,
                                   const i64* FR, i64 nfr, const double* LR, int iters, i64 max_faces,
                                   double smooth, const double* AR) {
  if (nv0 <= 0 || nf0 <= 0 || nvr <= 0 || nfr <= 0) return nullptr;
  std::vector<V3> RP(nvr);
  for (i64 i = 0; i < nvr; ++i) RP[i] = {VR[3 * i], VR[3 * i + 1], VR[3 * i + 2]};
  std::vector<std::array<i64, 3>> RT(nfr);
  for (i64 i = 0; i < nfr; ++i) RT[i] = {FR[3 * i], FR[3 * i + 1], FR[3 * i + 2]};
  std::vector<double> RL(LR, LR + nvr);
  BVH bvh(RP, RT);

  std::vector<std::array<double, 6>> RA;
  if (AR) {
    RA.resize(nvr);
    for (i64 i = 0; i < nvr; ++i)
      for (int k = 0; k < 6; ++k) RA[i][k] = AR[6 * i + k];
  }
  RMesh m;
  m.aniso = AR != nullptr;
  for (i64 i = 0; i < nv0; ++i) m.add_vertex({V0[3 * i], V0[3 * i + 1], V0[3 * i + 2]}, 1.0);
  auto* res = new Result();
  // keep only faces a manifold can hold: each directed edge used once
  std::unordered_set<std::int64_t> used;
  const std::int64_t N = nv0 + 1;
  for (i64 f = 0; f < nf0; ++f) {
    const int a = static_cast<int>(F0[3 * f]), b = static_cast<int>(F0[3 * f + 1]), c = static_cast<int>(F0[3 * f + 2]);
    if (a == b || b == c || a == c) { ++res->dropped; continue; }
    const std::int64_t e1 = a * N + b, e2 = b * N + c, e3 = c * N + a;
    if (used.count(e1) || used.count(e2) || used.count(e3)) { ++res->dropped; continue; }
    used.insert(e1); used.insert(e2); used.insert(e3);
    m.add_face(a, b, c);
  }
  Params prm;
  prm.iters = std::max(1, iters);
  prm.max_faces = max_faces > 0 ? max_faces : prm.max_faces;
  prm.smooth = smooth;
  Remesher(m, bvh, RP, RT, RL, prm, AR ? &RA : nullptr).run();

  // compact
  std::vector<int> remap(m.P.size(), -1);
  for (size_t f = 0; f < m.F.size(); ++f) {
    if (m.fdead[f]) continue;
    for (int v : m.F[f]) {
      if (remap[v] < 0) {
        remap[v] = static_cast<int>(res->V.size() / 3);
        res->V.push_back(m.P[v].x);
        res->V.push_back(m.P[v].y);
        res->V.push_back(m.P[v].z);
      }
      res->F.push_back(remap[v]);
    }
  }
  return res;
}

// Unsigned distance from each of the np points P to the surface (V, F),
// written to out (np doubles). Auto Retopo's smart density measures its error
// both ways with it (adaptive.py). Returns 0, or -1 on bad input.
AUTOUV_API int autouv_closest_dist(const double* P, i64 np, const double* V, i64 nv, const i64* F, i64 nf,
                                   double* out) {
  if (np < 0 || nv <= 0 || nf <= 0) return -1;
  std::vector<V3> RP(nv);
  for (i64 i = 0; i < nv; ++i) RP[i] = {V[3 * i], V[3 * i + 1], V[3 * i + 2]};
  std::vector<std::array<i64, 3>> RT(nf);
  for (i64 i = 0; i < nf; ++i) {
    RT[i] = {F[3 * i], F[3 * i + 1], F[3 * i + 2]};
    for (i64 k : RT[i])
      if (k < 0 || k >= nv) return -1;
  }
  BVH bvh(RP, RT);
  const int n = static_cast<int>(np);
  const int hw = std::max(1u, std::thread::hardware_concurrency());
  const int nt = std::min(hw, std::max(1, n / 2000));
  auto work = [&](int lo, int hi) {
    for (int i = lo; i < hi; ++i) {
      const V3 p{P[3 * i], P[3 * i + 1], P[3 * i + 2]};
      int tri;
      double u, v, w;
      const V3 q = bvh.closest(p, tri, u, v, w);
      out[i] = tri < 0 ? -1.0 : (q - p).norm();
    }
  };
  if (nt <= 1) {
    work(0, n);
  } else {
    std::vector<std::thread> ts;
    const int chunk = (n + nt - 1) / nt;
    for (int t = 0; t < nt; ++t) {
      const int lo = t * chunk, hi = std::min(n, lo + chunk);
      if (lo < hi) ts.emplace_back(work, lo, hi);
    }
    for (auto& th : ts) th.join();
  }
  return 0;
}

AUTOUV_API void autouv_remesh_sizes(void* h, i64* nv, i64* nf, i64* dropped) {
  auto* r = static_cast<Result*>(h);
  *nv = static_cast<i64>(r->V.size() / 3);
  *nf = static_cast<i64>(r->F.size() / 3);
  *dropped = r->dropped;
}

AUTOUV_API void autouv_remesh_fetch(void* h, double* V, i64* F) {
  auto* r = static_cast<Result*>(h);
  std::copy(r->V.begin(), r->V.end(), V);
  std::copy(r->F.begin(), r->F.end(), F);
}

AUTOUV_API void autouv_remesh_free(void* h) { delete static_cast<Result*>(h); }
