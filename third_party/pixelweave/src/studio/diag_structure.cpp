#include "diagnostics.hpp"
#include <algorithm>
#include <array>
#include <cmath>
#include <numbers>
#include <tuple>
#include <vector>

namespace pw::studio::diag_detail {
namespace {
using namespace std;

constexpr float kPi = float(numbers::pi);

void gaussian_blur_separable(const vector<float> &src, vector<float> &dst, int w, int h,
                             float sigma) {
    int radius = max(1, int(ceil(3.f * sigma)));
    vector<float> kern(size_t(2 * radius + 1));
    float sum = 0;
    for (int k = -radius; k <= radius; ++k) {
        float v = exp(-0.5f * float(k * k) / (sigma * sigma));
        kern[size_t(k + radius)] = v;
        sum += v;
    }
    for (float &v : kern)
        v /= sum;

    vector<float> tmp(size_t(w) * size_t(h), 0.f);
    for (int y = 0; y < h; ++y) {
        const float *row = &src[size_t(y) * w];
        float *out = &tmp[size_t(y) * w];
        for (int x = 0; x < w; ++x) {
            float acc = 0;
            for (int k = -radius; k <= radius; ++k) {
                int sx = clamp(x + k, 0, w - 1);
                acc += row[sx] * kern[size_t(k + radius)];
            }
            out[x] = acc;
        }
    }
    dst.assign(size_t(w) * size_t(h), 0.f);
    for (int y = 0; y < h; ++y) {
        float *out = &dst[size_t(y) * w];
        for (int x = 0; x < w; ++x) {
            float acc = 0;
            for (int k = -radius; k <= radius; ++k) {
                int sy = clamp(y + k, 0, h - 1);
                acc += tmp[size_t(sy) * w + x] * kern[size_t(k + radius)];
            }
            out[x] = acc;
        }
    }
}

struct TensorField {
    vector<float> jxx;
    vector<float> jxy;
    vector<float> jyy;
};

TensorField build_structure_tensor(const vector<float> &img, int w, int h, float sigma) {
    const size_t n = size_t(w) * size_t(h);
    vector<float> xx(n, 0.f), xy(n, 0.f), yy(n, 0.f);
    for (int y = 1; y + 1 < h; ++y) {
        for (int x = 1; x + 1 < w; ++x) {
            auto at = [&](int u, int v) { return img[size_t(v) * w + u]; };
            // Scharr 3x3 normalized by 1/32.
            float gx = (-3.f * at(x - 1, y - 1) - 10.f * at(x - 1, y) - 3.f * at(x - 1, y + 1) +
                        3.f * at(x + 1, y - 1) + 10.f * at(x + 1, y) + 3.f * at(x + 1, y + 1)) *
                       (1.f / 32.f);
            float gy = (-3.f * at(x - 1, y - 1) - 10.f * at(x, y - 1) - 3.f * at(x + 1, y - 1) +
                        3.f * at(x - 1, y + 1) + 10.f * at(x, y + 1) + 3.f * at(x + 1, y + 1)) *
                       (1.f / 32.f);
            size_t i = size_t(y) * w + x;
            xx[i] = gx * gx;
            xy[i] = gx * gy;
            yy[i] = gy * gy;
        }
    }
    TensorField tf;
    gaussian_blur_separable(xx, tf.jxx, w, h, sigma);
    gaussian_blur_separable(xy, tf.jxy, w, h, sigma);
    gaussian_blur_separable(yy, tf.jyy, w, h, sigma);
    return tf;
}

struct TensorStats {
    float coherency = 0;
    float trace = 0;
    float tangent = 0; // [0, pi)
    int count = 0;
};

TensorStats summarize_tensor(double sxx, double sxy, double syy, int count) {
    TensorStats st;
    st.count = count;
    if (count <= 0)
        return st;
    double axx = sxx / count;
    double axy = sxy / count;
    double ayy = syy / count;
    double tr = axx + ayy;
    double diff = hypot(axx - ayy, 2.0 * axy);
    st.trace = float(tr);
    st.coherency = tr > 1e-9 ? float(diff / (tr + 1e-9)) : 0.f;
    // Gradient direction is 0.5 * atan2(2*axy, axx - ayy); tangent (stripe axis) is +pi/2.
    double grad_ang = 0.5 * atan2(2.0 * axy, axx - ayy);
    double tang = grad_ang + 0.5 * numbers::pi;
    while (tang < 0)
        tang += numbers::pi;
    while (tang >= numbers::pi)
        tang -= numbers::pi;
    st.tangent = float(tang);
    return st;
}

float acute_angle_deg(float a, float b) {
    float d = abs(a - b);
    while (d >= kPi)
        d -= kPi;
    if (d > 0.5f * kPi)
        d = kPi - d;
    return d * (180.f / kPi);
}

// Estimate the direction of the repeating bands from exterior samples alone.
// The local derivative tensor can follow high-frequency grain instead of the
// broad bands. Select the axis that explains the most exterior variance when
// averaged along lines. Never fit this angle to the repaired side.
float stripe_tangent(const RoiBands &rb, int cx, int cy, float initial) {
    struct Sample {
        int dx, dy;
        float luma;
    };
    vector<Sample> points;
    points.reserve(625);
    double total = 0;
    for (int y = max(2, cy - 12); y <= min(rb.rh - 3, cy + 12); ++y)
        for (int x = max(2, cx - 12); x <= min(rb.rw - 3, cx + 12); ++x) {
            size_t i = size_t(y) * rb.rw + x;
            if (!rb.opaque[i] || rb.dist_out[i] < 5 || rb.dist_out[i] > 28)
                continue;
            points.push_back({x - cx, y - cy, rb.y_base[i]});
            total += rb.y_base[i];
        }
    if (points.size() < 36)
        return initial;
    const double mean = total / points.size();
    double best = -1;
    float tangent = initial;
    auto consider = [&](float angle) {
        const double nx = -sin(angle), ny = cos(angle);
        array<double, 40> sum{}, weight{};
        for (auto p : points) {
            double pos = 19 + p.dx * nx + p.dy * ny;
            int bin = int(pos);
            double f = pos - bin;
            sum[bin] += (1 - f) * (p.luma - mean);
            weight[bin] += 1 - f;
            sum[bin + 1] += f * (p.luma - mean);
            weight[bin + 1] += f;
        }
        double score = 0;
        for (size_t i = 0; i < sum.size(); ++i)
            if (weight[i] >= 2)
                score += sum[i] * sum[i] / weight[i];
        if (score > best) {
            best = score;
            tangent = angle;
        }
    };
    consider(initial);
    for (int deg = -30; deg <= 30; deg += 3)
        consider(initial + deg * (kPi / 180.f));
    const float coarse = tangent;
    for (int half = -5; half <= 5; ++half)
        consider(coarse + half * (kPi / 360.f));
    return tangent;
}

struct PhaseResult {
    bool periodic = false;
    int period = 0;
    double phase_shift = 0; // [0, 0.5]
    double zero_corr = 0;
    double best_corr = 0;
};

PhaseResult estimate_phase_shift(const vector<double> &p_out, const vector<int> &c_out,
                                 const vector<double> &p_in, const vector<int> &c_in) {
    PhaseResult res;
    const int n = int(p_out.size());
    // Find longest contiguous run where both outer and inner profiles have samples.
    int best_lo = 0, best_len = 0, cur_lo = 0, cur_len = 0;
    for (int i = 0; i < n; ++i) {
        if (c_out[size_t(i)] >= 2 && c_in[size_t(i)] >= 2) {
            if (cur_len == 0)
                cur_lo = i;
            ++cur_len;
            if (cur_len > best_len) {
                best_len = cur_len;
                best_lo = cur_lo;
            }
        } else {
            cur_len = 0;
        }
    }
    if (best_len < 12)
        return res;

    vector<double> a(static_cast<size_t>(best_len));
    vector<double> b(static_cast<size_t>(best_len));
    double ma = 0, mb = 0;
    for (int i = 0; i < best_len; ++i) {
        a[size_t(i)] = p_out[size_t(best_lo + i)] / c_out[size_t(best_lo + i)];
        b[size_t(i)] = p_in[size_t(best_lo + i)] / c_in[size_t(best_lo + i)];
        ma += a[size_t(i)];
        mb += b[size_t(i)];
    }
    ma /= best_len;
    mb /= best_len;
    double va = 0, vb = 0;
    for (int i = 0; i < best_len; ++i) {
        a[size_t(i)] -= ma;
        b[size_t(i)] -= mb;
        va += a[size_t(i)] * a[size_t(i)];
        vb += b[size_t(i)] * b[size_t(i)];
    }
    if (va < best_len * 1e-5 || vb < best_len * 1e-5)
        return res;

    // Autocorrelation of p_out to detect dominant stripe period T in [4, min(22, best_len - 4)].
    int max_lag = min(22, best_len - 4);
    bool dipped = false;
    int period = 0;
    double best_ac = 0.32;
    for (int lag = 1; lag <= max_lag; ++lag) {
        double s = 0, n1 = 0, n2 = 0;
        for (int i = 0; i + lag < best_len; ++i) {
            s += a[size_t(i)] * a[size_t(i + lag)];
            n1 += a[size_t(i)] * a[size_t(i)];
            n2 += a[size_t(i + lag)] * a[size_t(i + lag)];
        }
        double ac = (n1 > 1e-9 && n2 > 1e-9) ? s / sqrt(n1 * n2) : 0.0;
        if (ac < 0.05)
            dipped = true;
        if (dipped && lag >= 4 && ac > best_ac) {
            best_ac = ac;
            period = lag;
        }
    }
    if (period < 4)
        return res;

    auto xcorr = [&](int shift) -> double {
        double s = 0, n1 = 0, n2 = 0;
        int cnt = 0;
        for (int i = 0; i < best_len; ++i) {
            int j = i + shift;
            if (j < 0 || j >= best_len)
                continue;
            s += a[size_t(i)] * b[size_t(j)];
            n1 += a[size_t(i)] * a[size_t(i)];
            n2 += b[size_t(j)] * b[size_t(j)];
            ++cnt;
        }
        if (cnt < 8 || n1 < 1e-9 || n2 < 1e-9)
            return -1.0;
        return s / sqrt(n1 * n2);
    };

    double zc = xcorr(0);
    int half_t = period / 2;
    int best_shift = 0;
    double bc = zc;
    for (int sh = -half_t; sh <= half_t; ++sh) {
        double c = xcorr(sh);
        if (c > bc) {
            bc = c;
            best_shift = sh;
        }
    }
    res.periodic = true;
    res.period = period;
    res.zero_corr = zc;
    res.best_corr = bc;
    res.phase_shift = double(abs(best_shift)) / double(period);
    return res;
}

struct StationAlert {
    int gx = 0;
    int gy = 0;
    string code;
    double measured = 0;
    double reference = 0;
    string metric;
    string unit;
    bool corner_near = false;
    double score = 0;
};

} // namespace

void run_structure_check(const Context &ctx, CheckSummary &summary, vector<Finding> &findings,
                         bool &budget_hit) {
    summary.limitations = {"boundary_near_material_corner_reduced_confidence"};

    if (ctx.footprint.exact_changed == 0) {
        summary.status = CheckStatus::not_applicable;
        summary.reason = "zero_changed_pixels";
        return;
    }
    if (ctx.cfg.intent == DiagnosticIntent::composite) {
        summary.status = CheckStatus::not_applicable;
        summary.reason = "intent_composite_allows_new_boundary";
        return;
    }
    if (ctx.footprint.visible_changed < 256) {
        summary.status = CheckStatus::insufficient_evidence;
        summary.reason = "patch_too_small";
        return;
    }

    uint64_t total_effective = 0;
    vector<StationAlert> alerts;

    for (const auto &comp : ctx.components) {
        if (ctx.timed_out()) {
            budget_hit = true;
            return;
        }
        if (comp.pixels < 256)
            continue;

        RoiBands rb = build_roi_bands(ctx, comp, 36);
        if (!ctx.cfg.reference_light.empty()) {
            // A barrier can put a different material immediately beside the hole.
            // Do not extrapolate its tangent across a protected boundary.
            for (size_t i = 0; i < rb.opaque.size(); ++i) {
                int x = rb.roi.x + int(i % rb.rw), y = rb.roi.y + int(i / rb.rw);
                if (!rb.in_comp[i] && !ctx.cfg.reference_light[size_t(y) * ctx.base.w + x])
                    rb.opaque[i] = 0;
            }
        }
        const int rw = rb.rw, rh = rb.rh;
        auto tf_base = build_structure_tensor(rb.y_base, rw, rh, 2.0f);
        auto tf_cand = build_structure_tensor(rb.y_cand, rw, rh, 2.0f);

        // Select deterministic boundary stations spaced >= 14 px apart along dist_in == 1.
        vector<pair<int, int>> stations;
        for (int y = 4; y + 4 < rh; ++y) {
            for (int x = 4; x + 4 < rw; ++x) {
                if (rb.dist_in[size_t(y) * rw + x] != 1)
                    continue;
                bool far_enough = true;
                for (const auto &[sx, sy] : stations) {
                    if ((sx - x) * (sx - x) + (sy - y) * (sy - y) < 14 * 14) {
                        far_enough = false;
                        break;
                    }
                }
                if (far_enough)
                    stations.emplace_back(x, y);
            }
        }

        for (const auto &[bx, by] : stations) {
            if (ctx.timed_out()) {
                budget_hit = true;
                return;
            }
            // Outward boundary normal from signed distance gradient.
            float nx = 0, ny = 0;
            for (int dy = -2; dy <= 2; ++dy) {
                for (int dx = -2; dx <= 2; ++dx) {
                    size_t li = size_t(by + dy) * rw + (bx + dx);
                    float sd = float(rb.dist_out[li]) - float(rb.dist_in[li]);
                    nx += float(dx) * sd;
                    ny += float(dy) * sd;
                }
            }
            float nlen = hypot(nx, ny);
            if (nlen < 1e-3f)
                continue;
            nx /= nlen;
            ny /= nlen;

            int ox_c = clamp(int(lround(bx + 15.f * nx)), 0, rw - 1);
            int oy_c = clamp(int(lround(by + 15.f * ny)), 0, rh - 1);
            int ix_c = clamp(int(lround(bx - 13.f * nx)), 0, rw - 1);
            int iy_c = clamp(int(lround(by - 13.f * ny)), 0, rh - 1);

            double out_xx = 0, out_xy = 0, out_yy = 0;
            int out_cnt = 0;
            for (int y = max(2, oy_c - 11); y <= min(rh - 3, oy_c + 11); ++y) {
                for (int x = max(2, ox_c - 11); x <= min(rw - 3, ox_c + 11); ++x) {
                    size_t li = size_t(y) * rw + x;
                    if (!rb.opaque[li] || rb.dist_out[li] < 5 || rb.dist_out[li] > 28)
                        continue;
                    out_xx += tf_base.jxx[li];
                    out_xy += tf_base.jxy[li];
                    out_yy += tf_base.jyy[li];
                    ++out_cnt;
                }
            }
            double in_xx = 0, in_xy = 0, in_yy = 0;
            double bin_xx = 0, bin_xy = 0, bin_yy = 0;
            int in_cnt = 0;
            for (int y = max(2, iy_c - 11); y <= min(rh - 3, iy_c + 11); ++y) {
                for (int x = max(2, ix_c - 11); x <= min(rw - 3, ix_c + 11); ++x) {
                    size_t li = size_t(y) * rw + x;
                    if (!rb.opaque[li] || rb.dist_in[li] < 4 || rb.dist_in[li] > 26)
                        continue;
                    in_xx += tf_cand.jxx[li];
                    in_xy += tf_cand.jxy[li];
                    in_yy += tf_cand.jyy[li];
                    bin_xx += tf_base.jxx[li];
                    bin_xy += tf_base.jxy[li];
                    bin_yy += tf_base.jyy[li];
                    ++in_cnt;
                }
            }
            if (out_cnt < 36 || in_cnt < 36)
                continue;

            auto st_out = summarize_tensor(out_xx, out_xy, out_yy, out_cnt);
            if (st_out.coherency < 0.36f || st_out.trace < 2.0e-4f)
                continue;

            // Stripes must cross the patch boundary rather than run purely parallel to it.
            float tx = cos(st_out.tangent), ty = sin(st_out.tangent);
            if (abs(tx * nx + ty * ny) < 0.28f)
                continue;

            ++total_effective;
            auto st_in = summarize_tensor(in_xx, in_xy, in_yy, in_cnt);
            auto st_bin = summarize_tensor(bin_xx, bin_xy, bin_yy, in_cnt);
            float dtheta_cand = acute_angle_deg(st_out.tangent, st_in.tangent);
            float dtheta_base = acute_angle_deg(st_out.tangent, st_bin.tangent);
            bool corner = (dtheta_base > 25.f);

            // 1D stripe projection along shared stripe normal u = (-ty, tx).
            const float axis = stripe_tangent(rb, ox_c, oy_c, st_out.tangent);
            float ux = -sin(axis), uy = cos(axis);
            constexpr int kHalf = 16;
            vector<double> p_out(size_t(2 * kHalf + 1), 0.0);
            vector<int> c_out(size_t(2 * kHalf + 1), 0);
            vector<double> p_in(size_t(2 * kHalf + 1), 0.0);
            vector<int> c_in(size_t(2 * kHalf + 1), 0);

            for (int y = max(2, oy_c - 12); y <= min(rh - 3, oy_c + 12); ++y) {
                for (int x = max(2, ox_c - 12); x <= min(rw - 3, ox_c + 12); ++x) {
                    size_t li = size_t(y) * rw + x;
                    if (!rb.opaque[li] || rb.dist_out[li] < 5 || rb.dist_out[li] > 28)
                        continue;
                    int b = int(lround(float(x - bx) * ux + float(y - by) * uy)) + kHalf;
                    if (b >= 0 && b <= 2 * kHalf) {
                        p_out[size_t(b)] += rb.y_base[li];
                        ++c_out[size_t(b)];
                    }
                }
            }
            for (int y = max(2, iy_c - 12); y <= min(rh - 3, iy_c + 12); ++y) {
                for (int x = max(2, ix_c - 12); x <= min(rw - 3, ix_c + 12); ++x) {
                    size_t li = size_t(y) * rw + x;
                    if (!rb.opaque[li] || rb.dist_in[li] < 4 || rb.dist_in[li] > 26)
                        continue;
                    int b = int(lround(float(x - bx) * ux + float(y - by) * uy)) + kHalf;
                    if (b >= 0 && b <= 2 * kHalf) {
                        p_in[size_t(b)] += rb.y_cand[li];
                        ++c_in[size_t(b)];
                    }
                }
            }

            auto ph = estimate_phase_shift(p_out, c_out, p_in, c_in);
            int gx = rb.roi.x + bx;
            int gy = rb.roi.y + by;

            if (ph.periodic && ph.best_corr >= 0.48 && (ph.best_corr - ph.zero_corr) >= 0.30 &&
                ph.phase_shift >= 0.20 && !corner) {
                alerts.push_back({gx, gy, "stripe_phase_shift",
                                  round(ph.phase_shift * 1000.0) / 1000.0, 0.08,
                                  "normalized_phase_offset", "cycles", corner,
                                  1.0 + ph.phase_shift + (ph.best_corr - ph.zero_corr)});
            } else if (st_in.coherency >= 0.28f && dtheta_cand >= 28.f &&
                       dtheta_cand >= dtheta_base + 18.f) {
                alerts.push_back({gx, gy, "orientation_discontinuity",
                                  round(double(dtheta_cand) * 100.0) / 100.0,
                                  round(double(dtheta_base) * 100.0) / 100.0,
                                  "boundary_orientation_jump", "degrees", corner,
                                  0.8 + double(dtheta_cand) / 90.0});
            } else if (st_out.coherency >= 0.54f && st_in.coherency < 0.14f &&
                       st_bin.coherency >= 0.35f && !corner) {
                alerts.push_back(
                    {gx, gy, "structure_break", round(double(st_in.coherency) * 1000.0) / 1000.0,
                     round(double(st_out.coherency) * 1000.0) / 1000.0, "inner_structure_coherency",
                     "coherency", corner, 0.7 + double(st_out.coherency - st_in.coherency)});
            }
        }
    }

    summary.effective_samples = total_effective;
    if (total_effective == 0) {
        summary.status = CheckStatus::insufficient_evidence;
        summary.reason = "no_dominant_boundary_structure";
        return;
    }

    if (alerts.empty()) {
        summary.status = CheckStatus::clean;
        summary.reason = "ok";
        return;
    }

    // Spatially cluster nearby station alerts (within 56 px) deterministically.
    vector<uint8_t> used(alerts.size(), 0);
    for (size_t i = 0; i < alerts.size(); ++i) {
        if (used[i])
            continue;
        used[i] = 1;
        vector<size_t> group = {i};
        for (size_t k = 0; k < group.size(); ++k) {
            const auto &a = alerts[group[k]];
            for (size_t j = 0; j < alerts.size(); ++j) {
                if (used[j])
                    continue;
                int dx = alerts[j].gx - a.gx;
                int dy = alerts[j].gy - a.gy;
                if (dx * dx + dy * dy <= 56 * 56) {
                    used[j] = 1;
                    group.push_back(j);
                }
            }
        }
        // Require either >= 2 supporting stations or a very high-confidence single phase shift.
        const StationAlert *best = &alerts[group[0]];
        int x0 = best->gx, x1 = best->gx, y0 = best->gy, y1 = best->gy;
        bool any_corner = false;
        for (size_t idx : group) {
            const auto &al = alerts[idx];
            x0 = min(x0, al.gx);
            x1 = max(x1, al.gx);
            y0 = min(y0, al.gy);
            y1 = max(y1, al.gy);
            any_corner |= al.corner_near;
            if (al.score > best->score)
                best = &al;
        }
        if (group.size() < 2 && best->score < 1.55)
            continue;

        Rect trect = expand_rect({x0, y0, max(1, x1 - x0 + 1), max(1, y1 - y0 + 1)}, 24, ctx.base.w,
                                 ctx.base.h);
        Finding f;
        f.check = DiagnosticCheck::structure;
        f.code = best->code;
        f.severity = (group.size() >= 3 && !any_corner) ? Severity::high : Severity::warn;
        f.target_rect = trect;
        f.inspect = make_inspect(trect, ctx.base.w, ctx.base.h);
        f.evidence.metric = best->metric;
        f.evidence.measured = best->measured;
        f.evidence.reference = best->reference;
        f.evidence.unit = best->unit;
        f.evidence.effective_samples = uint64_t(group.size());
        f.evidence.reliability =
            any_corner ? Reliability::low
                       : (group.size() >= 3 ? Reliability::high : Reliability::medium);
        f.limitations = {"boundary_near_material_corner_reduced_confidence"};
        f.hints = {best->code == "stripe_phase_shift"
                       ? "check_stripe_phase_alignment_across_boundary"
                       : "inspect_texture_direction_continuity_at_boundary"};
        f.sort_score = best->score + 0.1 * double(group.size());
        findings.push_back(std::move(f));
    }

    if (findings.empty()) {
        summary.status = CheckStatus::clean;
        summary.reason = "ok";
    } else {
        auto top =
            max_element(findings.begin(), findings.end(), [](const Finding &a, const Finding &b) {
                return make_tuple(int(a.severity), a.sort_score) <
                       make_tuple(int(b.severity), b.sort_score);
            });
        summary.status = CheckStatus::flagged;
        summary.reason = top->code == "stripe_phase_shift" ? "boundary_phase_mismatch"
                                                           : "boundary_structure_break";
    }
}

} // namespace pw::studio::diag_detail
