#include "diagnostics.hpp"
#include "parallel.hpp"
#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstring>
#include <map>
#include <tuple>
#include <vector>

namespace pw::studio::diag_detail {
namespace {
using namespace std;

// Fixed stripe height keeps scan partition identical across 1..32 worker threads.
constexpr int kScanStripeHeight = 32;

inline uint32_t fold_sample(const Sample &s) {
    uint32_t a = uint32_t(s[0]) | (uint32_t(s[1]) << 16);
    uint32_t b = uint32_t(s[2]) | (uint32_t(s[3]) << 16);
    return a ^ (b * 0x9e3779b1u);
}

inline uint32_t hash_patch8(const Sample *src, int w) {
    uint32_t h1 = fold_sample(src[0]) * 0x85ebca6bu + fold_sample(src[7]) * 0x9e3779b9u;
    uint32_t h2 = fold_sample(src[7 * w]) * 0xc2b2ae35u + fold_sample(src[7 * w + 7]) * 0x27d4eb2fu;
    uint32_t s = (h1 + h2 * 0x165667b1u) ^ fold_sample(src[3 * w + 3]);
    return s ^ (s >> 16);
}

struct ExactProbe {
    int x = 0;
    int y = 0;
    int comp_idx = 0;
    int next = -1;
    uint32_t hash = 0;
    int hits = 0;
    int dx = 0;
    int dy = 0;
};

struct MatchHit {
    int probe = 0;
    int dx = 0;
    int dy = 0;
};

struct ConnectedMatch {
    uint64_t total_pixels = 0;
    uint64_t largest_connected = 0;
    Rect largest_bbox{};
};

ConnectedMatch extract_largest_connected(const vector<uint8_t> &mask, int bx, int by, int bw,
                                         int bh, vector<uint8_t> &claimed) {
    ConnectedMatch res;
    vector<uint8_t> visited(size_t(bw) * size_t(bh), 0);
    vector<pair<int, int>> stack;
    vector<int> best_pts;
    for (int ly = 0; ly < bh; ++ly) {
        for (int lx = 0; lx < bw; ++lx) {
            size_t li = size_t(ly) * bw + lx;
            if (!mask[li])
                continue;
            ++res.total_pixels;
            if (visited[li])
                continue;
            visited[li] = 1;
            stack.clear();
            stack.emplace_back(lx, ly);
            int x0 = lx, x1 = lx, y0 = ly, y1 = ly;
            vector<int> pts;
            while (!stack.empty()) {
                auto [cx, cy] = stack.back();
                stack.pop_back();
                pts.push_back(cy * bw + cx);
                x0 = min(x0, cx);
                x1 = max(x1, cx);
                y0 = min(y0, cy);
                y1 = max(y1, cy);
                for (int dy = -1; dy <= 1; ++dy) {
                    int ny = cy + dy;
                    if (ny < 0 || ny >= bh)
                        continue;
                    for (int dx = -1; dx <= 1; ++dx) {
                        if (dx == 0 && dy == 0)
                            continue;
                        int nx = cx + dx;
                        if (nx < 0 || nx >= bw)
                            continue;
                        size_t nli = size_t(ny) * bw + nx;
                        if (mask[nli] && !visited[nli]) {
                            visited[nli] = 1;
                            stack.emplace_back(nx, ny);
                        }
                    }
                }
            }
            if (uint64_t(pts.size()) > res.largest_connected) {
                res.largest_connected = uint64_t(pts.size());
                res.largest_bbox = {bx + x0, by + y0, x1 - x0 + 1, y1 - y0 + 1};
                best_pts.swap(pts);
            }
        }
    }
    for (int pi : best_pts)
        claimed[size_t(pi)] = 1;
    return res;
}

// Measure source self-similarity in untouched base image at displacement (dx, dy) around
// component bbox and source bbox using all 3 linear RGB channels. Distinguishes legitimate
// periodic scenes (including pure red/blue stripes) from isolated clone stamping.
double measure_source_self_similarity(const Context &ctx, Rect comp_bbox, Rect src_bbox, int dx,
                                      int dy, bool approx_mode) {
    const int w = ctx.base.w;
    const int h = ctx.base.h;
    Rect zone = expand_rect(comp_bbox, 48, w, h);
    Rect szone = expand_rect(src_bbox, 32, w, h);
    int x0 = min(zone.x, szone.x);
    int y0 = min(zone.y, szone.y);
    int x1 = max(zone.x + zone.w, szone.x + szone.w);
    int y1 = max(zone.y + zone.h, szone.y + szone.h);

    uint64_t tested = 0;
    uint64_t matched = 0;
    for (int y = max(0, y0); y + 7 <= min(h, y1); y += 8) {
        for (int x = max(0, x0); x + 7 <= min(w, x1); x += 8) {
            int sx = x + dx, sy = y + dy;
            if (sx < 0 || sy < 0 || sx + 7 > w || sy + 7 > h)
                continue;
            bool ok = true;
            double sa[3] = {}, sb[3] = {}, saa[3] = {}, sbb[3] = {}, sab[3] = {};
            int close_px = 0;
            for (int v = 0; v < 7 && ok; ++v) {
                for (int u = 0; u < 7; ++u) {
                    size_t i1 = size_t(y + v) * w + (x + u);
                    size_t i2 = size_t(sy + v) * w + (sx + u);
                    if (ctx.is_exact(i1) || ctx.is_exact(i2)) {
                        ok = false;
                        break;
                    }
                    auto p1 = ctx.base.data[i1];
                    auto p2 = ctx.base.data[i2];
                    if (p1[3] != 65535 || p2[3] != 65535) {
                        ok = false;
                        break;
                    }
                    int md = 0;
                    for (int k = 0; k < 3; ++k)
                        md = max(md, abs(int(p1[k]) - int(p2[k])));
                    if (md <= 3 * 257)
                        ++close_px;
                    Pixel l1 = ctx.base.pixel(x + u, y + v);
                    Pixel l2 = ctx.base.pixel(sx + u, sy + v);
                    const double c1[3] = {l1.r, l1.g, l1.b};
                    const double c2[3] = {l2.r, l2.g, l2.b};
                    for (int k = 0; k < 3; ++k) {
                        sa[k] += c1[k];
                        sb[k] += c2[k];
                        saa[k] += c1[k] * c1[k];
                        sbb[k] += c2[k] * c2[k];
                        sab[k] += c1[k] * c2[k];
                    }
                }
            }
            if (!ok)
                continue;
            // Combine 3-channel linear variance and covariance so single-channel R/G/B patterns
            // are never mistakenly dropped as flat.
            double va_tot = 0, vb_tot = 0, cov_tot = 0;
            for (int k = 0; k < 3; ++k) {
                va_tot += max(0.0, saa[k] - sa[k] * sa[k] / 49.0);
                vb_tot += max(0.0, sbb[k] - sb[k] * sb[k] / 49.0);
                cov_tot += sab[k] - sa[k] * sb[k] / 49.0;
            }
            if (va_tot < 49.0 * 0.00025 || vb_tot < 49.0 * 0.00025)
                continue;
            ++tested;
            double zncc = cov_tot / sqrt(va_tot * vb_tot);
            if ((!approx_mode && close_px >= 42) || zncc >= 0.90)
                ++matched;
        }
    }
    if (tested < 12)
        return 0.0;
    return double(matched) / double(tested);
}

// 6 fixed orthogonal 2D Walsh-Hadamard patterns on an 8x8 patch.
inline void walsh6(const float p[64], float out[6]) {
    float s[6] = {0, 0, 0, 0, 0, 0};
    for (int y = 0; y < 8; ++y) {
        float sy0 = (y < 4) ? -1.f : 1.f;
        float sy1 = ((y >> 1) & 1) ? 1.f : -1.f;
        for (int x = 0; x < 8; ++x) {
            float sx0 = (x < 4) ? -1.f : 1.f;
            float sx1 = ((x >> 1) & 1) ? 1.f : -1.f;
            float v = p[y * 8 + x];
            s[0] += v * sx0;
            s[1] += v * sy0;
            s[2] += v * (sx0 * sy0);
            s[3] += v * sx1;
            s[4] += v * sy1;
            s[5] += v * (sx1 * sy1);
        }
    }
    for (int k = 0; k < 6; ++k)
        out[k] = s[k] * 0.125f;
}

inline bool normalize_patch8(const float *img, int stride, float norm_out[64]) {
    float mean = 0;
    for (int v = 0; v < 8; ++v)
        for (int u = 0; u < 8; ++u)
            mean += img[v * stride + u];
    mean *= (1.f / 64.f);
    float var = 0;
    for (int v = 0; v < 8; ++v) {
        for (int u = 0; u < 8; ++u) {
            float d = img[v * stride + u] - mean;
            norm_out[v * 8 + u] = d;
            var += d * d;
        }
    }
    if (var < 64.f * 0.015f * 0.015f)
        return false;
    float inv = 1.f / sqrt(var);
    for (int i = 0; i < 64; ++i)
        norm_out[i] *= inv;
    return true;
}

struct ApproxProbe {
    int hx = 0;
    int hy = 0;
    int comp_idx = 0;
    float patch[64]{};
    float feat[6]{};
};

// Native 7x7 ZNCC strictly in Float32 linear luminance, matching the half-res coarse search.
double native_patch7_zncc(const Raster &base, const Raster &cand, int x, int y, int dx, int dy) {
    const int w = base.w;
    double sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
    for (int v = -3; v <= 3; ++v) {
        const int cy = y + v;
        const int sy = cy + dy;
        for (int u = -3; u <= 3; ++u) {
            const int cx = x + u;
            const int sx = cx + dx;
            const auto &pa = base.data[size_t(sy) * w + sx];
            const auto &pb = cand.data[size_t(cy) * w + cx];
            if (pa[3] != 65535 || pb[3] != 65535)
                return -1.0;
            double a = double(luminance(base.pixel(sx, sy)));
            double b = double(luminance(cand.pixel(cx, cy)));
            sa += a;
            sb += b;
            saa += a * a;
            sbb += b * b;
            sab += a * b;
        }
    }
    double va = saa - sa * sa / 49.0;
    double vb = sbb - sb * sb / 49.0;
    if (va < 49.0 * 0.00015 || vb < 49.0 * 0.00015)
        return -1.0;
    return (sab - sa * sb / 49.0) / sqrt(va * vb);
}

void run_approx_stage(const Context &ctx, const vector<uint8_t> &has_exact_finding,
                      vector<Finding> &findings, uint64_t &extra_samples, bool &regular_suppressed,
                      bool &budget_hit) {
    const int w = ctx.base.w;
    const int h = ctx.base.h;
    const int hw = w / 2;
    const int hh = h / 2;
    if (hw < 24 || hh < 24)
        return;

    vector<int> eligible;
    for (size_t ci = 0; ci < ctx.components.size(); ++ci) {
        if (!has_exact_finding[ci] && ctx.components[ci].pixels >= 512)
            eligible.push_back(int(ci));
    }
    if (eligible.empty())
        return;

    // Compact half-res source luminance + opaque flags (~20 MiB at 4K).
    // Candidate luminance is only computed on each eligible component's ROI (not full canvas).
    vector<float> hb(size_t(hw) * size_t(hh), 0.f);
    vector<uint8_t> hopaque(size_t(hw) * size_t(hh), 0);

    parallel_for(hh, ctx.cfg.jobs, [&](int hy) {
        int y0 = hy * 2;
        for (int hx = 0; hx < hw; ++hx) {
            int x0 = hx * 2;
            float sb = 0;
            bool op = true;
            for (int dy = 0; dy < 2; ++dy) {
                for (int dx = 0; dx < 2; ++dx) {
                    int gx = x0 + dx, gy = y0 + dy;
                    size_t gi = size_t(gy) * w + gx;
                    if (ctx.base.data[gi][3] != 65535 || ctx.cand.data[gi][3] != 65535 ||
                        ctx.is_excl(gi))
                        op = false;
                    sb += luminance(ctx.base.pixel(gx, gy));
                }
            }
            size_t hi = size_t(hy) * hw + hx;
            hb[hi] = sb * 0.25f;
            hopaque[hi] = op ? 1 : 0;
        }
    });

    if (ctx.timed_out()) {
        budget_hit = true;
        return;
    }

    // Build half-res candidate probes on step-2 grid (4 native px) strictly inside each component.
    vector<ApproxProbe> probes;
    array<vector<int>, 64> buckets;
    for (int ci : eligible) {
        const auto &comp = ctx.components[size_t(ci)];
        int hx0 = max(0, comp.bbox.x / 2);
        int hy0 = max(0, comp.bbox.y / 2);
        int hx1 = min(hw - 1, (comp.bbox.x + comp.bbox.w - 1) / 2);
        int hy1 = min(hh - 1, (comp.bbox.y + comp.bbox.h - 1) / 2);
        int rw = hx1 - hx0 + 1;
        int rh = hy1 - hy0 + 1;
        if (rw < 8 || rh < 8)
            continue;
        vector<float> roi_hc(size_t(rw) * size_t(rh), 0.f);
        vector<uint8_t> roi_valid(size_t(rw) * size_t(rh), 0);
        for (int ly = 0; ly < rh; ++ly) {
            int hy = hy0 + ly;
            int y0 = hy * 2;
            for (int lx = 0; lx < rw; ++lx) {
                int hx = hx0 + lx;
                int x0 = hx * 2;
                float sc = 0;
                bool ok = hopaque[size_t(hy) * hw + hx] != 0;
                for (int dy = 0; dy < 2 && ok; ++dy) {
                    for (int dx = 0; dx < 2; ++dx) {
                        int gx = x0 + dx, gy = y0 + dy;
                        if (ctx.comp_at(gx, gy) != ci) {
                            ok = false;
                            break;
                        }
                        sc += luminance(ctx.cand.pixel(gx, gy));
                    }
                }
                size_t ri = size_t(ly) * rw + lx;
                roi_hc[ri] = sc * 0.25f;
                roi_valid[ri] = ok ? 1 : 0;
            }
        }

        for (int ly = 0; ly + 8 <= rh; ly += 2) {
            for (int lx = 0; lx + 8 <= rw; lx += 2) {
                bool valid = true;
                for (int v = 0; v < 8 && valid; ++v) {
                    size_t row = size_t(ly + v) * rw + lx;
                    for (int u = 0; u < 8; ++u) {
                        if (!roi_valid[row + u]) {
                            valid = false;
                            break;
                        }
                    }
                }
                if (!valid)
                    continue;
                ApproxProbe pr;
                pr.hx = hx0 + lx;
                pr.hy = hy0 + ly;
                pr.comp_idx = ci;
                if (!normalize_patch8(&roi_hc[size_t(ly) * rw + lx], rw, pr.patch))
                    continue;
                walsh6(pr.patch, pr.feat);
                int idx = int(probes.size());
                probes.push_back(pr);
                unsigned key = 0;
                int weakest = -1;
                float weak_val = 0.045f;
                for (int k = 0; k < 6; ++k) {
                    if (pr.feat[k] >= 0.f)
                        key |= (1u << k);
                    if (abs(pr.feat[k]) < weak_val) {
                        weak_val = abs(pr.feat[k]);
                        weakest = k;
                    }
                }
                buckets[key].push_back(idx);
                if (weakest >= 0)
                    buckets[key ^ (1u << weakest)].push_back(idx);
            }
        }
    }
    extra_samples += uint64_t(probes.size());
    if (probes.size() < 12)
        return;

    // Precompute O(1) 2D integral images over the half-res source grid for opacity,
    // luminance sum, and squared luminance sum so flat/excluded patches and Walsh-6
    // buckets reject without scanning 64 pixels per position (exact mathematical match).
    const int iw = hw + 1;
    const int ih = hh + 1;
    vector<int32_t> int_op(size_t(iw) * size_t(ih), 0);
    vector<double> int_s(size_t(iw) * size_t(ih), 0.0);
    vector<double> int_s2(size_t(iw) * size_t(ih), 0.0);
    for (int hy = 0; hy < hh; ++hy) {
        int32_t rop = 0;
        double rs = 0.0, rs2 = 0.0;
        const size_t src_row = size_t(hy) * size_t(hw);
        const size_t prev_row = size_t(hy) * size_t(iw);
        const size_t cur_row = size_t(hy + 1) * size_t(iw);
        for (int hx = 0; hx < hw; ++hx) {
            rop += hopaque[src_row + size_t(hx)];
            double v = double(hb[src_row + size_t(hx)]);
            rs += v;
            rs2 += v * v;
            int_op[cur_row + size_t(hx + 1)] = int_op[prev_row + size_t(hx + 1)] + rop;
            int_s[cur_row + size_t(hx + 1)] = int_s[prev_row + size_t(hx + 1)] + rs;
            int_s2[cur_row + size_t(hx + 1)] = int_s2[prev_row + size_t(hx + 1)] + rs2;
        }
    }
    auto box_op = [&](int x0, int y0, int x1, int y1) -> int32_t {
        return int_op[size_t(y1) * iw + x1] - int_op[size_t(y0) * iw + x1] -
               int_op[size_t(y1) * iw + x0] + int_op[size_t(y0) * iw + x0];
    };
    auto box_s = [&](int x0, int y0, int x1, int y1) -> double {
        return int_s[size_t(y1) * iw + x1] - int_s[size_t(y0) * iw + x1] -
               int_s[size_t(y1) * iw + x0] + int_s[size_t(y0) * iw + x0];
    };
    auto box_s2 = [&](int x0, int y0, int x1, int y1) -> double {
        return int_s2[size_t(y1) * iw + x1] - int_s2[size_t(y0) * iw + x1] -
               int_s2[size_t(y1) * iw + x0] + int_s2[size_t(y0) * iw + x0];
    };

    // Scan source half-res image using FIXED stripe height (independent of ctx.cfg.jobs)
    // and deduplicate 1-px adjacent matches inside each stripe before early-skipping at 2 hits.
    // This guarantees mathematically bit-identical output across 1..32 worker threads.
    const int scan_rows = hh - 7;
    const int stripes = max(1, (scan_rows + kScanStripeHeight - 1) / kScanStripeHeight);
    vector<vector<MatchHit>> stripe_hits(static_cast<size_t>(stripes));
    atomic<bool> stop{false};

    parallel_for(stripes, ctx.cfg.jobs, [&](int s) {
        int y_beg = s * kScanStripeHeight;
        int y_end = min(scan_rows, y_beg + kScanStripeHeight);
        vector<uint8_t> seen(probes.size(), 0);
        vector<pair<int, int>> first_off(probes.size(), {0, 0});
        auto &local = stripe_hits[size_t(s)];
        float sp[64];
        float sf[6];
        for (int hy = y_beg; hy < y_end; ++hy) {
            if ((hy & 15) == 0) {
                if (stop.load(memory_order_relaxed) || ctx.timed_out()) {
                    stop.store(true, memory_order_relaxed);
                    return;
                }
            }
            for (int hx = 0; hx + 8 <= hw; ++hx) {
                if (box_op(hx, hy, hx + 8, hy + 8) != 64)
                    continue;
                double sum = box_s(hx, hy, hx + 8, hy + 8);
                double sum2 = box_s2(hx, hy, hx + 8, hy + 8);
                double var = sum2 - (sum * sum) * (1.0 / 64.0);
                if (var < 64.0 * 0.015 * 0.015 - 1e-7)
                    continue;
                // Compute all 6 zero-mean Walsh-Hadamard features in O(1) from integral image.
                double inv = 0.125 / sqrt(max(1e-12, var));
                double tl = box_s(hx, hy, hx + 4, hy + 4);
                double tr = box_s(hx + 4, hy, hx + 8, hy + 4);
                double bl = box_s(hx, hy + 4, hx + 4, hy + 8);
                double br = box_s(hx + 4, hy + 4, hx + 8, hy + 8);
                sf[0] = float(((tr + br) - (tl + bl)) * inv);
                sf[1] = float(((bl + br) - (tl + tr)) * inv);
                sf[2] = float(((tl + br) - (tr + bl)) * inv);
                double c01 = box_s(hx, hy, hx + 2, hy + 8);
                double c23 = box_s(hx + 2, hy, hx + 4, hy + 8);
                double c45 = box_s(hx + 4, hy, hx + 6, hy + 8);
                double c67 = box_s(hx + 6, hy, hx + 8, hy + 8);
                sf[3] = float(((c23 + c67) - (c01 + c45)) * inv);
                double r01 = box_s(hx, hy, hx + 8, hy + 2);
                double r23 = box_s(hx, hy + 2, hx + 8, hy + 4);
                double r45 = box_s(hx, hy + 4, hx + 8, hy + 6);
                double r67 = box_s(hx, hy + 6, hx + 8, hy + 8);
                sf[4] = float(((r23 + r67) - (r01 + r45)) * inv);
                double w5 = 0.0;
                for (int by = 0; by < 4; ++by) {
                    double sy_sign = (by & 1) ? 1.0 : -1.0;
                    int y0 = hy + by * 2;
                    for (int bx = 0; bx < 4; ++bx) {
                        double sx_sign = (bx & 1) ? 1.0 : -1.0;
                        int x0 = hx + bx * 2;
                        w5 += (sx_sign * sy_sign) * box_s(x0, y0, x0 + 2, y0 + 2);
                    }
                }
                sf[5] = float(w5 * inv);

                unsigned key = 0;
                for (int k = 0; k < 6; ++k)
                    if (sf[k] >= 0.f)
                        key |= (1u << k);
                const auto &bucket = buckets[key];
                if (bucket.empty())
                    continue;
                bool patch_ready = false;
                for (int j : bucket) {
                    if (seen[size_t(j)] >= 2)
                        continue;
                    const auto &pr = probes[size_t(j)];
                    int hdx = hx - pr.hx;
                    int hdy = hy - pr.hy;
                    if (max(abs(hdx), abs(hdy)) < 8)
                        continue;
                    if (seen[size_t(j)] == 1 && abs(hdx - first_off[size_t(j)].first) <= 1 &&
                        abs(hdy - first_off[size_t(j)].second) <= 1)
                        continue;
                    float fd = 0;
                    for (int k = 0; k < 6; ++k) {
                        float d = sf[k] - pr.feat[k];
                        fd += d * d;
                    }
                    if (fd > 0.08f)
                        continue;
                    if (!patch_ready) {
                        if (!normalize_patch8(&hb[size_t(hy) * hw + hx], hw, sp))
                            break;
                        patch_ready = true;
                    }
                    float dot = 0;
                    for (int k = 0; k < 64; ++k)
                        dot += sp[k] * pr.patch[k];
                    if (dot >= 0.94f) {
                        if (seen[size_t(j)] == 0)
                            first_off[size_t(j)] = {hdx, hdy};
                        ++seen[size_t(j)];
                        local.push_back({j, hdx, hdy});
                    }
                }
            }
        }
    });

    if (stop.load(memory_order_relaxed)) {
        budget_hit = true;
        return;
    }

    // Deterministic merge in fixed stripe order 0..stripes-1.
    vector<int> hit_count(probes.size(), 0);
    vector<pair<int, int>> hit_off(probes.size(), {0, 0});
    for (const auto &local : stripe_hits) {
        for (const auto &m : local) {
            if (hit_count[size_t(m.probe)] == 0)
                hit_off[size_t(m.probe)] = {m.dx, m.dy};
            else if (abs(m.dx - hit_off[size_t(m.probe)].first) <= 1 &&
                     abs(m.dy - hit_off[size_t(m.probe)].second) <= 1)
                continue;
            ++hit_count[size_t(m.probe)];
        }
    }

    map<int, map<pair<int, int>, int>> comp_votes;
    for (size_t j = 0; j < probes.size(); ++j) {
        if (hit_count[j] == 1)
            ++comp_votes[probes[j].comp_idx][hit_off[j]];
    }

    for (auto &[ci, votes] : comp_votes) {
        if (ctx.timed_out()) {
            budget_hit = true;
            return;
        }
        vector<tuple<int, int, int>> ranked;
        for (const auto &[off, cnt] : votes) {
            int acc = 0;
            for (int oy = -1; oy <= 1; ++oy)
                for (int ox = -1; ox <= 1; ++ox) {
                    auto it = votes.find({off.first + ox, off.second + oy});
                    if (it != votes.end())
                        acc += it->second;
                }
            if (acc >= 6)
                ranked.emplace_back(acc, off.first, off.second);
        }
        sort(ranked.begin(), ranked.end(), [](const auto &a, const auto &b) {
            return make_tuple(-get<0>(a), get<1>(a), get<2>(a)) <
                   make_tuple(-get<0>(b), get<1>(b), get<2>(b));
        });
        if (ranked.empty())
            continue;

        const auto &comp = ctx.components[size_t(ci)];
        const int bx = comp.bbox.x, by = comp.bbox.y, bw = comp.bbox.w, bh = comp.bbox.h;
        vector<uint8_t> claimed(size_t(bw) * size_t(bh), 0);
        int emitted = 0;
        for (const auto &[acc_votes, hdx, hdy] : ranked) {
            if (emitted >= 2)
                break;
            int best_dx = hdx * 2, best_dy = hdy * 2;
            double best_score = -1.0;
            for (int oy = -1; oy <= 1; ++oy) {
                for (int ox = -1; ox <= 1; ++ox) {
                    int ndx = hdx * 2 + ox;
                    int ndy = hdy * 2 + oy;
                    double sum_z = 0;
                    int cnt = 0;
                    for (int ly = 4; ly + 4 < bh; ly += 6) {
                        for (int lx = 4; lx + 4 < bw; lx += 6) {
                            int gx = bx + lx, gy = by + ly;
                            if (ctx.comp_at(gx, gy) != ci)
                                continue;
                            if (gx + ndx < 3 || gy + ndy < 3 || gx + ndx + 4 > w ||
                                gy + ndy + 4 > h)
                                continue;
                            double z = native_patch7_zncc(ctx.base, ctx.cand, gx, gy, ndx, ndy);
                            if (z > 0.85) {
                                sum_z += z;
                                ++cnt;
                            }
                        }
                    }
                    if (cnt > 0 && sum_z > best_score) {
                        best_score = sum_z;
                        best_dx = ndx;
                        best_dy = ndy;
                    }
                }
            }
            if (best_score <= 0)
                continue;

            vector<uint8_t> mmask(size_t(bw) * size_t(bh), 0);
            for (int ly = 3; ly + 3 < bh; ly += 2) {
                for (int lx = 3; lx + 3 < bw; lx += 2) {
                    int gx = bx + lx, gy = by + ly;
                    size_t li = size_t(ly) * bw + lx;
                    if (claimed[li] || ctx.comp_at(gx, gy) != ci)
                        continue;
                    int sx = gx + best_dx, sy = gy + best_dy;
                    if (sx < 3 || sy < 3 || sx + 3 >= w || sy + 3 >= h)
                        continue;
                    if (native_patch7_zncc(ctx.base, ctx.cand, gx, gy, best_dx, best_dy) >= 0.90) {
                        for (int dv = 0; dv < 2 && ly + dv < bh; ++dv)
                            for (int du = 0; du < 2 && lx + du < bw; ++du) {
                                int ngx = gx + du, ngy = gy + dv;
                                if (ctx.comp_at(ngx, ngy) == ci && ngx + best_dx >= 0 &&
                                    ngx + best_dx < w && ngy + best_dy >= 0 && ngy + best_dy < h)
                                    mmask[size_t(ly + dv) * bw + (lx + du)] = 1;
                            }
                    }
                }
            }
            auto cm = extract_largest_connected(mmask, bx, by, bw, bh, claimed);
            if (cm.largest_connected < 512)
                continue;
            Rect trect = cm.largest_bbox;
            Rect srect = {trect.x + best_dx, trect.y + best_dy, trect.w, trect.h};
            if (srect.x < 0 || srect.y < 0 || srect.x + srect.w > w || srect.y + srect.h > h)
                continue;
            double self_sim =
                measure_source_self_similarity(ctx, comp.bbox, srect, best_dx, best_dy, true);
            double self_thresh = ctx.cfg.ignore_regular_pattern ? 0.20 : 0.35;
            if (self_sim >= self_thresh && ctx.cfg.ignore_regular_pattern) {
                regular_suppressed = true;
                continue;
            }
            double ratio = double(cm.largest_connected) / double(max<uint64_t>(1, comp.pixels));
            Finding f;
            f.check = DiagnosticCheck::copy;
            f.target_rect = trect;
            f.source_rect = srect;
            f.offset = array<int, 2>{best_dx, best_dy};
            f.inspect = make_inspect(trect, w, h);
            f.evidence.metric = "approx_zncc_match_ratio";
            f.evidence.measured = round(ratio * 1e6) / 1e6;
            f.evidence.reference = round(self_sim * 1e6) / 1e6;
            f.evidence.unit = "ratio";
            f.evidence.effective_samples = uint64_t(acc_votes);
            f.evidence.connected_pixels = cm.largest_connected;
            f.evidence.votes = uint64_t(acc_votes);
            f.evidence.source_self_match_ratio = round(self_sim * 1e6) / 1e6;
            f.limitations = {"translation_and_linear_tone_only_no_rotation_scale",
                             "ratio_describes_patch_similarity_not_overall_quality"};
            if (self_sim >= self_thresh) {
                f.code = "regular_pattern_suspected";
                f.severity = Severity::info;
                f.evidence.reliability = Reliability::low;
                f.hints = {"verify_whether_repetition_matches_scene_periodicity"};
                f.sort_score = ratio * 0.25;
            } else {
                f.code = "approx_copy_offset";
                f.severity = (cm.largest_connected >= 1024 || ratio >= 0.20) ? Severity::high
                                                                             : Severity::warn;
                f.evidence.reliability =
                    cm.largest_connected >= 1024 ? Reliability::high : Reliability::medium;
                f.hints = {"observe_target_and_source_side_by_side",
                           "check_for_retoned_cloned_texture"};
                f.sort_score = ratio + double(cm.largest_connected) / 65536.0;
            }
            findings.push_back(std::move(f));
            ++emitted;
        }
    }
}

} // namespace

void run_copy_check(const Context &ctx, CheckSummary &summary, vector<Finding> &findings,
                    bool &budget_hit) {
    summary.limitations = {"exact_translation_only_no_rotation_scale",
                           "individual_pixel_matches_may_include_chance_overlap",
                           "cannot_judge_semantic_task_completion"};

    if (ctx.footprint.exact_changed == 0) {
        summary.status = CheckStatus::not_applicable;
        summary.reason = "zero_changed_pixels";
        return;
    }
    if (ctx.footprint.visible_changed < 64) {
        summary.status = CheckStatus::insufficient_evidence;
        summary.reason = "patch_too_small";
        return;
    }

    const int w = ctx.base.w;
    const int h = ctx.base.h;
    constexpr unsigned kMask = 65535;
    vector<int> head(kMask + 1, -1);
    vector<ExactProbe> probes;
    vector<uint64_t> comp_probes(ctx.components.size(), 0);
    vector<uint64_t> comp_exact_total(ctx.components.size(), 0);

    // Strictly count pixels owned by component ci (never bleed comp_id == -1 across overlapping
    // component bounding boxes).
    for (size_t ci = 0; ci < ctx.components.size(); ++ci) {
        const auto &comp = ctx.components[ci];
        int x0 = max(0, comp.bbox.x);
        int y0 = max(0, comp.bbox.y);
        int x1 = min(w, comp.bbox.x + comp.bbox.w);
        int y1 = min(h, comp.bbox.y + comp.bbox.h);
        for (int y = y0; y < y1; ++y) {
            for (int x = x0; x < x1; ++x) {
                size_t gi = size_t(y) * w + x;
                if (ctx.is_exact(gi) && !ctx.is_excl(gi) && ctx.comp_at(x, y) == int(ci))
                    ++comp_exact_total[ci];
            }
        }
        if (comp.pixels < 64)
            continue;
        for (int y = y0; y + 8 <= y1; y += 4) {
            for (int x = x0; x + 8 <= x1; x += 4) {
                size_t center_i = size_t(y + 3) * w + (x + 3);
                if (!ctx.is_exact(center_i) || ctx.is_excl(center_i) ||
                    ctx.comp_at(x + 3, y + 3) != int(ci))
                    continue;
                int changed_cnt = 0;
                int opaque_cnt = 0;
                int lo = 65535, hi = 0;
                for (int v = 0; v < 8; ++v) {
                    size_t row = size_t(y + v) * w + x;
                    for (int u = 0; u < 8; ++u) {
                        size_t gi = row + u;
                        if (ctx.is_excl(gi))
                            continue;
                        if (ctx.is_exact(gi) && ctx.comp_at(x + u, y + v) == int(ci))
                            ++changed_cnt;
                        const auto &p = ctx.cand.data[gi];
                        if (p[3] == 65535)
                            ++opaque_cnt;
                        // Max-channel range across R, G, B so pure red/blue textures pass cleanly.
                        int lum_approx = (int(p[0]) + 2 * int(p[1]) + int(p[2])) / 4;
                        lo = min(lo, lum_approx);
                        hi = max(hi, lum_approx);
                    }
                }
                if (changed_cnt < 48 || opaque_cnt < 64 || hi - lo < 10 * 257)
                    continue;
                uint32_t hv = hash_patch8(&ctx.cand.data[size_t(y) * w + x], w);
                int &first = head[hv & kMask];
                probes.push_back({x, y, int(ci), first, hv, 0, 0, 0});
                first = int(probes.size()) - 1;
                ++comp_probes[ci];
            }
        }
    }

    summary.effective_samples = uint64_t(probes.size());
    if (probes.size() < 16) {
        summary.status = CheckStatus::insufficient_evidence;
        summary.reason = "too_few_textured_patches";
        return;
    }

    // Parallel deterministic full-source scan using FIXED stripe height (thread-count invariant).
    const int scan_rows = max(0, h - 7);
    const int stripes = max(1, (scan_rows + kScanStripeHeight - 1) / kScanStripeHeight);
    vector<vector<MatchHit>> stripe_hits(static_cast<size_t>(stripes));
    atomic<bool> stop{false};

    if (scan_rows > 0 && w >= 8) {
        parallel_for(stripes, ctx.cfg.jobs, [&](int s) {
            int y_beg = s * kScanStripeHeight;
            int y_end = min(scan_rows, y_beg + kScanStripeHeight);
            vector<uint8_t> seen(probes.size(), 0);
            auto &local = stripe_hits[size_t(s)];
            for (int y = y_beg; y < y_end; ++y) {
                if ((y & 63) == 0) {
                    if (stop.load(memory_order_relaxed) || ctx.timed_out()) {
                        stop.store(true, memory_order_relaxed);
                        return;
                    }
                }
                for (int x = 0; x + 8 <= w; ++x) {
                    const Sample *src = &ctx.base.data[size_t(y) * w + x];
                    uint32_t hv = hash_patch8(src, w);
                    for (int j = head[hv & kMask]; j >= 0; j = probes[size_t(j)].next) {
                        if (seen[size_t(j)] >= 2)
                            continue;
                        const ExactProbe &p = probes[size_t(j)];
                        if (hv != p.hash)
                            continue;
                        if (max(abs(p.x - x), abs(p.y - y)) < 8)
                            continue;
                        const Sample *dst = &ctx.cand.data[size_t(p.y) * w + p.x];
                        int v = 0;
                        for (; v < 8 && memcmp(src + size_t(v) * w, dst + size_t(v) * w,
                                               8 * sizeof(Sample)) == 0;
                             ++v) {
                        }
                        if (v == 8) {
                            ++seen[size_t(j)];
                            local.push_back({j, x - p.x, y - p.y});
                        }
                    }
                }
            }
        });
    }

    if (stop.load(memory_order_relaxed)) {
        budget_hit = true;
        return;
    }

    for (const auto &local : stripe_hits) {
        for (const auto &m : local) {
            auto &p = probes[size_t(m.probe)];
            if (p.hits < 2) {
                p.dx = m.dx;
                p.dy = m.dy;
            }
            ++p.hits;
        }
    }

    vector<map<pair<int, int>, int>> votes(ctx.components.size());
    for (const auto &p : probes) {
        if (p.hits == 1)
            ++votes[size_t(p.comp_idx)][{p.dx, p.dy}];
    }

    vector<uint8_t> has_exact_finding(ctx.components.size(), 0);
    bool regular_suppressed = false;

    for (size_t ci = 0; ci < ctx.components.size(); ++ci) {
        if (votes[ci].empty())
            continue;
        vector<tuple<int, int, int>> ranked;
        for (const auto &[off, cnt] : votes[ci]) {
            if (cnt >= 8)
                ranked.emplace_back(cnt, off.first, off.second);
        }
        sort(ranked.begin(), ranked.end(), [](const auto &a, const auto &b) {
            return make_tuple(-get<0>(a), get<1>(a), get<2>(a)) <
                   make_tuple(-get<0>(b), get<1>(b), get<2>(b));
        });
        if (ranked.empty())
            continue;

        const auto &comp = ctx.components[ci];
        const int bx = comp.bbox.x, by = comp.bbox.y, bw = comp.bbox.w, bh = comp.bbox.h;
        vector<uint8_t> claimed(size_t(bw) * size_t(bh), 0);
        int emitted = 0;

        for (const auto &[vcnt, dx, dy] : ranked) {
            if (emitted >= 4)
                break;
            vector<uint8_t> mmask(size_t(bw) * size_t(bh), 0);
            for (int ly = 0; ly < bh; ++ly) {
                int gy = by + ly;
                int sy = gy + dy;
                if (sy < 0 || sy >= h)
                    continue;
                for (int lx = 0; lx < bw; ++lx) {
                    size_t li = size_t(ly) * bw + lx;
                    if (claimed[li])
                        continue;
                    int gx = bx + lx;
                    int sx = gx + dx;
                    if (sx < 0 || sx >= w)
                        continue;
                    size_t gi = size_t(gy) * w + gx;
                    if (!ctx.is_exact(gi) || ctx.is_excl(gi) || ctx.comp_at(gx, gy) != int(ci))
                        continue;
                    if (ctx.base.data[size_t(sy) * w + sx] == ctx.cand.data[gi])
                        mmask[li] = 1;
                }
            }
            auto cm = extract_largest_connected(mmask, bx, by, bw, bh, claimed);
            if (cm.largest_connected < 256)
                continue;

            Rect trect = cm.largest_bbox;
            Rect srect = {trect.x + dx, trect.y + dy, trect.w, trect.h};
            if (srect.x < 0 || srect.y < 0 || srect.x + srect.w > w || srect.y + srect.h > h)
                continue;

            double self_sim = measure_source_self_similarity(ctx, comp.bbox, srect, dx, dy, false);
            double self_thresh = ctx.cfg.ignore_regular_pattern ? 0.20 : 0.35;
            if (self_sim >= self_thresh && ctx.cfg.ignore_regular_pattern) {
                regular_suppressed = true;
                continue;
            }

            uint64_t denom = max<uint64_t>(1, comp_exact_total[ci]);
            double ratio = double(cm.total_pixels) / double(denom);

            Finding f;
            f.check = DiagnosticCheck::copy;
            f.target_rect = trect;
            f.source_rect = srect;
            f.offset = array<int, 2>{dx, dy};
            f.inspect = make_inspect(trect, w, h);
            f.evidence.metric = "exact_offset_match_ratio";
            f.evidence.measured = round(ratio * 1e6) / 1e6;
            f.evidence.reference = round(self_sim * 1e6) / 1e6;
            f.evidence.unit = "ratio";
            f.evidence.effective_samples = comp_probes[ci];
            f.evidence.connected_pixels = cm.largest_connected;
            f.evidence.votes = uint64_t(vcnt);
            f.evidence.source_self_match_ratio = round(self_sim * 1e6) / 1e6;
            f.limitations = {"exact_translation_only_no_rotation_scale",
                             "ratio_describes_pixel_identity_not_overall_quality"};
            if (self_sim >= self_thresh) {
                f.code = "regular_pattern_suspected";
                f.severity = Severity::info;
                f.evidence.reliability = Reliability::low;
                f.hints = {"verify_whether_repetition_matches_scene_periodicity"};
                f.sort_score = ratio * 0.25;
            } else {
                f.code = "exact_copy_offset";
                f.severity = (cm.largest_connected >= 1024 || ratio >= 0.15) ? Severity::high
                                                                             : Severity::warn;
                f.evidence.reliability = Reliability::high;
                f.hints = {"observe_target_and_source_side_by_side",
                           "inspect_repeated_pores_and_grooves"};
                f.sort_score = 1.0 + ratio + double(cm.largest_connected) / 65536.0;
                has_exact_finding[ci] = 1;
            }
            findings.push_back(std::move(f));
            ++emitted;
        }
    }

    uint64_t approx_samples = 0;
    if (!ctx.timed_out()) {
        run_approx_stage(ctx, has_exact_finding, findings, approx_samples, regular_suppressed,
                         budget_hit);
        if (budget_hit)
            return;
    }

    if (!findings.empty()) {
        summary.status = CheckStatus::flagged;
        bool any_exact = any_of(findings.begin(), findings.end(),
                                [](const Finding &f) { return f.code == "exact_copy_offset"; });
        bool any_approx = any_of(findings.begin(), findings.end(),
                                 [](const Finding &f) { return f.code == "approx_copy_offset"; });
        summary.reason = any_exact    ? "exact_offset_match"
                         : any_approx ? "approx_offset_match"
                                      : "regular_pattern_suspected";
    } else {
        summary.status = CheckStatus::clean;
        summary.reason = regular_suppressed ? "regular_pattern_suppressed" : "ok";
    }
}

} // namespace pw::studio::diag_detail
