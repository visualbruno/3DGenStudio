// param.parameterize_chart and the topology it needs (topology.py), in C++:
// make a chart manifold (split_corners), measure it (topology), cut it to a
// disk (make_disk: slit / join holes / cut graph), flatten every variant
// (flatten_best) and keep the best. One call per chart instead of dozens of
// small numpy operations.
//
// Vertex numbering follows scipy's connected_components, which labels
// components in the order of their smallest node, so new vertex ids match the
// Python ones. Ties between exactly equal path costs in Dijkstra or the
// spanning tree may be broken differently (real-valued edge lengths make that
// rare).

#include "kernels.hpp"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <limits>
#include <numeric>
#include <queue>
#include <string>
#include <tuple>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace autouv {
namespace {

constexpr double kPi = 3.14159265358979323846;
constexpr double kInf = std::numeric_limits<double>::infinity();

struct UnionFind {
  std::vector<i64> p;
  explicit UnionFind(i64 n) : p(n) { std::iota(p.begin(), p.end(), 0); }
  i64 find(i64 x) {
    while (p[x] != x) { p[x] = p[p[x]]; x = p[x]; }
    return x;
  }
  void unite(i64 a, i64 b) {
    a = find(a); b = find(b);
    if (a != b) p[std::max(a, b)] = std::min(a, b);
  }
  // scipy-style labels: components numbered in the order of their smallest node
  i64 labels(std::vector<i64>& lab, std::vector<i64>* first = nullptr) {
    const i64 n = static_cast<i64>(p.size());
    lab.assign(n, -1);
    std::vector<i64> id_of_root(n, -1);
    i64 next = 0;
    for (i64 x = 0; x < n; ++x) {
      const i64 r = find(x);
      if (id_of_root[r] < 0) {
        id_of_root[r] = next++;
        if (first) first->push_back(x);
      }
      lab[x] = id_of_root[r];
    }
    return next;
  }
};

// topology.face_normals (unit; zero-length normals stay zero)
std::vector<double> face_normals(const std::vector<double>& lv, const std::vector<i64>& lf) {
  const i64 F = static_cast<i64>(lf.size() / 3);
  std::vector<double> fn(3 * F);
  for (i64 t = 0; t < F; ++t) {
    const double* a = &lv[3 * lf[3 * t]];
    const double* b = &lv[3 * lf[3 * t + 1]];
    const double* c = &lv[3 * lf[3 * t + 2]];
    const double e1[3] = {b[0] - a[0], b[1] - a[1], b[2] - a[2]};
    const double e2[3] = {c[0] - a[0], c[1] - a[1], c[2] - a[2]};
    double n[3] = {e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2],
                   e1[0] * e2[1] - e1[1] * e2[0]};
    double ln = std::sqrt(n[0] * n[0] + n[1] * n[1] + n[2] * n[2]);
    if (ln == 0) ln = 1.0;
    for (int k = 0; k < 3; ++k) fn[3 * t + k] = n[k] / ln;
  }
  return fn;
}

inline i64 half_a(const std::vector<i64>& lf, i64 h) { return lf[h]; }
inline i64 half_b(const std::vector<i64>& lf, i64 h) { return lf[(h / 3) * 3 + (h % 3 + 1) % 3]; }
inline i64 corner_end(i64 h) { return (h / 3) * 3 + (h % 3 + 1) % 3; }

// half-edges grouped by undirected edge key: stable order inside each group
struct EdgeGroups {
  std::vector<i64> order, starts, counts, key;  // key per half-edge
};

EdgeGroups group_edges(const std::vector<i64>& lf, i64 n_verts) {
  EdgeGroups g;
  const i64 H = static_cast<i64>(lf.size());
  g.key.resize(H);
  for (i64 h = 0; h < H; ++h) {
    const i64 a = half_a(lf, h), b = half_b(lf, h);
    g.key[h] = std::min(a, b) * n_verts + std::max(a, b);
  }
  g.order.resize(H);
  std::iota(g.order.begin(), g.order.end(), 0);
  std::stable_sort(g.order.begin(), g.order.end(), [&](i64 x, i64 y) { return g.key[x] < g.key[y]; });
  for (i64 i = 0; i < H; ++i)
    if (i == 0 || g.key[g.order[i]] != g.key[g.order[i - 1]]) g.starts.push_back(i);
  for (size_t s = 0; s < g.starts.size(); ++s) {
    const i64 end = s + 1 < g.starts.size() ? g.starts[s + 1] : H;
    g.counts.push_back(end - g.starts[s]);
  }
  return g;
}

struct Split {
  std::vector<i64> lf, orig;
  i64 n_comp = 0;
};

// topology.split_corners
Split split_corners(const std::vector<i64>& lf, i64 n_verts, const std::vector<double>& normals,
                    const std::unordered_set<i64>* cut_keys) {
  const i64 F = static_cast<i64>(lf.size() / 3);
  const EdgeGroups g = group_edges(lf, n_verts);
  std::vector<i64> h1, h2;
  for (size_t s = 0; s < g.starts.size(); ++s)
    if (g.counts[s] == 2) {
      h1.push_back(g.order[g.starts[s]]);
      h2.push_back(g.order[g.starts[s] + 1]);
    }
  // edges shared by 3+ faces: glue the most coplanar opposite-winding pairs
  std::vector<i64> x1, x2;
  for (size_t s = 0; s < g.starts.size(); ++s) {
    if (g.counts[s] <= 2) continue;
    std::vector<i64> hs(g.order.begin() + g.starts[s], g.order.begin() + g.starts[s] + g.counts[s]);
    std::vector<std::tuple<double, i64, i64>> cand;
    for (size_t i = 0; i < hs.size(); ++i)
      for (size_t j = i + 1; j < hs.size(); ++j) {
        const i64 hi = hs[i], hj = hs[j];
        if (half_a(lf, hi) == half_b(lf, hj)) {
          const double* ni = &normals[3 * (hi / 3)];
          const double* nj = &normals[3 * (hj / 3)];
          const double d = ni[0] * nj[0] + ni[1] * nj[1] + ni[2] * nj[2];
          cand.emplace_back(-d, hi, hj);
        }
      }
    std::sort(cand.begin(), cand.end());
    std::unordered_set<i64> used;
    for (const auto& c : cand) {
      const i64 hi = std::get<1>(c), hj = std::get<2>(c);
      if (used.count(hi) || used.count(hj)) continue;
      used.insert(hi);
      used.insert(hj);
      x1.push_back(hi);
      x2.push_back(hj);
    }
  }
  h1.insert(h1.end(), x1.begin(), x1.end());
  h2.insert(h2.end(), x2.begin(), x2.end());
  if (cut_keys && !cut_keys->empty()) {
    std::vector<i64> k1, k2;
    for (size_t i = 0; i < h1.size(); ++i)
      if (!cut_keys->count(g.key[h1[i]])) { k1.push_back(h1[i]); k2.push_back(h2[i]); }
    h1.swap(k1);
    h2.swap(k2);
  }
  std::vector<i64> lab, first;
  auto glue = [&]() {
    UnionFind corners(3 * F);
    for (size_t i = 0; i < h1.size(); ++i) {
      const i64 a1 = h1[i], a2 = h2[i];
      const bool same_dir = half_a(lf, a1) == half_a(lf, a2);
      const i64 s1 = a1, e1 = corner_end(a1), s2 = a2, e2 = corner_end(a2);
      corners.unite(s1, same_dir ? s2 : e2);
      corners.unite(e1, same_dir ? e2 : s2);
    }
    first.clear();
    corners.labels(lab, &first);
  };
  glue();
  // Every edge of the result must have at most two faces: an edge where two
  // crossing sheets ended up on the same two vertices is opened (no pair glued
  // there) and the corners re-derived (topology.split_corners).
  for (int round = 0; round < 4 && !h1.empty(); ++round) {
    const i64 nn = static_cast<i64>(first.size());
    std::unordered_map<i64, int> cnt;
    for (i64 h = 0; h < 3 * F; ++h) {
      const i64 p = lab[h], q = lab[corner_end(h)];
      ++cnt[std::min(p, q) * nn + std::max(p, q)];
    }
    std::unordered_set<i64> bad;
    for (i64 h = 0; h < 3 * F; ++h) {
      const i64 p = lab[h], q = lab[corner_end(h)];
      if (cnt[std::min(p, q) * nn + std::max(p, q)] > 2) bad.insert(g.key[h]);
    }
    if (bad.empty()) break;
    std::vector<i64> k1, k2;
    for (size_t i = 0; i < h1.size(); ++i)
      if (!bad.count(g.key[h1[i]])) { k1.push_back(h1[i]); k2.push_back(h2[i]); }
    if (k1.size() == h1.size()) break;
    h1.swap(k1);
    h2.swap(k2);
    glue();
  }
  UnionFind faces(F);
  for (size_t i = 0; i < h1.size(); ++i) faces.unite(h1[i] / 3, h2[i] / 3);
  Split out;
  out.lf = lab;  // corner c -> new vertex id
  out.orig.resize(first.size());
  for (size_t i = 0; i < first.size(); ++i) out.orig[i] = lf[first[i]];
  std::vector<i64> flab;
  out.n_comp = faces.labels(flab);
  return out;
}

struct Topo {
  i64 n_verts = 0, n_edges = 0, n_faces = 0, euler = 0;
  std::vector<std::vector<i64>> loops;  // vertex sets, ascending; ordered by smallest vertex
  std::vector<i64> e_lo, e_hi, e_count, e_f1, e_f2;
  i64 n_loops() const { return static_cast<i64>(loops.size()); }
  i64 genus() const {  // Python floor division
    const i64 x = 2 - n_loops() - euler;
    return x >= 0 ? x / 2 : -((-x + 1) / 2);
  }
  bool is_disk() const { return euler == 1 && n_loops() == 1; }
};

// topology.topology
Topo topology(const std::vector<i64>& lf, i64 n_verts) {
  Topo t;
  t.n_verts = n_verts;
  t.n_faces = static_cast<i64>(lf.size() / 3);
  const EdgeGroups g = group_edges(lf, n_verts);
  const size_t E = g.starts.size();
  t.e_lo.resize(E); t.e_hi.resize(E); t.e_count.resize(E);
  t.e_f1.assign(E, -1); t.e_f2.assign(E, -1);
  UnionFind bnd(n_verts);
  std::vector<char> on_bnd(n_verts, 0);
  for (size_t s = 0; s < E; ++s) {
    const i64 h = g.order[g.starts[s]];
    const i64 a = half_a(lf, h), b = half_b(lf, h);
    t.e_lo[s] = std::min(a, b);
    t.e_hi[s] = std::max(a, b);
    t.e_count[s] = g.counts[s];
    if (g.counts[s] == 2) {
      t.e_f1[s] = h / 3;
      t.e_f2[s] = g.order[g.starts[s] + 1] / 3;
    } else if (g.counts[s] == 1) {
      bnd.unite(t.e_lo[s], t.e_hi[s]);
      on_bnd[t.e_lo[s]] = on_bnd[t.e_hi[s]] = 1;
    }
  }
  std::vector<i64> lab;
  bnd.labels(lab);
  std::vector<i64> loop_of_label(n_verts, -1);
  for (i64 v = 0; v < n_verts; ++v) {
    if (!on_bnd[v]) continue;
    if (loop_of_label[lab[v]] < 0) {
      loop_of_label[lab[v]] = static_cast<i64>(t.loops.size());
      t.loops.emplace_back();
    }
    t.loops[loop_of_label[lab[v]]].push_back(v);
  }
  t.n_edges = static_cast<i64>(E);
  t.euler = n_verts - t.n_edges + t.n_faces;
  return t;
}

// topology.edge_costs
std::vector<double> edge_costs(const std::vector<double>& lv, const std::vector<i64>& lf, const Topo& t,
                               const std::vector<double>* w) {
  const size_t E = t.e_lo.size();
  std::vector<double> cost(E);
  std::vector<double> fn;
  bool any_inner = false;
  for (size_t e = 0; e < E; ++e) any_inner = any_inner || t.e_f1[e] >= 0;
  if (any_inner) fn = face_normals(lv, lf);
  for (size_t e = 0; e < E; ++e) {
    const double* a = &lv[3 * t.e_lo[e]];
    const double* b = &lv[3 * t.e_hi[e]];
    const double dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
    double c = std::sqrt(dx * dx + dy * dy + dz * dz);
    if (w) c *= 0.5 * ((*w)[t.e_lo[e]] + (*w)[t.e_hi[e]]);
    if (t.e_f1[e] >= 0) {
      const double* n1 = &fn[3 * t.e_f1[e]];
      const double* n2 = &fn[3 * t.e_f2[e]];
      const double d = std::min(std::max(n1[0] * n2[0] + n1[1] * n2[1] + n1[2] * n2[2], -1.0), 1.0);
      const double dih = std::acos(d);
      c /= 1.0 + 2.0 * std::min(std::max(dih / (kPi / 3), 0.0), 1.0);
    }
    cost[e] = std::max(c, 1e-12);
  }
  return cost;
}

struct Graph {  // symmetric adjacency (CSR)
  std::vector<i64> start, to;
  std::vector<double> w;
};

Graph vertex_graph(const Topo& t, const std::vector<double>& cost) {
  Graph g;
  const i64 n = t.n_verts;
  std::vector<i64> deg(n + 1, 0);
  for (size_t e = 0; e < cost.size(); ++e) { ++deg[t.e_lo[e]]; ++deg[t.e_hi[e]]; }
  g.start.assign(n + 1, 0);
  for (i64 v = 0; v < n; ++v) g.start[v + 1] = g.start[v] + deg[v];
  g.to.resize(g.start[n]);
  g.w.resize(g.start[n]);
  std::vector<i64> fill(g.start.begin(), g.start.end() - 1);
  for (size_t e = 0; e < cost.size(); ++e) {
    const i64 a = t.e_lo[e], b = t.e_hi[e];
    g.to[fill[a]] = b; g.w[fill[a]++] = cost[e];
    g.to[fill[b]] = a; g.w[fill[b]++] = cost[e];
  }
  return g;
}

// scipy dijkstra (min_only over several sources): distances and predecessors
void dijkstra(const Graph& g, const std::vector<i64>& sources, std::vector<double>& dist,
              std::vector<i64>& pred) {
  const i64 n = static_cast<i64>(g.start.size()) - 1;
  dist.assign(n, kInf);
  pred.assign(n, -9999);
  using Item = std::pair<double, i64>;
  std::priority_queue<Item, std::vector<Item>, std::greater<Item>> pq;
  for (i64 s : sources)
    if (dist[s] != 0.0) { dist[s] = 0.0; pq.emplace(0.0, s); }
  while (!pq.empty()) {
    const auto [d, v] = pq.top();
    pq.pop();
    if (d > dist[v]) continue;
    for (i64 k = g.start[v]; k < g.start[v + 1]; ++k) {
      const i64 u = g.to[k];
      const double nd = d + g.w[k];
      if (nd < dist[u]) { dist[u] = nd; pred[u] = v; pq.emplace(nd, u); }
    }
  }
}

std::vector<i64> path_to(const std::vector<i64>& pred, i64 end) {
  std::vector<i64> out{end};
  while (pred[out.back()] >= 0) out.push_back(pred[out.back()]);
  return out;
}

void path_keys(const std::vector<i64>& path, i64 n, std::vector<i64>& keys) {
  for (size_t i = 0; i + 1 < path.size(); ++i)
    keys.push_back(std::min(path[i], path[i + 1]) * n + std::max(path[i], path[i + 1]));
}

i64 argmax_finite(std::vector<double> d) {
  for (double& x : d) if (!std::isfinite(x)) x = -1;
  return static_cast<i64>(std::max_element(d.begin(), d.end()) - d.begin());
}

// topology._slit: one cut between the two points farthest apart
std::vector<i64> slit(const Topo& t, const Graph& g) {
  std::vector<double> dist;
  std::vector<i64> pred;
  dijkstra(g, {0}, dist, pred);
  const i64 a = argmax_finite(dist);
  dijkstra(g, {a}, dist, pred);
  const i64 b = argmax_finite(dist);
  std::vector<i64> keys;
  path_keys(path_to(pred, b), t.n_verts, keys);
  return keys;
}

// topology._join_loops: every boundary loop joined to the longest one
std::vector<i64> join_loops(const Topo& t, const Graph& g) {
  const i64 n = t.n_verts;
  std::vector<std::vector<i64>> loops = t.loops;
  std::stable_sort(loops.begin(), loops.end(),
                   [](const std::vector<i64>& x, const std::vector<i64>& y) { return x.size() > y.size(); });
  std::vector<i64> loop_of(n, -1);
  for (size_t i = 0; i < loops.size(); ++i)
    for (i64 v : loops[i]) loop_of[v] = static_cast<i64>(i);
  std::vector<char> joined(loops.size(), 0);
  joined[0] = 1;
  std::vector<i64> tree = loops[0], keys;
  std::vector<double> dist;
  std::vector<i64> pred;
  while (std::find(joined.begin(), joined.end(), 0) != joined.end()) {
    dijkstra(g, tree, dist, pred);
    i64 tgt = -1;
    for (i64 v = 0; v < n; ++v)
      if (loop_of[v] >= 0 && !joined[loop_of[v]] && std::isfinite(dist[v]) &&
          (tgt < 0 || dist[v] < dist[tgt]))
        tgt = v;
    if (tgt < 0) break;
    const std::vector<i64> path = path_to(pred, tgt);
    path_keys(path, n, keys);
    const i64 li = loop_of[tgt];
    joined[li] = 1;
    tree.insert(tree.end(), path.begin(), path.end());
    tree.insert(tree.end(), loops[li].begin(), loops[li].end());
  }
  return keys;
}

// topology._cut_graph: dual maximum spanning tree + leaf pruning
std::vector<i64> cut_graph(const Topo& t, const std::vector<double>& cost) {
  const i64 n = t.n_verts, F = t.n_faces;
  std::vector<i64> inner;
  for (size_t e = 0; e < t.e_f1.size(); ++e)
    if (t.e_f1[e] >= 0) inner.push_back(static_cast<i64>(e));
  // one dual edge per face pair (the first in pair-key order)
  std::vector<i64> pk(inner.size());
  for (size_t i = 0; i < inner.size(); ++i) {
    const i64 f1 = t.e_f1[inner[i]], f2 = t.e_f2[inner[i]];
    pk[i] = std::min(f1, f2) * F + std::max(f1, f2);
  }
  std::vector<i64> ord(inner.size());
  std::iota(ord.begin(), ord.end(), 0);
  std::stable_sort(ord.begin(), ord.end(), [&](i64 x, i64 y) { return pk[x] < pk[y]; });
  std::vector<i64> first;
  for (size_t i = 0; i < ord.size(); ++i)
    if (i == 0 || pk[ord[i]] != pk[ord[i - 1]]) first.push_back(ord[i]);
  std::vector<char> in_tree(inner.size(), 0);
  if (!first.empty()) {
    double cmax = -kInf;
    for (i64 i : first) cmax = std::max(cmax, cost[inner[i]]);
    // Kruskal on wgt = (max - c) + tiny: a minimum tree of it keeps the
    // expensive edges glued
    std::vector<std::pair<double, i64>> ew;
    for (i64 i : first) ew.emplace_back((cmax - cost[inner[i]]) + 1e-9 * (cmax + 1.0), i);
    std::stable_sort(ew.begin(), ew.end(),
                     [](const auto& x, const auto& y) { return x.first < y.first; });
    UnionFind uf(F);
    for (const auto& [w, i] : ew) {
      const i64 a = uf.find(t.e_f1[inner[i]]), b = uf.find(t.e_f2[inner[i]]);
      if (a != b) { uf.unite(a, b); in_tree[i] = 1; }
    }
  }
  std::vector<i64> cand;
  for (size_t i = 0; i < inner.size(); ++i)
    if (!in_tree[i]) cand.push_back(inner[i]);
  std::vector<i64> anchor(n, 0);
  for (size_t e = 0; e < t.e_count.size(); ++e)
    if (t.e_count[e] == 1) { ++anchor[t.e_lo[e]]; ++anchor[t.e_hi[e]]; }
  std::vector<char> alive(cand.size(), 1);
  std::vector<i64> deg(n);
  while (true) {
    deg = anchor;
    for (size_t i = 0; i < cand.size(); ++i)
      if (alive[i]) { ++deg[t.e_lo[cand[i]]]; ++deg[t.e_hi[cand[i]]]; }
    bool any = false;
    std::vector<char> leaf(cand.size(), 0);
    for (size_t i = 0; i < cand.size(); ++i)
      if (alive[i] && (deg[t.e_lo[cand[i]]] == 1 || deg[t.e_hi[cand[i]]] == 1)) { leaf[i] = 1; any = true; }
    if (!any) break;
    for (size_t i = 0; i < cand.size(); ++i)
      if (leaf[i]) alive[i] = 0;
  }
  std::vector<i64> keys;
  for (size_t i = 0; i < cand.size(); ++i)
    if (alive[i]) keys.push_back(t.e_lo[cand[i]] * n + t.e_hi[cand[i]]);
  return keys;
}

// topology.disk_cuts -> keys and the kind of cut ("disk" / "slit" / "holes" /
// "handles" / "skip")
std::vector<i64> disk_cuts(const std::vector<double>& lv, const std::vector<i64>& lf, const Topo& t,
                           const std::vector<double>* w, bool holes, std::string& kind) {
  if (t.is_disk()) { kind = "disk"; return {}; }
  const std::vector<double> cost = edge_costs(lv, lf, t, w);
  const Graph g = vertex_graph(t, cost);
  const i64 x = 2 - t.n_loops() - t.euler;
  if (t.genus() <= 0 && ((x % 2) + 2) % 2 == 0) {
    if (t.n_loops() == 0) { kind = "slit"; return slit(t, g); }
    if (!holes) { kind = "skip"; return {}; }
    kind = "holes";
    return join_loops(t, g);
  }
  std::vector<i64> keys = cut_graph(t, cost);
  if (t.n_loops() == 0 && keys.empty()) { kind = "slit"; return slit(t, g); }
  kind = "handles";
  return keys;
}

std::vector<double> gather_rows(const std::vector<double>& src, const std::vector<i64>& idx, int cols) {
  std::vector<double> out(idx.size() * cols);
  for (size_t i = 0; i < idx.size(); ++i)
    for (int k = 0; k < cols; ++k) out[cols * i + k] = src[cols * idx[i] + k];
  return out;
}

struct DiskResult {
  std::vector<i64> lf, orig;
  std::string kind;
  i64 n_cut = 0;
};

// topology.make_disk
DiskResult make_disk(const std::vector<double>& lv, const std::vector<i64>& lf,
                     const std::vector<double>* weight, bool holes = true, int max_rounds = 3) {
  const i64 n0 = static_cast<i64>(lv.size() / 3);
  std::vector<i64> orig_total(n0);
  std::iota(orig_total.begin(), orig_total.end(), 0);
  std::vector<i64> cur_lf = lf;
  std::vector<double> cur_lv = lv, cur_w;
  if (weight) cur_w = *weight;
  std::vector<std::string> kinds;
  i64 n_cut = 0;
  auto unchanged = [&](const char* kind) {
    DiskResult r;
    r.lf = lf;
    r.orig.resize(n0);
    std::iota(r.orig.begin(), r.orig.end(), 0);
    r.kind = kind;
    return r;
  };
  bool reached = false;
  for (int round = 0; round < max_rounds; ++round) {
    const i64 nv = static_cast<i64>(cur_lv.size() / 3);
    const Topo t = topology(cur_lf, nv);
    if (t.is_disk()) { reached = true; break; }
    std::string kind;
    std::vector<i64> keys = disk_cuts(cur_lv, cur_lf, t, weight ? &cur_w : nullptr, holes, kind);
    if (kind == "skip") return unchanged("skip");
    if (keys.empty()) return unchanged("failed");
    if (std::find(kinds.begin(), kinds.end(), kind) == kinds.end()) kinds.push_back(kind);
    std::unordered_set<i64> ks(keys.begin(), keys.end());
    n_cut += static_cast<i64>(ks.size());
    const Split s = split_corners(cur_lf, nv, face_normals(cur_lv, cur_lf), &ks);
    cur_lf = s.lf;
    cur_lv = gather_rows(cur_lv, s.orig, 3);
    if (weight) cur_w = gather_rows(cur_w, s.orig, 1);
    std::vector<i64> nt(s.orig.size());
    for (size_t i = 0; i < s.orig.size(); ++i) nt[i] = orig_total[s.orig[i]];
    orig_total.swap(nt);
  }
  if (!reached && !topology(cur_lf, static_cast<i64>(cur_lv.size() / 3)).is_disk())
    return unchanged("failed");
  if (kinds.empty()) return unchanged("disk");
  DiskResult r;
  r.lf = cur_lf;
  r.orig = orig_total;
  for (size_t i = 0; i < kinds.size(); ++i) r.kind += (i ? "+" : "") + kinds[i];
  r.n_cut = n_cut;
  return r;
}

struct Variant {
  std::string kind;
  std::vector<double> lv;
  std::vector<i64> lf, uniq;
  i64 n_cut = 0;
};

}  // namespace
}  // namespace autouv

using namespace autouv;

// param.parameterize_chart. Inputs are the WHOLE mesh plus the chart's face ids
// (and optional global per-vertex weights / cut pairs). Outputs, all
// caller-allocated with room for 3 * n_ids vertices:
//   out_uv (V', 2), out_uniq (V',) global vertex ids, out_lf (n_ids, 3),
//   out_nv: V'; out_info: [angle_d, area_d, flips, overlap, cut_edges,
//   components, slit_edges (-1 = no cut pairs)]; out_method 1/2/3;
//   out_kind: NUL-terminated cut kind (64 bytes).
AUTOUV_API int autouv_parameterize_chart(const double* V, i64 nV, const i64* Fg, i64 nF, const i64* ids,
                                         i64 n_ids, int method, int arap_iters, const double* vweight,
                                         int make_disk_flag, int fast, const i64* cut_pairs, i64 n_cut_pairs,
                                         double* out_uv, i64* out_uniq, i64* out_lf, i64* out_nv,
                                         double* out_info, int* out_method, char* out_kind) {
  (void)nV;
  (void)nF;
  // param._chart_local
  std::vector<i64> flat(3 * n_ids);
  for (i64 i = 0; i < n_ids; ++i)
    for (int k = 0; k < 3; ++k) flat[3 * i + k] = Fg[3 * ids[i] + k];
  std::vector<i64> uniq0 = flat;
  std::sort(uniq0.begin(), uniq0.end());
  uniq0.erase(std::unique(uniq0.begin(), uniq0.end()), uniq0.end());
  const i64 n0 = static_cast<i64>(uniq0.size());
  std::vector<i64> lf0(3 * n_ids);
  for (i64 c = 0; c < 3 * n_ids; ++c)
    lf0[c] = std::lower_bound(uniq0.begin(), uniq0.end(), flat[c]) - uniq0.begin();
  std::vector<double> lv0(3 * n0);
  for (i64 i = 0; i < n0; ++i)
    for (int k = 0; k < 3; ++k) lv0[3 * i + k] = V[3 * uniq0[i] + k];

  const std::vector<double> fn = face_normals(lv0, lf0);
  std::unordered_set<i64> cut_keys;
  double slit_edges = -1;
  if (cut_pairs && n_cut_pairs > 0) {
    slit_edges = 0;
    for (i64 i = 0; i < n_cut_pairs; ++i) {
      const auto a = std::lower_bound(uniq0.begin(), uniq0.end(), cut_pairs[2 * i]);
      const auto b = std::lower_bound(uniq0.begin(), uniq0.end(), cut_pairs[2 * i + 1]);
      if (a == uniq0.end() || b == uniq0.end() || *a != cut_pairs[2 * i] || *b != cut_pairs[2 * i + 1])
        continue;
      const i64 pa = a - uniq0.begin(), pb = b - uniq0.begin();
      cut_keys.insert(std::min(pa, pb) * n0 + std::max(pa, pb));
      slit_edges += 1;
    }
  }
  const Split s1 = split_corners(lf0, n0, fn, cut_keys.empty() ? nullptr : &cut_keys);
  std::vector<Variant> variants;
  if (s1.n_comp > 1) {
    variants.push_back({"raw", lv0, lf0, uniq0, 0});
  } else {
    const std::vector<double> lv1 = gather_rows(lv0, s1.orig, 3);
    std::vector<i64> uniq1(s1.orig.size());
    for (size_t i = 0; i < s1.orig.size(); ++i) uniq1[i] = uniq0[s1.orig[i]];
    const Topo t = topology(s1.lf, static_cast<i64>(uniq1.size()));
    if (t.is_disk() || (t.n_loops() > 0 && t.genus() <= 0) || !make_disk_flag)
      variants.push_back({t.is_disk() ? "disk" : "none", lv1, s1.lf, uniq1, 0});
    if (make_disk_flag && !t.is_disk()) {
      std::vector<double> w;
      if (vweight) {
        w.resize(uniq1.size());
        for (size_t i = 0; i < uniq1.size(); ++i) w[i] = vweight[uniq1[i]];
      }
      const DiskResult d = make_disk(lv1, s1.lf, vweight ? &w : nullptr);
      if (d.kind != "failed" && d.kind != "skip" && d.kind != "disk") {
        std::vector<i64> u2(d.orig.size());
        for (size_t i = 0; i < d.orig.size(); ++i) u2[i] = uniq1[d.orig[i]];
        variants.push_back({d.kind, gather_rows(lv1, d.orig, 3), d.lf, u2, d.n_cut});
      }
    }
    if (variants.empty()) variants.push_back({"failed", lv1, s1.lf, uniq1, 0});
  }

  auto run = [&](const Variant& v, Candidate& out) {
    const Mesh m{v.lv.data(), static_cast<i64>(v.lv.size() / 3), v.lf.data(), static_cast<i64>(v.lf.size() / 3)};
    if (fast && (method == kAuto || method == kArap)) {
      if (flatten_best(m, kLscm, 0, out) && out.flips == 0 && out.ov <= kOverlapTol) return true;
    }
    return flatten_best(m, method, arap_iters, out);
  };
  int chosen = -1;
  Candidate best;
  for (size_t i = 0; i < variants.size(); ++i) {
    Candidate c;
    if (!run(variants[i], c)) continue;  // Python would raise; skip instead
    if (chosen < 0) { chosen = static_cast<int>(i); best = std::move(c); continue; }
    const double ps = candidate_score(best), cs = candidate_score(c);
    // prefer the uncut layout unless the cut one is clearly better
    if (c.flips < best.flips || (c.flips == best.flips && cs < 0.9 * ps) || variants[chosen].kind == "failed") {
      chosen = static_cast<int>(i);
      best = std::move(c);
    }
  }
  if (chosen < 0) return -1;
  const Variant& v = variants[chosen];
  const i64 nv = static_cast<i64>(v.uniq.size());
  if (nv > 3 * n_ids) return -2;  // cannot happen: every vertex is a corner
  std::copy(best.uv.begin(), best.uv.end(), out_uv);
  std::copy(v.uniq.begin(), v.uniq.end(), out_uniq);
  std::copy(v.lf.begin(), v.lf.end(), out_lf);
  *out_nv = nv;
  out_info[0] = best.ad;
  out_info[1] = best.ar;
  out_info[2] = static_cast<double>(best.flips);
  out_info[3] = best.ov;
  out_info[4] = static_cast<double>(v.n_cut);
  out_info[5] = static_cast<double>(s1.n_comp);
  out_info[6] = slit_edges;
  *out_method = best.name;
  const size_t nk = std::min<size_t>(v.kind.size(), 63);
  std::memcpy(out_kind, v.kind.data(), nk);
  out_kind[nk] = '\0';
  return 0;
}
