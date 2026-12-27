#include "observe_geom.hpp"
#include <algorithm>
#include <cmath>
#include <stdexcept>
#include <utility>

namespace pw::direct {
namespace {

using namespace std;
using studio::J;

struct Pt2 {
    double x = 0.0, y = 0.0;
};

double luma_at(const studio::Raster &r, int x, int y) {
    const auto &s = r.data[size_t(y) * size_t(r.w) + size_t(x)];
    return (0.2126 * double(s[0]) + 0.7152 * double(s[1]) + 0.0722 * double(s[2])) / 65535.0;
}

double point_seg_dist(Pt2 p, Pt2 a, Pt2 b) {
    double dx = b.x - a.x, dy = b.y - a.y;
    double d2 = dx * dx + dy * dy;
    if (d2 <= 1e-12)
        return hypot(p.x - a.x, p.y - a.y);
    double t = clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / d2, 0.0, 1.0);
    return hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

void dp_recurse(const vector<Pt2> &pts, size_t a, size_t b, double eps, vector<uint8_t> &keep) {
    if (b <= a + 1) return;
    double best_d = -1.0;
    size_t best_i = a;
    for (size_t i = a + 1; i < b; ++i) {
        double d = point_seg_dist(pts[i], pts[a], pts[b]);
        if (d > best_d) {
            best_d = d;
            best_i = i;
        }
    }
    if (best_d > eps) {
        keep[best_i] = 1;
        dp_recurse(pts, a, best_i, eps, keep);
        dp_recurse(pts, best_i, b, eps, keep);
    }
}

vector<Pt2> douglas_peucker(const vector<Pt2> &pts, double eps) {
    if (pts.size() <= 2) return pts;
    vector<uint8_t> keep(pts.size(), 0);
    keep.front() = keep.back() = 1;
    dp_recurse(pts, 0, pts.size() - 1, eps, keep);
    vector<Pt2> out;
    for (size_t i = 0; i < pts.size(); ++i)
        if (keep[i]) out.push_back(pts[i]);
    return out;
}

} // namespace

J extract_contour_and_skeleton(const studio::Raster &master, const studio::Rect &roi,
                               const vector<uint8_t> *mask_opt,
                               const vector<uint8_t> *blocked_read_opt,
                               double edge_threshold, int max_contours) {
    const int x0 = clamp(roi.x, 0, master.w);
    const int y0 = clamp(roi.y, 0, master.h);
    const int x1 = clamp(roi.x + roi.w, x0, master.w);
    const int y1 = clamp(roi.y + roi.h, y0, master.h);
    const int rw = x1 - x0, rh = y1 - y0;
    if (rw <= 0 || rh <= 0)
        return {{"roi", J::array({x0, y0, 0, 0})}, {"contours", J::array()}};

    auto is_blocked = [&](int gx, int gy) -> bool {
        if (!blocked_read_opt || blocked_read_opt->empty()) return false;
        size_t idx = size_t(gy) * size_t(master.w) + size_t(gx);
        return idx < blocked_read_opt->size() && (*blocked_read_opt)[idx] != 0;
    };

    // 1. Sobel gradient magnitude + simple NMS inside ROI
    vector<float> mag(size_t(rw) * size_t(rh), 0.0f);
    vector<uint8_t> edge(size_t(rw) * size_t(rh), 0);
    for (int ly = 1; ly + 1 < rh; ++ly) {
        const int gy = y0 + ly;
        for (int lx = 1; lx + 1 < rw; ++lx) {
            const int gx = x0 + lx;
            if (is_blocked(gx, gy) || is_blocked(gx - 1, gy) || is_blocked(gx + 1, gy) ||
                is_blocked(gx, gy - 1) || is_blocked(gx, gy + 1))
                continue;
            double tl = luma_at(master, gx - 1, gy - 1);
            double tc = luma_at(master, gx, gy - 1);
            double tr = luma_at(master, gx + 1, gy - 1);
            double ml = luma_at(master, gx - 1, gy);
            double mr = luma_at(master, gx + 1, gy);
            double bl = luma_at(master, gx - 1, gy + 1);
            double bc = luma_at(master, gx, gy + 1);
            double br = luma_at(master, gx + 1, gy + 1);
            double gx_v = (-tl + tr - 2.0 * ml + 2.0 * mr - bl + br) * 0.25;
            double gy_v = (-tl - 2.0 * tc - tr + bl + 2.0 * bc + br) * 0.25;
            mag[size_t(ly) * size_t(rw) + size_t(lx)] = float(hypot(gx_v, gy_v));
        }
    }

    for (int ly = 1; ly + 1 < rh; ++ly) {
        for (int lx = 1; lx + 1 < rw; ++lx) {
            float m = mag[size_t(ly) * size_t(rw) + size_t(lx)];
            if (m < float(edge_threshold)) continue;
            // Local 4-neighbor ridge check
            float l = mag[size_t(ly) * size_t(rw) + size_t(lx - 1)];
            float r = mag[size_t(ly) * size_t(rw) + size_t(lx + 1)];
            float u = mag[size_t(ly - 1) * size_t(rw) + size_t(lx)];
            float d = mag[size_t(ly + 1) * size_t(rw) + size_t(lx)];
            if ((m >= l && m >= r) || (m >= u && m >= d))
                edge[size_t(ly) * size_t(rw) + size_t(lx)] = 1;
        }
    }

    // 2. Greedy 8-connected contour tracing + Douglas-Peucker simplification
    vector<uint8_t> visited(size_t(rw) * size_t(rh), 0);
    vector<vector<Pt2>> raw_contours;
    static constexpr int dx8[8] = {1, 1, 0, -1, -1, -1, 0, 1};
    static constexpr int dy8[8] = {0, 1, 1, 1, 0, -1, -1, -1};
    for (int ly = 1; ly + 1 < rh; ++ly) {
        for (int lx = 1; lx + 1 < rw; ++lx) {
            size_t idx = size_t(ly) * size_t(rw) + size_t(lx);
            if (!edge[idx] || visited[idx]) continue;
            vector<Pt2> chain;
            int cx = lx, cy = ly;
            while (true) {
                visited[size_t(cy) * size_t(rw) + size_t(cx)] = 1;
                chain.push_back({double(x0 + cx) + 0.5, double(y0 + cy) + 0.5});
                int nx = -1, ny = -1;
                float best_m = -1.0f;
                for (int k = 0; k < 8; ++k) {
                    int tx = cx + dx8[k], ty = cy + dy8[k];
                    if (tx <= 0 || ty <= 0 || tx >= rw - 1 || ty >= rh - 1) continue;
                    size_t ti = size_t(ty) * size_t(rw) + size_t(tx);
                    if (edge[ti] && !visited[ti] && mag[ti] > best_m) {
                        best_m = mag[ti];
                        nx = tx;
                        ny = ty;
                    }
                }
                if (nx < 0) break;
                cx = nx;
                cy = ny;
            }
            if (chain.size() >= 4)
                raw_contours.push_back(std::move(chain));
        }
    }
    sort(raw_contours.begin(), raw_contours.end(),
         [](const auto &a, const auto &b) { return a.size() > b.size(); });
    if (int(raw_contours.size()) > max_contours)
        raw_contours.resize(size_t(max_contours));

    J contours_json = J::array();
    for (const auto &c : raw_contours) {
        auto simp = douglas_peucker(c, 1.25);
        J pts_j = J::array();
        for (const auto &p : simp)
            pts_j.push_back(J::array({round(p.x * 100.0) / 100.0, round(p.y * 100.0) / 100.0}));
        contours_json.push_back({{"points", std::move(pts_j)}, {"rawLength", c.size()}});
    }

    J out = {{"roi", J::array({x0, y0, rw, rh})}, {"contours", std::move(contours_json)}};

    // 3. Optional Chamfer distance-transform medial-axis skeleton from mask
    if (mask_opt && mask_opt->size() == size_t(master.w) * size_t(master.h)) {
        const float INF = 1e6f;
        vector<float> dist(size_t(rw) * size_t(rh), 0.0f);
        size_t fg_count = 0;
        double sum_x = 0.0, sum_y = 0.0;
        for (int ly = 0; ly < rh; ++ly) {
            for (int lx = 0; lx < rw; ++lx) {
                int gx = x0 + lx, gy = y0 + ly;
                size_t gi = size_t(gy) * size_t(master.w) + size_t(gx);
                bool inside = (*mask_opt)[gi] != 0 && !is_blocked(gx, gy);
                if (inside) {
                    dist[size_t(ly) * size_t(rw) + size_t(lx)] = INF;
                    fg_count++;
                    sum_x += lx;
                    sum_y += ly;
                }
            }
        }
        if (fg_count >= 9) {
            // 2-pass 3-4 Chamfer distance transform
            for (int ly = 0; ly < rh; ++ly) {
                for (int lx = 0; lx < rw; ++lx) {
                    float &d = dist[size_t(ly) * size_t(rw) + size_t(lx)];
                    if (d == 0.0f) continue;
                    if (lx > 0) d = min(d, dist[size_t(ly) * size_t(rw) + size_t(lx - 1)] + 1.0f);
                    if (ly > 0) d = min(d, dist[size_t(ly - 1) * size_t(rw) + size_t(lx)] + 1.0f);
                    if (lx > 0 && ly > 0)
                        d = min(d, dist[size_t(ly - 1) * size_t(rw) + size_t(lx - 1)] + 1.414f);
                    if (lx + 1 < rw && ly > 0)
                        d = min(d, dist[size_t(ly - 1) * size_t(rw) + size_t(lx + 1)] + 1.414f);
                }
            }
            for (int ly = rh - 1; ly >= 0; --ly) {
                for (int lx = rw - 1; lx >= 0; --lx) {
                    float &d = dist[size_t(ly) * size_t(rw) + size_t(lx)];
                    if (d == 0.0f) continue;
                    if (lx + 1 < rw) d = min(d, dist[size_t(ly) * size_t(rw) + size_t(lx + 1)] + 1.0f);
                    if (ly + 1 < rh) d = min(d, dist[size_t(ly + 1) * size_t(rw) + size_t(lx)] + 1.0f);
                    if (lx + 1 < rw && ly + 1 < rh)
                        d = min(d, dist[size_t(ly + 1) * size_t(rw) + size_t(lx + 1)] + 1.414f);
                    if (lx > 0 && ly + 1 < rh)
                        d = min(d, dist[size_t(ly + 1) * size_t(rw) + size_t(lx - 1)] + 1.414f);
                }
            }
            // Principal axis via 2x2 covariance
            double mx = sum_x / double(fg_count), my = sum_y / double(fg_count);
            double sxx = 0, syy = 0, sxy = 0;
            for (int ly = 0; ly < rh; ++ly) {
                for (int lx = 0; lx < rw; ++lx) {
                    if (dist[size_t(ly) * size_t(rw) + size_t(lx)] <= 0.0f) continue;
                    double dx = lx - mx, dy = ly - my;
                    sxx += dx * dx;
                    syy += dy * dy;
                    sxy += dx * dy;
                }
            }
            double angle = 0.5 * atan2(2.0 * sxy, sxx - syy);
            double ax = cos(angle), ay = sin(angle);
            double min_t = 1e9, max_t = -1e9;
            for (int ly = 0; ly < rh; ++ly) {
                for (int lx = 0; lx < rw; ++lx) {
                    if (dist[size_t(ly) * size_t(rw) + size_t(lx)] <= 0.0f) continue;
                    double t = (lx - mx) * ax + (ly - my) * ay;
                    min_t = min(min_t, t);
                    max_t = max(max_t, t);
                }
            }
            const int n_bins = clamp(int(round((max_t - min_t) / 8.0)) + 1, 3, 12);
            J centerline = J::array();
            J widths = J::array();
            for (int b = 0; b < n_bins; ++b) {
                double t_lo = min_t + (max_t - min_t) * double(b) / double(n_bins);
                double t_hi = min_t + (max_t - min_t) * double(b + 1) / double(n_bins);
                double best_d = -1.0;
                double bx = 0.0, by = 0.0;
                for (int ly = 0; ly < rh; ++ly) {
                    for (int lx = 0; lx < rw; ++lx) {
                        float d = dist[size_t(ly) * size_t(rw) + size_t(lx)];
                        if (d <= 0.0f) continue;
                        double t = (lx - mx) * ax + (ly - my) * ay;
                        if (t >= t_lo - 0.5 && t <= t_hi + 0.5 && double(d) > best_d) {
                            best_d = double(d);
                            bx = x0 + lx + 0.5;
                            by = y0 + ly + 0.5;
                        }
                    }
                }
                if (best_d > 0.0) {
                    centerline.push_back(J::array({round(bx * 10.0) / 10.0, round(by * 10.0) / 10.0}));
                    widths.push_back(round(best_d * 10.0) / 10.0);
                }
            }
            out["skeleton"] = {{"srcCenterline", std::move(centerline)},
                               {"srcWidths", std::move(widths)},
                               {"foregroundPixels", fg_count}};
        }
    }
    return out;
}

J extract_roi_pixels(const studio::Raster &master, const studio::Rect &roi,
                     const vector<uint8_t> *blocked_read_opt) {
    const int x0 = clamp(roi.x, 0, master.w);
    const int y0 = clamp(roi.y, 0, master.h);
    const int x1 = clamp(roi.x + roi.w, x0, master.w);
    const int y1 = clamp(roi.y + roi.h, y0, master.h);
    const int rw = x1 - x0, rh = y1 - y0;
    if (rw <= 0 || rh <= 0 || rw > 32 || rh > 32)
        throw invalid_argument("includePixels requires ROI dimensions within 1..32 x 1..32");

    J rows = J::array();
    for (int ly = 0; ly < rh; ++ly) {
        J row = J::array();
        const int gy = y0 + ly;
        for (int lx = 0; lx < rw; ++lx) {
            const int gx = x0 + lx;
            const size_t idx = size_t(gy) * size_t(master.w) + size_t(gx);
            if (blocked_read_opt && idx < blocked_read_opt->size() && (*blocked_read_opt)[idx]) {
                row.push_back(nullptr);
            } else {
                const auto &s = master.data[idx];
                row.push_back(J::array({int((unsigned(s[0]) + 128u) / 257u),
                                        int((unsigned(s[1]) + 128u) / 257u),
                                        int((unsigned(s[2]) + 128u) / 257u),
                                        int((unsigned(s[3]) + 128u) / 257u)}));
            }
        }
        rows.push_back(std::move(row));
    }
    return {{"roi", J::array({x0, y0, rw, rh})}, {"rows", std::move(rows)}};
}

} // namespace pw::direct
