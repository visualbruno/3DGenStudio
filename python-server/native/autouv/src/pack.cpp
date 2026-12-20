// pack._attempt's inner search in C++: the lowest (then left-most) position
// where an island's bitmap misses the occupancy grid.
//
// Python finds it two ways: small outlines OR the occupancy shifted under
// each outline pixel; big ones use an FFT correlation. This does the first
// for every island, on bit-packed rows (64 positions per machine word), which
// is exact and, past a few hundred pixels, cheaper than three FFTs.
//
// Exactness: an outline pixel blocked at a position means the bitmap is
// blocked there too, so the first position free for the outline is never later
// than the first free for the whole bitmap. If the whole bitmap collides at
// that first outline-free position (an earlier island inside this one's hole
// region), the search continues from there with every bitmap pixel.

#include "kernels.hpp"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <deque>
#include <vector>

namespace autouv {
namespace {

using u64 = std::uint64_t;

struct Bits {  // row-major bit grid: `words` u64 per row
  int rows = 0, cols = 0, words = 0;
  std::vector<u64> d;
  Bits(int r, int c) : rows(r), cols(c), words((c + 63) / 64), d(static_cast<size_t>(r) * ((c + 63) / 64), 0) {}
  u64* row(int r) { return &d[static_cast<size_t>(r) * words]; }
  const u64* row(int r) const { return &d[static_cast<size_t>(r) * words]; }
  bool get(int r, int c) const { return (row(r)[c >> 6] >> (c & 63)) & 1u; }
  void set(int r, int c) { row(r)[c >> 6] |= u64(1) << (c & 63); }
};

// bits [dx, dx + 64*k) of an occupancy row, as k words
inline u64 shifted_word(const u64* src, int src_words, int dx, int w) {
  const int q = (dx >> 6) + w, s = dx & 63;
  const u64 lo = q < src_words ? src[q] : 0;
  if (s == 0) return lo;
  const u64 hi = q + 1 < src_words ? src[q + 1] : 0;
  return (lo >> s) | (hi << (64 - s));
}

// First position at or after (y0, x0), row-major, where none of `pix` lands on
// an occupied cell. Row by row: each row's blocked bits are the OR of the
// occupancy shifted under every pixel, and a row stops early once all of its
// positions are blocked -- so filled rows cost about one pixel, and rows past
// the answer are never computed.
bool first_free_for(const Bits& occ, const std::vector<std::pair<int, int>>& pix, int H, int W,
                    int y0, int x0, int& y, int& x) {
  const int ww = (W + 63) / 64;
  const u64 last_mask = (W & 63) ? ((u64(1) << (W & 63)) - 1) : ~u64(0);
  std::vector<u64> row(ww);
  for (int r = y0; r < H; ++r) {
    std::fill(row.begin(), row.end(), 0);
    // positions before x0 on the first row are already known to be blocked
    if (r == y0)
      for (int c = 0; c < x0; ++c) row[c >> 6] |= u64(1) << (c & 63);
    bool full = false;
    for (size_t p = 0; p < pix.size() && !full; ++p) {
      const u64* src = occ.row(r + pix[p].first);
      const int dx = pix[p].second;
      full = true;
      for (int k = 0; k < ww; ++k) {
        u64 v = row[k] | shifted_word(src, occ.words, dx, k);
        if (k == ww - 1) v &= last_mask;
        row[k] = v;
        if (v != (k == ww - 1 ? last_mask : ~u64(0))) full = false;
      }
    }
    if (full) continue;
    for (int k = 0; k < ww; ++k) {
      u64 freeb = ~row[k];
      if (k == ww - 1) freeb &= last_mask;
      if (freeb) {
        int z = 0;
        while (!((freeb >> z) & 1u)) ++z;
        y = r;
        x = k * 64 + z;
        return true;
      }
    }
  }
  return false;
}

// The spot for one bitmap: lowest, then left-most (y, x) where it misses occ.
bool find_spot(const Bits& occ, const std::uint8_t* mask, int h, int w, int& out_y, int& out_x) {
  const int n = occ.rows;
  // outline = bitmap pixels with a 4-neighbour outside the bitmap
  // (scipy's binary_erosion with the default cross and a zero border)
  auto at = [&](int r, int c) { return r >= 0 && r < h && c >= 0 && c < w && mask[static_cast<size_t>(r) * w + c]; };
  std::vector<std::pair<int, int>> outline, full;
  for (int r = 0; r < h; ++r)
    for (int c = 0; c < w; ++c) {
      if (!at(r, c)) continue;
      full.emplace_back(r, c);
      if (!at(r - 1, c) || !at(r + 1, c) || !at(r, c - 1) || !at(r, c + 1)) outline.emplace_back(r, c);
    }
  const int H = n - h + 1, W = n - w + 1;
  int y, x;
  if (!first_free_for(occ, outline, H, W, 0, 0, y, x)) return false;
  bool hit = false;
  for (const auto& [r, c] : full)
    if (occ.get(y + r, x + c)) { hit = true; break; }
  // something sits inside the outline there: search on with every pixel
  if (hit && !first_free_for(occ, full, H, W, y, x, y, x)) return false;
  out_y = y;
  out_x = x;
  return true;
}

}  // namespace
}  // namespace autouv

using namespace autouv;

// pack._attempt: place islands in the given order on an n x n grid, each at the
// lowest-topped spot (then left-most) over its candidate bitmaps (turns),
// keeping `pad` cells clear around it (square dilation, like Python's
// maximum_filter over the padded bitmap).
//   n_turns[i]: bitmaps of island i; dims: (h, w) per bitmap, in order;
//   bits: every bitmap's h*w bytes, concatenated.
//   out: (turn, y, x) per island.
// Returns 1 when every island fits, 0 when one does not.
AUTOUV_API int autouv_place(int n, int pad, int n_islands, const int* n_turns, const int* dims,
                            const std::uint8_t* bits, int* out) {
  Bits occ(n, n);
  size_t mi = 0, off = 0;
  for (int i = 0; i < n_islands; ++i) {
    int best_t = -1, best_y = 0, best_x = 0, best_h = 0, best_w = 0;
    long long best_top = 0;
    const std::uint8_t* best_mask = nullptr;
    for (int t = 0; t < n_turns[i]; ++t, ++mi) {
      const int h = dims[2 * mi], w = dims[2 * mi + 1];
      const std::uint8_t* m = bits + off;
      off += static_cast<size_t>(h) * w;
      int y, x;
      if (!find_spot(occ, m, h, w, y, x)) continue;
      const long long top = static_cast<long long>(y) + h;
      if (best_t < 0 || top < best_top || (top == best_top && x < best_x)) {
        best_t = t; best_y = y; best_x = x; best_top = top; best_h = h; best_w = w; best_mask = m;
      }
    }
    if (best_t < 0) return 0;
    for (int r = 0; r < best_h; ++r)
      for (int c = 0; c < best_w; ++c) {
        if (!best_mask[static_cast<size_t>(r) * best_w + c]) continue;
        const int r0 = std::max(best_y + r - pad, 0), r1 = std::min(best_y + r + pad, n - 1);
        const int c0 = std::max(best_x + c - pad, 0), c1 = std::min(best_x + c + pad, n - 1);
        for (int rr = r0; rr <= r1; ++rr)
          for (int cc = c0; cc <= c1; ++cc) occ.set(rr, cc);
      }
    out[3 * i] = best_t;
    out[3 * i + 1] = best_y;
    out[3 * i + 2] = best_x;
  }
  return 1;
}

// pack._skyline_pack (the box packer), step for step: each box goes where its
// top lands lowest (left-most on ties) over every start segment and both
// turns; the skyline is merged with the same 1e-12 tolerances.
//   wh: (w, h) per box (already padded); order: placement order.
//   out: (x, y, rotated) per box; used: (used_w, used_h).
AUTOUV_API int autouv_skyline(const double* wh, const int* order, int nb, double bin_w, int rotate,
                              double* out, double* used) {
  std::vector<double> sx{0.0}, sy{0.0}, sw{bin_w};
  auto add_at = [&](double x, double y, double w, double h) {
    const double new_top = y + h, x_end = x + w;
    const int m = static_cast<int>(sx.size());
    int a = static_cast<int>(std::upper_bound(sx.begin(), sx.end(), x) - sx.begin()) - 1;
    while (a > 0 && sx[a] + sw[a] > x + 1e-12) --a;
    while (a < m && sx[a] + sw[a] <= x + 1e-12) ++a;
    int b = a;
    while (b + 1 < m && sx[b + 1] < x_end - 1e-12) ++b;
    std::vector<double> wx, wy, wwv;
    const int lo = std::max(a - 1, 0), hi = std::min(b + 2, m);
    for (int i = lo; i < a; ++i) { wx.push_back(sx[i]); wy.push_back(sy[i]); wwv.push_back(sw[i]); }
    if (sx[a] < x - 1e-12) { wx.push_back(sx[a]); wy.push_back(sy[a]); wwv.push_back(x - sx[a]); }
    wx.push_back(x); wy.push_back(new_top); wwv.push_back(w);
    const double b_end = sx[b] + sw[b];
    if (b_end > x_end + 1e-12) { wx.push_back(x_end); wy.push_back(sy[b]); wwv.push_back(b_end - x_end); }
    for (int i = b + 1; i < hi; ++i) { wx.push_back(sx[i]); wy.push_back(sy[i]); wwv.push_back(sw[i]); }
    std::vector<double> mx{wx[0]}, my{wy[0]}, mw{wwv[0]};
    for (size_t i = 1; i < wx.size(); ++i) {
      if (std::fabs(wy[i] - my.back()) < 1e-12) mw.back() += wwv[i];
      else { mx.push_back(wx[i]); my.push_back(wy[i]); mw.push_back(wwv[i]); }
    }
    sx.erase(sx.begin() + lo, sx.begin() + hi); sx.insert(sx.begin() + lo, mx.begin(), mx.end());
    sy.erase(sy.begin() + lo, sy.begin() + hi); sy.insert(sy.begin() + lo, my.begin(), my.end());
    sw.erase(sw.begin() + lo, sw.begin() + hi); sw.insert(sw.begin() + lo, mw.begin(), mw.end());
  };
  double used_w = 0, used_h = 0;
  std::vector<double> cum;
  for (int oi = 0; oi < nb; ++oi) {
    const int bi = order[oi];
    const double w = wh[2 * bi], h = wh[2 * bi + 1];
    const int m = static_cast<int>(sx.size());
    cum.assign(m + 1, 0.0);
    for (int i = 0; i < m; ++i) cum[i + 1] = cum[i] + sw[i];
    bool have = false;
    double b_top = 0, b_x = 0, b_cw = 0, b_ch = 0, b_y = 0;
    int b_rot = 0;
    for (int rot = 0; rot < (rotate ? 2 : 1); ++rot) {
      const double cw = rot ? h : w, ch = rot ? w : h;
      bool found = false;
      double r_top = 0, r_x = 0, r_y = 0;
      // the span of start s covers segments s..j(s); both ends only move
      // right as s grows, so a monotonic deque gives every span's maximum
      std::deque<int> dq;
      int next = 0;
      for (int s = 0; s < m; ++s) {
        const int k = static_cast<int>(std::lower_bound(cum.begin(), cum.end(), cum[s] + cw - 1e-12) - cum.begin());
        if (!(sx[s] + cw <= bin_w + 1e-9) || k > m) continue;
        const int j = k - 1;
        while (next <= j) {
          while (!dq.empty() && sy[dq.back()] <= sy[next]) dq.pop_back();
          dq.push_back(next++);
        }
        while (!dq.empty() && dq.front() < s) dq.pop_front();
        // a zero-width box covers no segment and rests at 0
        const double y = (j < s || dq.empty()) ? 0.0 : sy[dq.front()];
        const double top = y + ch;
        if (!found || top < r_top) { found = true; r_top = top; r_x = sx[s]; r_y = y; }
      }
      if (!found) continue;
      if (!have || r_top < b_top || (r_top == b_top && r_x < b_x)) {
        have = true; b_top = r_top; b_x = r_x; b_rot = rot; b_cw = cw; b_ch = ch; b_y = r_y;
      }
    }
    double x, y0, cw, ch;
    int rot;
    if (!have) {  // forced overflow (rare)
      x = 0.0;
      y0 = *std::max_element(sy.begin(), sy.end());
      cw = w; ch = h; rot = 0;
    } else {
      x = b_x; y0 = b_y; cw = b_cw; ch = b_ch; rot = b_rot;
    }
    add_at(x, y0, cw, ch);
    out[3 * bi] = x;
    out[3 * bi + 1] = y0;
    out[3 * bi + 2] = rot;
    used_w = std::max(used_w, x + cw);
    used_h = std::max(used_h, y0 + ch);
  }
  used[0] = used_w;
  used[1] = used_h;
  return 0;
}
