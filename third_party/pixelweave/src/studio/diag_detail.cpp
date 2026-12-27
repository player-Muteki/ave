#include "diagnostics.hpp"
#include <algorithm>
#include <array>
#include <cmath>
#include <tuple>
#include <vector>

namespace pw::studio::diag_detail {
namespace {
using namespace std;

double trimmed_mean(vector<float> &vals) {
    if (vals.empty())
        return 0.0;
    sort(vals.begin(), vals.end());
    size_t n = vals.size();
    size_t cut = n / 10;
    size_t lo = cut;
    size_t hi = max(lo + 1, n - cut);
    double sum = 0;
    for (size_t i = lo; i < hi; ++i)
        sum += double(vals[i]);
    return sum / double(hi - lo);
}

double median_val(vector<float> &vals) {
    if (vals.empty())
        return 0.0;
    size_t mid = vals.size() / 2;
    nth_element(vals.begin(), vals.begin() + ptrdiff_t(mid), vals.end());
    double m = double(vals[mid]);
    if ((vals.size() & 1u) == 0) {
        auto it = max_element(vals.begin(), vals.begin() + ptrdiff_t(mid));
        m = 0.5 * (m + double(*it));
    }
    return m;
}

struct DetailFields {
    vector<float> lap;
    vector<float> imm;
    vector<float> grad;
};

DetailFields compute_detail_fields(const vector<float> &y, int w, int h) {
    const size_t n = size_t(w) * size_t(h);
    DetailFields f{vector<float>(n, 0.f), vector<float>(n, 0.f), vector<float>(n, 0.f)};
    for (int r = 1; r + 1 < h; ++r) {
        for (int c = 1; c + 1 < w; ++c) {
            auto at = [&](int u, int v) { return y[size_t(v) * w + u]; };
            float center = at(c, r);
            float n0 = at(c, r - 1), s0 = at(c, r + 1), w0 = at(c - 1, r), e0 = at(c + 1, r);
            float nw = at(c - 1, r - 1), ne = at(c + 1, r - 1);
            float sw = at(c - 1, r + 1), se = at(c + 1, r + 1);

            size_t i = size_t(r) * w + c;
            f.lap[i] = abs(4.f * center - n0 - s0 - w0 - e0);
            // Immerkaer 3x3 high-pass noise/grain operator.
            f.imm[i] = abs(4.f * center - 2.f * (n0 + s0 + w0 + e0) + (nw + ne + sw + se)) / 6.f;
            float gx = (-nw - 2.f * w0 - sw + ne + 2.f * e0 + se) * 0.25f;
            float gy = (-nw - 2.f * n0 - ne + sw + 2.f * s0 + se) * 0.25f;
            f.grad[i] = hypot(gx, gy);
        }
    }
    return f;
}

struct WindowHit {
    Rect rect{};
    double ratio = 0;
    uint64_t samples = 0;
    string code;
};

} // namespace

void run_detail_check(const Context &ctx, CheckSummary &summary, vector<Finding> &findings,
                      bool &budget_hit) {
    summary.limitations = {"transition_band_includes_intentional_feathering"};

    if (ctx.footprint.exact_changed == 0) {
        summary.status = CheckStatus::not_applicable;
        summary.reason = "zero_changed_pixels";
        return;
    }
    if (ctx.footprint.visible_changed < 256) {
        summary.status = CheckStatus::insufficient_evidence;
        summary.reason = "patch_too_small";
        return;
    }

    uint64_t total_effective = 0;

    for (const auto &comp : ctx.components) {
        if (ctx.timed_out()) {
            budget_hit = true;
            return;
        }
        if (comp.pixels < 256)
            continue;

        RoiBands rb = build_roi_bands(ctx, comp, 36);
        const int rw = rb.rw, rh = rb.rh;

        auto fb = compute_detail_fields(rb.y_base, rw, rh);
        auto fc = compute_detail_fields(rb.y_cand, rw, rh);

        // Gather outer ring luminance quantiles for 4-bucket luminance matching.
        vector<float> outer_y;
        vector<float> outer_lap_all;
        for (int y = 2; y + 2 < rh; ++y) {
            for (int x = 2; x + 2 < rw; ++x) {
                size_t li = size_t(y) * rw + x;
                if (!rb.opaque[li] || rb.dist_out[li] < 6 || rb.dist_out[li] > 32)
                    continue;
                outer_y.push_back(rb.y_base[li]);
                outer_lap_all.push_back(fb.lap[li]);
            }
        }
        if (outer_y.size() < 128)
            continue;

        double global_ref_lap = trimmed_mean(outer_lap_all);
        if (global_ref_lap < 0.0025)
            continue; // Reference region is genuinely smooth/bokeh -> insufficient evidence.

        sort(outer_y.begin(), outer_y.end());
        array<float, 3> q = {outer_y[outer_y.size() / 4], outer_y[outer_y.size() / 2],
                             outer_y[(3 * outer_y.size()) / 4]};
        auto bucket_of = [&](float lum) -> int {
            if (lum <= q[0])
                return 0;
            if (lum <= q[1])
                return 1;
            if (lum <= q[2])
                return 2;
            return 3;
        };

        array<vector<float>, 4> ref_lap_b, ref_grad_b, ref_imm_weak_b;
        for (int y = 2; y + 2 < rh; ++y) {
            for (int x = 2; x + 2 < rw; ++x) {
                size_t li = size_t(y) * rw + x;
                if (!rb.opaque[li] || rb.dist_out[li] < 6 || rb.dist_out[li] > 32)
                    continue;
                int b = bucket_of(rb.y_base[li]);
                ref_lap_b[size_t(b)].push_back(fb.lap[li]);
                ref_grad_b[size_t(b)].push_back(fb.grad[li]);
            }
        }
        array<double, 4> ref_lap{};
        array<float, 4> ref_grad_med{};
        for (int b = 0; b < 4; ++b) {
            ref_lap[size_t(b)] = ref_lap_b[size_t(b)].size() >= 16
                                     ? trimmed_mean(ref_lap_b[size_t(b)])
                                     : global_ref_lap;
            ref_grad_med[size_t(b)] = float(median_val(ref_grad_b[size_t(b)]));
        }

        // Collect weak-gradient outer Immerkaer grain baseline per bucket.
        vector<float> outer_imm_all;
        for (int y = 2; y + 2 < rh; ++y) {
            for (int x = 2; x + 2 < rw; ++x) {
                size_t li = size_t(y) * rw + x;
                if (!rb.opaque[li] || rb.dist_out[li] < 6 || rb.dist_out[li] > 32)
                    continue;
                int b = bucket_of(rb.y_base[li]);
                if (fb.grad[li] <= ref_grad_med[size_t(b)] + 1e-6f) {
                    ref_imm_weak_b[size_t(b)].push_back(fb.imm[li]);
                    outer_imm_all.push_back(fb.imm[li]);
                }
            }
        }
        double global_ref_imm = median_val(outer_imm_all);
        array<double, 4> ref_imm{};
        for (int b = 0; b < 4; ++b) {
            ref_imm[size_t(b)] = ref_imm_weak_b[size_t(b)].size() >= 16
                                     ? median_val(ref_imm_weak_b[size_t(b)])
                                     : global_ref_imm;
        }
        total_effective += uint64_t(outer_y.size());

        // 1. Evaluate core zone (dist_in >= 6) with luminance-bucket matched reference.
        array<vector<float>, 4> core_lap_b, core_imm_b;
        uint64_t core_count = 0;
        for (int y = 2; y + 2 < rh; ++y) {
            for (int x = 2; x + 2 < rw; ++x) {
                size_t li = size_t(y) * rw + x;
                if (!rb.opaque[li] || rb.dist_in[li] < 6)
                    continue;
                int b = bucket_of(rb.y_cand[li]);
                core_lap_b[size_t(b)].push_back(fc.lap[li]);
                if (fc.grad[li] <= ref_grad_med[size_t(b)] + 1e-6f)
                    core_imm_b[size_t(b)].push_back(fc.imm[li]);
                ++core_count;
            }
        }

        const bool is_composite = (ctx.cfg.intent == DiagnosticIntent::composite);
        const double drop_thresh = is_composite ? -1.45 : -1.0;
        const double grain_drop_thresh = is_composite ? -1.55 : -1.15;
        const double over_thresh = is_composite ? 1.60 : 1.30;
        const double grain_over_thresh = is_composite ? 1.70 : 1.40;

        if (core_count >= 192) {
            double w_lap = 0, w_lap_sum = 0;
            double w_imm = 0, w_imm_sum = 0;
            for (int b = 0; b < 4; ++b) {
                size_t cnt = core_lap_b[size_t(b)].size();
                if (cnt >= 16 && ref_lap[size_t(b)] >= 0.002) {
                    double cl = trimmed_mean(core_lap_b[size_t(b)]);
                    w_lap += double(cnt) * log2((cl + 1e-6) / (ref_lap[size_t(b)] + 1e-6));
                    w_lap_sum += double(cnt);
                }
                size_t gcnt = core_imm_b[size_t(b)].size();
                if (gcnt >= 16 && ref_imm[size_t(b)] >= 0.0006) {
                    double ci = median_val(core_imm_b[size_t(b)]);
                    w_imm += double(gcnt) * log2((ci + 1e-6) / (ref_imm[size_t(b)] + 1e-6));
                    w_imm_sum += double(gcnt);
                }
            }
            double r_sharp = w_lap_sum > 0 ? w_lap / w_lap_sum : 0.0;
            double r_grain = w_imm_sum > 0 ? w_imm / w_imm_sum : 0.0;

            if (r_sharp <= drop_thresh || r_grain <= grain_drop_thresh) {
                bool grain_dom = (r_grain <= grain_drop_thresh && r_grain < r_sharp);
                Finding f;
                f.check = DiagnosticCheck::detail;
                f.code = grain_dom ? "grain_loss" : "sharpness_drop";
                f.severity = is_composite ? Severity::warn
                                          : (min(r_sharp, r_grain) <= -1.6 ? Severity::high
                                                                           : Severity::warn);
                f.target_rect = comp.bbox;
                f.inspect = make_inspect(comp.bbox, ctx.base.w, ctx.base.h);
                f.evidence.metric =
                    grain_dom ? "log2_grain_energy_ratio" : "log2_laplacian_energy_ratio";
                f.evidence.measured = round((grain_dom ? r_grain : r_sharp) * 1000.0) / 1000.0;
                f.evidence.reference = 0.0;
                f.evidence.unit = "log2_ratio";
                f.evidence.effective_samples = core_count;
                f.evidence.reliability =
                    core_count >= 1024 ? Reliability::high : Reliability::medium;
                f.limitations = {"transition_band_includes_intentional_feathering"};
                f.hints = {"inspect_interior_sharpness_and_surface_grain"};
                f.sort_score = 0.9 + abs(min(r_sharp, r_grain));
                findings.push_back(std::move(f));
            } else if (r_sharp >= over_thresh || r_grain >= grain_over_thresh) {
                bool grain_dom = (r_grain >= grain_over_thresh && r_grain > r_sharp);
                Finding f;
                f.check = DiagnosticCheck::detail;
                f.code = "detail_overshoot";
                f.severity = is_composite
                                 ? Severity::warn
                                 : (max(r_sharp, r_grain) >= 2.0 ? Severity::high : Severity::warn);
                f.target_rect = comp.bbox;
                f.inspect = make_inspect(comp.bbox, ctx.base.w, ctx.base.h);
                f.evidence.metric =
                    grain_dom ? "log2_grain_energy_ratio" : "log2_laplacian_energy_ratio";
                f.evidence.measured = round((grain_dom ? r_grain : r_sharp) * 1000.0) / 1000.0;
                f.evidence.reference = 0.0;
                f.evidence.unit = "log2_ratio";
                f.evidence.effective_samples = core_count;
                f.evidence.reliability =
                    core_count >= 1024 ? Reliability::high : Reliability::medium;
                f.limitations = {"transition_band_includes_intentional_feathering"};
                f.hints = {"check_for_oversharpening_or_mismatched_noise_floor"};
                f.sort_score = 0.8 + max(r_sharp, r_grain);
                findings.push_back(std::move(f));
            }
        }

        // 2. Localized transition-band sharpness drop scan (catches over-feathered edges like
        //    material boundaries even when the patch core itself stays sharp).
        vector<WindowHit> trans_hits;
        constexpr int kWin = 24;
        constexpr int kStep = 12;
        for (int wy = 2; wy + kWin <= rh - 2; wy += kStep) {
            for (int wx = 2; wx + kWin <= rw - 2; wx += kStep) {
                vector<float> cand_vals, base_vals;
                double ref_sum = 0;
                for (int y = wy; y < wy + kWin; ++y) {
                    for (int x = wx; x < wx + kWin; ++x) {
                        size_t li = size_t(y) * rw + x;
                        if (!rb.opaque[li] || rb.dist_in[li] < 1 || rb.dist_in[li] > 6)
                            continue;
                        cand_vals.push_back(fc.lap[li]);
                        base_vals.push_back(fb.lap[li]);
                        ref_sum += ref_lap[size_t(bucket_of(rb.y_cand[li]))];
                    }
                }
                if (cand_vals.size() < 48)
                    continue;
                double c_med = trimmed_mean(cand_vals);
                double b_med = trimmed_mean(base_vals);
                double r_med = ref_sum / double(cand_vals.size());
                if (r_med < 0.003 || b_med < 0.003)
                    continue;
                double r_ref = log2((c_med + 1e-6) / (r_med + 1e-6));
                double r_base = log2((c_med + 1e-6) / (b_med + 1e-6));
                double trans_ref_th = is_composite ? -1.45 : -1.05;
                double trans_base_th = is_composite ? -1.30 : -0.90;
                if (r_ref <= trans_ref_th && r_base <= trans_base_th) {
                    trans_hits.push_back({{rb.roi.x + wx, rb.roi.y + wy, kWin, kWin},
                                          min(r_ref, r_base),
                                          uint64_t(cand_vals.size()),
                                          "transition_sharpness_drop"});
                }
            }
        }

        if (!trans_hits.empty()) {
            // Cluster nearby transition windows deterministically (within 40 px).
            vector<uint8_t> used(trans_hits.size(), 0);
            for (size_t i = 0; i < trans_hits.size(); ++i) {
                if (used[i])
                    continue;
                used[i] = 1;
                vector<size_t> grp = {i};
                for (size_t k = 0; k < grp.size(); ++k) {
                    const auto &a = trans_hits[grp[k]].rect;
                    for (size_t j = 0; j < trans_hits.size(); ++j) {
                        if (used[j])
                            continue;
                        const auto &b = trans_hits[j].rect;
                        int dx = (b.x + b.w / 2) - (a.x + a.w / 2);
                        int dy = (b.y + b.h / 2) - (a.y + a.h / 2);
                        if (dx * dx + dy * dy <= 40 * 40) {
                            used[j] = 1;
                            grp.push_back(j);
                        }
                    }
                }
                if (grp.size() < 2)
                    continue;
                int x0 = ctx.base.w, y0 = ctx.base.h, x1 = 0, y1 = 0;
                double worst = 0;
                uint64_t samples = 0;
                for (size_t idx : grp) {
                    const auto &h = trans_hits[idx];
                    x0 = min(x0, h.rect.x);
                    y0 = min(y0, h.rect.y);
                    x1 = max(x1, h.rect.x + h.rect.w);
                    y1 = max(y1, h.rect.y + h.rect.h);
                    worst = min(worst, h.ratio);
                    samples += h.samples;
                }
                Rect trect = {x0, y0, max(1, x1 - x0), max(1, y1 - y0)};
                Finding f;
                f.check = DiagnosticCheck::detail;
                f.code = "transition_sharpness_drop";
                f.severity = is_composite ? Severity::warn
                                          : (worst <= -1.6 ? Severity::high : Severity::warn);
                f.target_rect = trect;
                f.inspect = make_inspect(trect, ctx.base.w, ctx.base.h);
                f.evidence.metric = "log2_laplacian_energy_ratio";
                f.evidence.measured = round(worst * 1000.0) / 1000.0;
                f.evidence.reference = 0.0;
                f.evidence.unit = "log2_ratio";
                f.evidence.effective_samples = samples;
                f.evidence.reliability = grp.size() >= 3 ? Reliability::high : Reliability::medium;
                f.limitations = {"transition_band_includes_intentional_feathering"};
                f.hints = {"inspect_transition_boundary_for_over_feathering"};
                f.sort_score = 0.75 + abs(worst) + 0.05 * double(grp.size());
                findings.push_back(std::move(f));
            }
        }
    }

    summary.effective_samples = total_effective;
    if (total_effective == 0) {
        summary.status = CheckStatus::insufficient_evidence;
        summary.reason = "low_reference_detail_energy";
        return;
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
        summary.reason = top->code;
    }
}

} // namespace pw::studio::diag_detail
