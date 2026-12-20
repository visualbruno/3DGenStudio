// segment.segment in C++: bounded-normal-cone greedy chart growing, then the
// sliver cleanup. Mirrors the Python step by step -- the heap holds the same
// (cost, a, b, version_a, version_b) tuples in the same order, and neighbour
// maps keep Python's dict insertion order, because the cleanup breaks ties in
// that order. Inputs are the mesh's own cached arrays (face normals, areas,
// adjacency and its dihedral angles), so both versions start from the same
// numbers.

#include "kernels.hpp"

#include <algorithm>
#include <cmath>
#include <functional>
#include <queue>
#include <tuple>
#include <unordered_map>
#include <vector>

namespace autouv {
namespace {

constexpr double kPi = 3.14159265358979323846;

// A dict with Python's iteration order: insertion order, a popped key that is
// set again goes to the end.
class OrderedMap {
 public:
  bool contains(i64 k) const { return index_.count(k) != 0; }
  double get(i64 k, double dflt) const {
    auto it = index_.find(k);
    return it == index_.end() ? dflt : vals_[it->second];
  }
  void set(i64 k, double v) {
    auto it = index_.find(k);
    if (it != index_.end()) { vals_[it->second] = v; return; }
    index_[k] = keys_.size();
    keys_.push_back(k);
    vals_.push_back(v);
    live_.push_back(1);
  }
  void pop(i64 k) {
    auto it = index_.find(k);
    if (it == index_.end()) return;
    live_[it->second] = 0;
    index_.erase(it);
    if (++dead_ > 32 && dead_ * 2 > keys_.size()) compact();
  }
  template <class F> void for_each(F f) const {
    for (size_t i = 0; i < keys_.size(); ++i)
      if (live_[i]) f(keys_[i], vals_[i]);
  }
  std::vector<std::pair<i64, double>> items() const {
    std::vector<std::pair<i64, double>> out;
    for_each([&](i64 k, double v) { out.emplace_back(k, v); });
    return out;
  }

 private:
  void compact() {
    std::vector<i64> k;
    std::vector<double> v;
    std::vector<char> l;
    index_.clear();
    for (size_t i = 0; i < keys_.size(); ++i)
      if (live_[i]) {
        index_[keys_[i]] = k.size();
        k.push_back(keys_[i]);
        v.push_back(vals_[i]);
        l.push_back(1);
      }
    keys_.swap(k);
    vals_.swap(v);
    live_.swap(l);
    dead_ = 0;
  }
  std::vector<i64> keys_;
  std::vector<double> vals_;
  std::vector<char> live_;
  std::unordered_map<i64, size_t> index_;
  size_t dead_ = 0;
};

struct Chart {
  std::vector<i64> faces;
  double area = 0;
  double nsum[3] = {0, 0, 0};
  double mean[3] = {0, 0, 0};
  double cone = 0;
  i64 version = 0;
  bool alive = true;
};

inline double dot3(const double* a, const double* b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
inline double angle(const double* a, const double* b) {  // segment._angle
  return std::acos(std::min(1.0, std::max(-1.0, dot3(a, b))));
}
inline double norm3(const double* a) { return std::sqrt(dot3(a, a)); }

}  // namespace
}  // namespace autouv

using namespace autouv;

// segment.segment -> out_labels (F,): chart id per face, 0..K-1. Returns K.
AUTOUV_API i64 autouv_segment(const double* normals, const double* areas, i64 F, const i64* adj,
                              const double* adj_ang, i64 E, const i64* parts, double max_cone_deg,
                              double sharp_weight, i64 min_faces, double min_area_frac,
                              double fold_cap_deg, i64* out_labels) {
  const double max_cone = max_cone_deg * kPi / 180.0;
  double total_area = 0;
  for (i64 i = 0; i < F; ++i) total_area += areas[i];
  const double min_area = min_area_frac * total_area;

  std::vector<Chart> charts(F);
  std::vector<i64> face_chart(F);
  for (i64 i = 0; i < F; ++i) {
    Chart& c = charts[i];
    c.faces = {i};
    c.area = areas[i];
    for (int k = 0; k < 3; ++k) {
      c.nsum[k] = normals[3 * i + k] * areas[i];
      c.mean[k] = normals[3 * i + k];
    }
    face_chart[i] = i;
  }
  std::vector<OrderedMap> nbr(F);
  for (i64 e = 0; e < E; ++e) {
    const i64 a = adj[2 * e], b = adj[2 * e + 1];
    if (parts && parts[a] != parts[b]) continue;
    const double ang = adj_ang[e];
    nbr[a].set(b, std::max(nbr[a].get(b, 0.0), ang));
    nbr[b].set(a, std::max(nbr[b].get(a, 0.0), ang));
  }

  auto merge_cost = [&](i64 a, i64 b) {
    return angle(charts[a].mean, charts[b].mean) + sharp_weight * nbr[a].get(b, 0.0);
  };
  auto exact_cone = [&](const std::vector<i64>& faces, const double* mean) {
    double d = 1e300;
    for (i64 f : faces) d = std::min(d, dot3(&normals[3 * f], mean));
    return std::acos(std::min(std::max(d, -1.0), 1.0));
  };

  using Item = std::tuple<double, i64, i64, i64, i64>;
  std::priority_queue<Item, std::vector<Item>, std::greater<Item>> heap;
  for (i64 a = 0; a < F; ++a)
    nbr[a].for_each([&](i64 b, double) {
      if (a < b) heap.emplace(merge_cost(a, b), a, b, charts[a].version, charts[b].version);
    });

  // ------------------------------------------------------- main merge loop
  std::vector<i64> merged_faces;
  while (!heap.empty()) {
    const auto [cost, a, b, va, vb] = heap.top();
    heap.pop();
    (void)cost;
    Chart& ca = charts[a];
    Chart& cb = charts[b];
    if (!ca.alive || !cb.alive) continue;
    if (ca.version != va || cb.version != vb) continue;  // stale entry
    // try_merge
    double nsum[3] = {ca.nsum[0] + cb.nsum[0], ca.nsum[1] + cb.nsum[1], ca.nsum[2] + cb.nsum[2]};
    const double n = norm3(nsum);
    if (n < 1e-12) continue;
    const double mean[3] = {nsum[0] / n, nsum[1] / n, nsum[2] / n};
    const double bound = std::max(ca.cone + angle(mean, ca.mean), cb.cone + angle(mean, cb.mean));
    merged_faces = ca.faces;
    merged_faces.insert(merged_faces.end(), cb.faces.begin(), cb.faces.end());
    if (!(bound <= max_cone)) {
      if (!(exact_cone(merged_faces, mean) <= max_cone)) continue;  // would bend too much
    }
    // merge b into a
    ca.faces.swap(merged_faces);
    for (i64 f : cb.faces) face_chart[f] = a;
    ca.area += cb.area;
    for (int k = 0; k < 3; ++k) { ca.nsum[k] = nsum[k]; ca.mean[k] = mean[k]; }
    ca.cone = exact_cone(ca.faces, ca.mean);  // exact, so later bounds stay tight
    ca.version += 1;
    cb.alive = false;
    for (const auto& [c, sharp] : nbr[b].items()) {
      if (c == a) continue;
      if (charts[c].alive) {
        nbr[a].set(c, std::max(nbr[a].get(c, 0.0), sharp));
        nbr[c].set(a, std::max(nbr[c].get(a, 0.0), sharp));
        nbr[c].pop(b);
      }
    }
    nbr[a].pop(b);
    cb.faces.clear();
    cb.faces.shrink_to_fit();
    for (const auto& [c, s] : nbr[a].items()) {
      (void)s;
      if (charts[c].alive) heap.emplace(merge_cost(a, c), a, c, charts[a].version, charts[c].version);
    }
  }

  // ------------------------------------------------------- sliver cleanup
  const double cleanup_cap = fold_cap_deg * kPi / 180.0;
  bool changed = true;
  while (changed) {
    changed = false;
    for (i64 cid = 0; cid < F; ++cid) {
      Chart& ch = charts[cid];
      if (!ch.alive) continue;
      if (static_cast<i64>(ch.faces.size()) >= min_faces && ch.area >= min_area) continue;
      std::vector<i64> cands;
      nbr[cid].for_each([&](i64 c, double) {
        if (charts[c].alive) cands.push_back(c);
      });
      if (cands.empty()) continue;
      struct Scored { double cone, cost; i64 c; double mean[3], nsum[3]; };
      std::vector<Scored> scored;
      for (i64 c : cands) {
        const Chart& o = charts[c];
        double ns[3] = {ch.nsum[0] + o.nsum[0], ch.nsum[1] + o.nsum[1], ch.nsum[2] + o.nsum[2]};
        const double n = norm3(ns);
        if (n < 1e-12) continue;
        Scored s;
        for (int k = 0; k < 3; ++k) { s.mean[k] = ns[k] / n; s.nsum[k] = ns[k]; }
        std::vector<i64> u = ch.faces;
        u.insert(u.end(), o.faces.begin(), o.faces.end());
        s.cone = exact_cone(u, s.mean);
        s.cost = merge_cost(cid, c);
        s.c = c;
        scored.push_back(s);
      }
      if (scored.empty()) continue;
      std::stable_sort(scored.begin(), scored.end(), [](const Scored& x, const Scored& y) {
        return std::tie(x.cone, x.cost) < std::tie(y.cone, y.cost);
      });
      const Scored& s = scored[0];
      if (s.cone > cleanup_cap) continue;  // leave this sliver alone rather than fold a chart
      const i64 best = s.c;
      Chart& cb_ = charts[cid];
      Chart& ca_ = charts[best];
      ca_.faces.insert(ca_.faces.end(), cb_.faces.begin(), cb_.faces.end());
      for (i64 f : cb_.faces) face_chart[f] = best;
      ca_.area += cb_.area;
      for (int k = 0; k < 3; ++k) { ca_.nsum[k] = s.nsum[k]; ca_.mean[k] = s.mean[k]; }
      ca_.cone = s.cone;
      ca_.version += 1;
      cb_.alive = false;
      for (const auto& [c, sharp] : nbr[cid].items()) {
        if (c == best || !charts[c].alive) continue;
        nbr[best].set(c, std::max(nbr[best].get(c, 0.0), sharp));
        nbr[c].set(best, std::max(nbr[c].get(best, 0.0), sharp));
        nbr[c].pop(cid);
      }
      nbr[best].pop(cid);
      cb_.faces.clear();
      changed = true;
    }
  }

  // ------------------------------------------------------- relabel 0..K-1
  std::vector<i64> rank(F, -1);
  for (i64 f = 0; f < F; ++f) rank[face_chart[f]] = 0;
  i64 k = 0;
  for (i64 c = 0; c < F; ++c)
    if (rank[c] == 0) rank[c] = k++;
    else rank[c] = -1;
  for (i64 f = 0; f < F; ++f) out_labels[f] = rank[face_chart[f]];
  return k;
}
