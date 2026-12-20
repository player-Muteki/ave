#include "diagnostics.hpp"
#include <algorithm>
#include <cmath>
#include <tuple>
#include <vector>

namespace pw::studio::diag_detail {
namespace {
using namespace std;

void box_mean(const vector<float> &src, vector<float> &dst, int w, int h, int r) {
    vector<float> tmp(size_t(w) * size_t(h), 0.f);
    for (int y = 0; y < h; ++y) {
        const float *row = &src[size_t(y) * w];
        float *out = &tmp[size_t(y) * w];
        vector<double> ps(size_t(w + 1), 0.0);
        for (int x = 0; x < w; ++x)
            ps[size_t(x + 1)] = ps[size_t(x)] + double(row[x]);
        for (int x = 0; x < w; ++x) {
            int l = max(0, x - r);
            int ri = min(w - 1, x + r);
            out[x] = float((ps[size_t(ri + 1)] - ps[size_t(l)]) / double(ri - l + 1));
        }
    }
    dst.assign(size_t(w) * size_t(h), 0.f);
    vector<double> ps(size_t(h + 1), 0.0);
    for (int x = 0; x < w; ++x) {
        ps[0] = 0.0;
        for (int y = 0; y < h; ++y)
            ps[size_t(y + 1)] = ps[size_t(y)] + double(tmp[size_t(y) * w + x]);
        for (int y = 0; y < h; ++y) {
            int t = max(0, y - r);
            int b = min(h - 1, y + r);
            dst[size_t(y) * w + x] = float((ps[size_t(b + 1)] - ps[size_t(t)]) / double(b - t + 1));
        }
    }
}

// Fast exact O(N) edge-preserving Guided Filter (He et al. 2013) on linear luminance.
vector<float> guided_filter_self(const vector<float> &img, int w, int h, int r, float eps) {
    const size_t n = size_t(w) * size_t(h);
    vector<float> mean_i, mean_ii, ii(n);
    for (size_t i = 0; i < n; ++i)
        ii[i] = img[i] * img[i];
    box_mean(img, mean_i, w, h, r);
    box_mean(ii, mean_ii, w, h, r);
    vector<float> a(n), b(n);
    for (size_t i = 0; i < n; ++i) {
        float var = max(0.f, mean_ii[i] - mean_i[i] * mean_i[i]);
        a[i] = var / (var + eps);
        b[i] = mean_i[i] - a[i] * mean_i[i];
    }
    vector<float> mean_a, mean_b;
    box_mean(a, mean_a, w, h, r);
    box_mean(b, mean_b, w, h, r);
    vector<float> out(n);
    for (size_t i = 0; i < n; ++i)
        out[i] = max(0.f, mean_a[i] * img[i] + mean_b[i]);
    return out;
}

double window_median(const vector<float> &img, const RoiBands &rb, bool inside, int cx, int cy,
                     int rad, int &valid_count) {
    const int w = rb.rw, h = rb.rh;
    vector<float> vals;
    vals.reserve(size_t((2 * rad + 1) * (2 * rad + 1)));
    for (int y = max(0, cy - rad); y <= min(h - 1, cy + rad); ++y) {
        for (int x = max(0, cx - rad); x <= min(w - 1, cx + rad); ++x) {
            size_t li = size_t(y) * w + x;
            if (rb.opaque[li] && (inside ? rb.in_comp[li] != 0 : rb.dist_out[li] != 0))
                vals.push_back(img[li]);
        }
    }
    valid_count = int(vals.size());
    if (vals.empty())
        return 0.0;
    size_t mid = vals.size() / 2;
    nth_element(vals.begin(), vals.begin() + ptrdiff_t(mid), vals.end());
    double med = double(vals[mid]);
    if ((vals.size() & 1u) == 0) {
        auto it = max_element(vals.begin(), vals.begin() + ptrdiff_t(mid));
        med = 0.5 * (med + double(*it));
    }
    return med;
}

struct ReversalHit {
    int gx = 0;
    int gy = 0;
    double peak = 0;
    vector<ProfilePoint> profile;
};

} // namespace

void run_light_check(const Context &ctx, CheckSummary &summary, vector<Finding> &findings,
                     bool &budget_hit) {
    summary.limitations = {"single_image_albedo_lighting_ambiguity"};

    if (ctx.footprint.exact_changed == 0) {
        summary.status = CheckStatus::not_applicable;
        summary.reason = "zero_changed_pixels";
        return;
    }
    if (ctx.cfg.intent == DiagnosticIntent::grade) {
        summary.status = CheckStatus::not_applicable;
        summary.reason = "intent_grade_expects_lighting_change";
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

        RoiBands rb = build_roi_bands(ctx, comp, 48);
        const int rw = rb.rw, rh = rb.rh;

        auto illumination = [&](size_t i) {
            if (ctx.cfg.reference_light.empty())
                return 1.f;
            int x = rb.roi.x + int(i % rw), y = rb.roi.y + int(i / rw);
            return ctx.cfg.reference_light[size_t(y) * ctx.base.w + x];
        };
        // Check outer ring non-saturated reference coverage.
        uint64_t ref_valid = 0;
        for (size_t i = 0; i < rb.y_base.size(); ++i) {
            if (rb.opaque[i] && illumination(i) > 0 && rb.dist_out[i] >= 5 && rb.dist_out[i] <= 36 &&
                rb.y_base[i] >= 0.005f && rb.y_base[i] <= 0.98f)
                ++ref_valid;
        }
        if (ref_valid < 64)
            continue;
        bool sampled_profile = false;

        auto l_cand = guided_filter_self(rb.y_cand, rw, rh, 10, 0.008f);

        // 1. General shadow-edge / boundary profile reversal scan:
        //    Inspect boundary stations every 10 px. Along the outward boundary normal n,
        //    sample deep and near the inside edge and two exterior stations.
        //    On thin objects a fixed 44 px step can reach the opposite background.
        //    When base shows a strong monotonic step or smooth transition across the boundary
        //    (e.g., shadow -> sunlit side) while cand introduces a large non-monotonic reversal
        //    peak or dark trench inside the edit zone, flag shadow_profile_reversal.
        vector<ReversalHit> rev_hits;
        vector<pair<int, int>> b_stations;
        for (int y = 6; y + 6 < rh; ++y) {
            for (int x = 6; x + 6 < rw; ++x) {
                if (rb.dist_in[size_t(y) * rw + x] != 1)
                    continue;
                bool ok = true;
                for (const auto &[sx, sy] : b_stations) {
                    if ((sx - x) * (sx - x) + (sy - y) * (sy - y) < 10 * 10) {
                        ok = false;
                        break;
                    }
                }
                if (ok)
                    b_stations.emplace_back(x, y);
            }
        }

        for (const auto &[bx, by] : b_stations) {
            if (ctx.timed_out()) {
                budget_hit = true;
                return;
            }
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

            // Stop on the first exit, even when the ray later re-enters a curved
            // component. Keep the two interior samples distinct and on the object.
            int depth = 0;
            for (int i = 1; i <= 60; ++i) {
                int u = int(lround(bx - float(i) * nx));
                int v = int(lround(by - float(i) * ny));
                if (u < 0 || u >= rw || v < 0 || v >= rh ||
                    !rb.in_comp[size_t(v) * rw + u])
                    break;
                depth = i;
            }
            if (depth < 10)
                continue;
            const int far_in = min(44, depth * 3 / 4);
            const int near_in = max(3, int(lround(far_in * 14.0 / 44.0)));
            const int radius = min(5, (far_in - near_in - 1) / 2);
            const int kOffsets[4] = {-far_in, -near_in, 6, 36};
            ProfilePoint pts[4];
            bool all_ok = true;
            for (int s = 0; s < 4; ++s) {
                int lx = int(lround(bx + float(kOffsets[s]) * nx));
                int ly = int(lround(by + float(kOffsets[s]) * ny));
                if (lx < 5 || ly < 5 || lx + 5 >= rw || ly + 5 >= rh) {
                    all_ok = false;
                    break;
                }
                int cb = 0, cc = 0;
                const int rad = s < 2 ? radius : 5;
                const int minimum = (2 * rad + 1) * (2 * rad + 1) / 2;
                double mb = window_median(rb.y_base, rb, s < 2, lx, ly, rad, cb);
                double mc = window_median(rb.y_cand, rb, s < 2, lx, ly, rad, cc);
                if (cb < minimum || cc < minimum) {
                    all_ok = false;
                    break;
                }
                pts[s] = {rb.roi.x + lx, rb.roi.y + ly, round(mb * 10000.0) / 10000.0,
                          round(mc * 10000.0) / 10000.0};
            }
            if (!all_ok)
                continue;
            sampled_profile = true;

            // Check whether station 1 (inside patch near boundary) creates a sharp non-monotonic
            // luminance reversal (bright crescent or dark trench) between station 0 and station 2.
            double base_hi = max(pts[0].source, pts[2].source);
            double base_lo = min(pts[0].source, pts[2].source);
            double cand_hi = max(pts[0].candidate, pts[2].candidate);
            double cand_lo = min(pts[0].candidate, pts[2].candidate);

            double base_excursion = max(0.0, max(pts[1].source - base_hi, base_lo - pts[1].source));
            double cand_bright_rev = pts[1].candidate - cand_hi;
            double cand_dark_rev = cand_lo - pts[1].candidate;
            double cand_excursion = max(cand_bright_rev, cand_dark_rev);
            double delta1 = abs(pts[1].candidate - pts[1].source);

            // Require a genuine exterior shadow step OR strong unmotivated reversal peak.
            double outer_ratio = max(pts[3].source, 0.01) / max(pts[2].source, 0.01);
            double inv_outer_ratio = max(pts[2].source, 0.01) / max(pts[3].source, 0.01);
            bool near_shadow_step = max(outer_ratio, inv_outer_ratio) >= 1.8 ||
                                    abs(pts[3].source - pts[2].source) >= 0.10;
            double min_exc = near_shadow_step ? 0.12 : 0.18;

            if (cand_excursion >= min_exc && delta1 >= 0.12 && base_excursion < 0.05) {
                rev_hits.push_back(
                    {pts[1].x, pts[1].y, cand_excursion, {pts[0], pts[1], pts[2], pts[3]}});
            }
        }

        if (sampled_profile || (ctx.cfg.intent != DiagnosticIntent::composite &&
                                ctx.cfg.intent != DiagnosticIntent::replace))
            total_effective += ref_valid;
        bool comp_flagged_reversal = false;
        if (!rev_hits.empty()) {
            // Cluster reversal hits within 64 px deterministically.
            vector<uint8_t> used(rev_hits.size(), 0);
            for (size_t i = 0; i < rev_hits.size(); ++i) {
                if (used[i])
                    continue;
                used[i] = 1;
                vector<size_t> grp = {i};
                for (size_t k = 0; k < grp.size(); ++k) {
                    const auto &a = rev_hits[grp[k]];
                    for (size_t j = 0; j < rev_hits.size(); ++j) {
                        if (used[j])
                            continue;
                        int dx = rev_hits[j].gx - a.gx;
                        int dy = rev_hits[j].gy - a.gy;
                        if (dx * dx + dy * dy <= 64 * 64) {
                            used[j] = 1;
                            grp.push_back(j);
                        }
                    }
                }
                const ReversalHit *best = &rev_hits[grp[0]];
                int x0 = best->gx, x1 = best->gx, y0 = best->gy, y1 = best->gy;
                for (size_t idx : grp) {
                    const auto &h = rev_hits[idx];
                    x0 = min(x0, h.gx);
                    x1 = max(x1, h.gx);
                    y0 = min(y0, h.gy);
                    y1 = max(y1, h.gy);
                    if (h.peak > best->peak)
                        best = &h;
                }
                if (grp.size() < 2 && best->peak < 0.20)
                    continue;

                Rect trect = expand_rect({x0, y0, max(1, x1 - x0 + 1), max(1, y1 - y0 + 1)}, 24,
                                         ctx.base.w, ctx.base.h);
                Finding f;
                f.check = DiagnosticCheck::light;
                f.code = "shadow_profile_reversal";
                f.severity = (ctx.cfg.intent == DiagnosticIntent::composite)
                                 ? Severity::warn
                                 : (best->peak >= 0.20 ? Severity::high : Severity::warn);
                f.target_rect = trect;
                f.inspect = make_inspect(trect, ctx.base.w, ctx.base.h);
                f.evidence.metric = "linear_luminance_reversal_peak";
                f.evidence.measured = round(best->peak * 10000.0) / 10000.0;
                f.evidence.reference = 0.0;
                f.evidence.unit = "linear_y";
                f.evidence.effective_samples = uint64_t(grp.size()) * 121;
                f.evidence.reliability = (grp.size() >= 2 && best->peak >= 0.18)
                                             ? Reliability::high
                                             : Reliability::medium;
                f.evidence.profile = best->profile;
                f.limitations = {"single_image_albedo_lighting_ambiguity"};
                f.hints = {"inspect_shadow_line_continuity", "relight_interior_before_final_blend"};
                f.sort_score = 1.2 + best->peak * 2.0 + 0.05 * double(grp.size());
                findings.push_back(std::move(f));
                comp_flagged_reversal = true;
            }
        }

        // 2. Interior low-frequency harmonic illumination drift (skip for composite / replace
        //    where pasting a new bright or dark object is expected).
        if (!comp_flagged_reversal && ctx.cfg.intent != DiagnosticIntent::composite &&
            ctx.cfg.intent != DiagnosticIntent::replace) {
            const int step = 4;
            const int gw = max(4, (rw + step - 1) / step);
            const int gh = max(4, (rh + step - 1) / step);
            // Neither the initial guess nor a boundary filter may depend on
            // the old object. Use normalized exterior-only luminance samples.
            vector<float> measured(rb.y_base.size()), weight(rb.y_base.size());
            double sum = 0;
            size_t count = 0;
            for (size_t i = 0; i < measured.size(); ++i) {
                if (rb.in_comp[i] || !rb.opaque[i])
                    continue;
                int x = rb.roi.x + int(i % rw), y = rb.roi.y + int(i / rw);
                size_t p = size_t(y) * ctx.base.w + x;
                if (ctx.is_excl(p) || ctx.is_vis(p) || illumination(i) <= 0)
                    continue;
                measured[i] = rb.y_base[i] / illumination(i);
                weight[i] = 1;
                sum += measured[i];
                ++count;
            }
            if (!count)
                continue;
            vector<float> exterior(measured.size()), confidence(measured.size());
            box_mean(measured, exterior, rw, rh, 10);
            box_mean(weight, confidence, rw, rh, 10);
            vector<float> u(size_t(gw) * size_t(gh), float(sum / count));
            vector<uint8_t> solve_mask(size_t(gw) * size_t(gh), 0);
            int solve_cells = 0;

            for (int gy = 0; gy < gh; ++gy) {
                int ly = min(rh - 1, gy * step + step / 2);
                for (int gx = 0; gx < gw; ++gx) {
                    int lx = min(rw - 1, gx * step + step / 2);
                    size_t li = size_t(ly) * rw + lx;
                    size_t gi = size_t(gy) * gw + gx;
                    if (!rb.in_comp[li] && confidence[li] > 0.01f)
                        u[gi] = exterior[li] / confidence[li];
                    else if (gx > 0 && gy > 0 && gx + 1 < gw && gy + 1 < gh) {
                        solve_mask[gi] = 1;
                        ++solve_cells;
                    }
                }
            }

            if (solve_cells >= 12) {
                for (int iter = 0; iter < 256; ++iter) {
                    float residual = 0;
                    if (ctx.timed_out()) {
                        budget_hit = true;
                        return;
                    }
                    for (int gy = 1; gy + 1 < gh; ++gy) {
                        for (int gx = 1; gx + 1 < gw; ++gx) {
                            size_t gi = size_t(gy) * gw + gx;
                            if (!solve_mask[gi])
                                continue;
                            float mean = 0.25f * (u[gi-1] + u[gi+1] + u[gi-gw] + u[gi+gw]);
                            residual = max(residual, abs(mean - u[gi]));
                            u[gi] += 1.75f * (mean - u[gi]);
                        }
                    }
                    if (residual < 1e-5f)
                        break;
                }

                uint64_t drift_px = 0;
                double max_ev = 0;
                double mean_ev = 0;
                int dx0 = rw, dy0 = rh, dx1 = -1, dy1 = -1;
                for (int y = 0; y < rh; ++y) {
                    int gy = min(gh - 1, y / step);
                    for (int x = 0; x < rw; ++x) {
                        size_t li = size_t(y) * rw + x;
                        if (!rb.in_comp[li] || !rb.opaque[li] || rb.dist_in[li] < 4)
                            continue;
                        int gx = min(gw - 1, x / step);
                        float factor = illumination(li);
                        float ref_l = u[size_t(gy) * gw + gx] * (factor > 0 ? factor : 1.f);
                        float cand_l = l_cand[li];
                        double ev = abs(log2(double(cand_l + 0.02f) / double(ref_l + 0.02f)));
                        double diff = abs(double(cand_l) - double(ref_l));
                        if (ev >= 0.85 && diff >= 0.08) {
                            ++drift_px;
                            mean_ev += ev;
                            max_ev = max(max_ev, ev);
                            dx0 = min(dx0, x);
                            dx1 = max(dx1, x);
                            dy0 = min(dy0, y);
                            dy1 = max(dy1, y);
                        }
                    }
                }

                if (drift_px >= 256 && double(drift_px) / double(comp.pixels) >= 0.12) {
                    Rect trect = {rb.roi.x + dx0, rb.roi.y + dy0, dx1 - dx0 + 1, dy1 - dy0 + 1};
                    Finding f;
                    f.check = DiagnosticCheck::light;
                    f.code = "interior_illumination_drift";
                    f.severity = max_ev >= 1.3 ? Severity::high : Severity::warn;
                    f.target_rect = trect;
                    f.inspect = make_inspect(trect, ctx.base.w, ctx.base.h);
                    f.evidence.metric = "low_freq_ev_drift";
                    f.evidence.measured = round((mean_ev / double(drift_px)) * 1000.0) / 1000.0;
                    f.evidence.reference = 0.0;
                    f.evidence.unit = "ev";
                    f.evidence.effective_samples = drift_px;
                    f.evidence.reliability =
                        drift_px >= 1024 ? Reliability::high : Reliability::medium;
                    f.limitations = {"single_image_albedo_lighting_ambiguity"};
                    f.hints = {"compare_interior_exposure_with_surrounding_light_field"};
                    f.sort_score = 0.9 + (mean_ev / double(drift_px));
                    findings.push_back(std::move(f));
                }
            }
        }
    }

    summary.effective_samples = total_effective;
    if (total_effective == 0) {
        summary.status = CheckStatus::insufficient_evidence;
        summary.reason = "saturated_or_sparse_reference";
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
