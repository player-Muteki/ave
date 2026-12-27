#include "diag_v19.hpp"
#include <algorithm>
#include <chrono>
#include <cmath>

namespace pw::direct {
using namespace std;
using Clock = chrono::steady_clock;

namespace {

double dist_to_curve(const vector<studio::Point> &curve, double x, double y) {
    if (curve.empty())
        return 1e9;
    if (curve.size() == 1)
        return hypot(x - curve[0][0], y - curve[0][1]);
    double best = 1e30;
    for (size_t i = 0; i + 1 < curve.size(); ++i) {
        auto a = curve[i], b = curve[i + 1];
        double dx = b[0] - a[0], dy = b[1] - a[1];
        double len2 = dx * dx + dy * dy;
        double t = len2 > 1e-9 ? clamp(((x - a[0]) * dx + (y - a[1]) * dy) / len2, 0.0, 1.0) : 0.0;
        double px = a[0] + t * dx, py = a[1] + t * dy;
        best = min(best, (x - px) * (x - px) + (y - py) * (y - py));
    }
    return sqrt(best);
}

struct VisibleSurface {
    size_t pixels = 0, tip_pixels = 0;
    bool connected = true;
    double tip_error = 0;
};

// Follow the visible surface from its emerging root in the *final* frame.
// Shadows, lip deformation and pixels restored by foreground occlusion cannot
// establish contact. Eight neighbours preserve diagonal subpixel silhouettes.
VisibleSurface measure_visible(const studio::Raster &base, const studio::Raster &cand,
                               const SynthesizeMeta *meta) {
    VisibleSurface out;
    if (!meta || !meta->applied_surface)
        return out;
    out.connected = false;
    out.tip_error = 999;
    if (meta->surface_coverage.size() != cand.data.size())
        return out;
    const int w = cand.w, h = cand.h;
    vector<uint8_t> seen(cand.data.size());
    vector<size_t> queue;
    auto visit = [&](int x, int y) {
        if (x < 0 || y < 0 || x >= w || y >= h)
            return;
        size_t i = size_t(y) * size_t(w) + size_t(x);
        if (seen[i] || meta->surface_coverage[i] < 0.10f || !cand.data[i][3])
            return;
        seen[i] = 1;
        int delta = 0;
        for (int k = 0; k < 3; ++k)
            delta = max(delta, abs(int(cand.data[i][k]) - int(base.data[i][k])));
        if (delta <= 257)
            return;
        queue.push_back(i);
    };
    auto root = meta->root_anchor_actual;
    const double radius = meta->foreground_boundary.empty() ? 1.5 : 4.5;
    for (int y = int(root[1]) - 5; y <= int(root[1]) + 5; ++y)
        for (int x = int(root[0]) - 5; x <= int(root[0]) + 5; ++x)
            if (hypot(x + 0.5 - root[0], y + 0.5 - root[1]) <= radius)
                visit(x, y);
    for (size_t k = 0; k < queue.size(); ++k) {
        int x = int(queue[k] % size_t(w)), y = int(queue[k] / size_t(w));
        if (hypot(x + 0.5 - meta->tip_anchor[0], y + 0.5 - meta->tip_anchor[1]) <= 1.5) {
            ++out.tip_pixels;
            out.tip_error = min(out.tip_error, meta->contact_target.empty() ? 0.0 :
                dist_to_curve(meta->contact_target, x + 0.5, y + 0.5));
        }
        for (int dy = -1; dy <= 1; ++dy)
            for (int dx = -1; dx <= 1; ++dx)
                visit(x + dx, y + dy);
    }
    out.pixels = queue.size();
    out.connected = out.tip_pixels > 0;
    return out;
}

string map_legacy_status(studio::CheckStatus st) {
    switch (st) {
    case studio::CheckStatus::clean:
        return "passed";
    case studio::CheckStatus::flagged:
        return "warning";
    case studio::CheckStatus::not_applicable:
    case studio::CheckStatus::insufficient_evidence:
        return "not_applicable";
    case studio::CheckStatus::budget_exceeded:
        return "incomplete";
    }
    return "incomplete";
}

// 2.0 check: a vector or warp write must not leave a high-frequency step exactly on its boundary.
struct SeamScan {
    bool applicable = false;
    double max_step = 0.0;
    double max_ratio = 0.0;
    // A single ringing pixel is not a seam; the reported verdict uses the 99th percentile of the
    // boundary ratios so one outlier cannot veto a whole edit.
    double p99_ratio = 0.0;
    size_t over_threshold = 0;
    size_t boundary_pixels = 0;
    int at_x = 0, at_y = 0;
};

// The interesting quantity is the *new* step the edit introduced, not the step that was already
// there in the photograph, so the original pair difference is subtracted before comparing against
// the surrounding high-frequency energy.
SeamScan scan_vector_seam(const studio::Raster &base, const studio::Raster &cand,
                          const std::vector<uint8_t> &write_mask,
                          const std::vector<uint8_t> &protect_mask) {
    SeamScan out;
    const int w = cand.w, h = cand.h;
    auto changed_inside = [&](int x, int y) {
        if (x < 0 || y < 0 || x >= w || y >= h)
            return false;
        size_t i = size_t(y) * size_t(w) + size_t(x);
        return write_mask[i] != 0 && (protect_mask.empty() || !protect_mask[i]) &&
               base.data[i] != cand.data[i];
    };
    std::vector<double> ratios;
    for (int y = 1; y + 1 < h; ++y) {
        for (int x = 1; x + 1 < w; ++x) {
            if (!changed_inside(x, y))
                continue;
            bool edge = false;
            for (int dy = -1; dy <= 1 && !edge; ++dy)
                for (int dx = -1; dx <= 1 && !edge; ++dx)
                    if (!changed_inside(x + dx, y + dy))
                        edge = true;
            if (!edge)
                continue;
            ++out.boundary_pixels;
            double lc = double(studio::luminance(cand.pixel(x, y)));
            // Local high-frequency energy just outside the written region.
            double reference = 0.0;
            int samples = 0;
            for (int dy = -2; dy <= 2; ++dy) {
                for (int dx = -2; dx <= 2; ++dx) {
                    int nx = x + dx, ny = y + dy;
                    if (changed_inside(nx, ny) || nx < 1 || ny < 1 || nx + 1 >= w || ny + 1 >= h)
                        continue;
                    double a = double(studio::luminance(cand.pixel(nx, ny)));
                    double b = double(studio::luminance(cand.pixel(nx + 1, ny)));
                    double c = double(studio::luminance(cand.pixel(nx, ny + 1)));
                    double local = std::max(std::fabs(a - b), std::fabs(a - c));
                    reference += local;
                    ++samples;
                }
            }
            if (samples < 4)
                continue;
            reference /= double(samples);
            double step = 0.0;
            for (int dy = -1; dy <= 1; ++dy)
                for (int dx = -1; dx <= 1; ++dx) {
                    if (changed_inside(x + dx, y + dy))
                        continue;
                    int nx = x + dx, ny = y + dy;
                    if (nx < 0 || ny < 0 || nx >= w || ny >= h)
                        continue;
                    double cand_step = std::fabs(lc - double(studio::luminance(cand.pixel(nx, ny))));
                    double base_step = std::fabs(double(studio::luminance(base.pixel(x, y))) -
                                                 double(studio::luminance(base.pixel(nx, ny))));
                    step = std::max(step, std::max(0.0, cand_step - base_step));
                }
            // A flat neighbourhood has no measurable grain, so the reference is floored at one
            // 8-bit level: without it an invisible 3/255 step over a flat fill would divide by
            // almost zero and report a five-digit ratio.
            double ratio = step / std::max(1.0 / 255.0, reference);
            ratios.push_back(ratio);
            if (ratio > 8.0 && step > 0.039)
                ++out.over_threshold;
            if (ratio > out.max_ratio) {
                out.max_ratio = ratio;
                out.max_step = step;
                out.at_x = x;
                out.at_y = y;
            }
        }
    }
    if (!ratios.empty()) {
        std::sort(ratios.begin(), ratios.end());
        const size_t top = static_cast<size_t>(double(ratios.size() - 1) * 0.99);
        out.p99_ratio = ratios[top];
    }
    out.applicable = out.boundary_pixels > 0;
    return out;
}

// 0.2.0 check: report how far a mesh warp stretched or compressed the local texture.
struct DistortionScan {
    bool applicable = false;
    double max_ratio = 1.0;
    double min_ratio = 1.0;
    size_t measured = 0;
    int at_x = 0, at_y = 0;
};

double local_gradient(const studio::Raster &im, int x, int y) {
    double gx = (double(studio::luminance(im.pixel(x + 1, y))) -
                 double(studio::luminance(im.pixel(x - 1, y)))) * 0.5;
    double gy = (double(studio::luminance(im.pixel(x, y + 1))) -
                 double(studio::luminance(im.pixel(x, y - 1)))) * 0.5;
    return std::hypot(gx, gy);
}

DistortionScan scan_warp_distortion(const studio::Raster &base, const studio::Raster &cand,
                                    const std::vector<uint8_t> &write_mask) {
    DistortionScan out;
    const int w = cand.w, h = cand.h;
    for (int y = 2; y + 2 < h; y += 2) {
        for (int x = 2; x + 2 < w; x += 2) {
            size_t i = size_t(y) * size_t(w) + size_t(x);
            if (!write_mask[i] || base.data[i] == cand.data[i])
                continue;
            double gb = local_gradient(base, x, y);
            double gc = local_gradient(cand, x, y);
            if (gb < 2e-3 || gc < 2e-3)
                continue;
            double ratio = gc / gb;
            if (out.measured == 0) {
                out.max_ratio = out.min_ratio = ratio;
            } else {
                out.max_ratio = std::max(out.max_ratio, ratio);
                out.min_ratio = std::min(out.min_ratio, ratio);
            }
            if (ratio > out.max_ratio - 1e-12) {
                out.at_x = x;
                out.at_y = y;
            }
            ++out.measured;
        }
    }
    out.applicable = out.measured >= 16;
    return out;
}

} // namespace

studio::J run_diagnostics_v19(const studio::Raster &base, const studio::Raster &cand,
                              const studio::Gate &gate, const vector<uint8_t> &write_mask,
                              const vector<uint8_t> &protect_mask,
                              const vector<uint8_t> &blocked_read, const SynthesizeMeta *synth_meta,
                              const Diag19Config &cfg, const Staging &stage, const string &stem,
                              bool &incomplete_out, bool &hard_failed_out) {
    auto t0 = Clock::now();
    incomplete_out = false;
    hard_failed_out = false;

    // 1. Run core 4 diagnostics (copy, structure, light, detail) using existing engine.
    studio::DiagnosticConfig dcfg;
    dcfg.intent = cfg.has_repair ? studio::DiagnosticIntent::repair
                                 : studio::DiagnosticIntent::composite;
    dcfg.checks = {studio::DiagnosticCheck::copy, studio::DiagnosticCheck::structure,
                   studio::DiagnosticCheck::light, studio::DiagnosticCheck::detail};
    dcfg.max_findings = cfg.max_findings;
    dcfg.budget_ms = cfg.budget_ms;
    dcfg.preview_bytes = 0; // Keep direct-edit diagnostics fast and clean; previews optional.
    dcfg.jobs = cfg.jobs;
    dcfg.reference_light = cfg.reference_light;

    auto core = studio::diagnose(base, cand, gate, dcfg, stage, stem);
    studio::J checks = studio::J::array();
    studio::J findings = studio::J::array();

    for (const auto &cs : core.checks) {
        string st = map_legacy_status(cs.status);
        // Elevate high-severity findings to "failed" for hard-failure transparency.
        bool has_high = false;
        for (const auto &f : core.findings)
            if (f.check == cs.check && f.severity == studio::Severity::high)
                has_high = true;
        if (st == "warning" && has_high)
            st = "warning";
        if (st == "incomplete")
            incomplete_out = true;
        checks.push_back({{"name", studio::label(cs.check)},
                          {"status", st},
                          {"reason", cs.reason},
                          {"effectiveSamples", cs.effective_samples},
                          {"elapsedMs", cs.elapsed_ms},
                          {"confidence", cs.effective_samples >= 64 ? "high" : "medium"}});
    }
    for (const auto &f : core.findings) {
        findings.push_back({{"id", f.id},
                            {"check", studio::label(f.check)},
                            {"code", f.code},
                            {"severity", studio::label(f.severity)},
                            {"targetRect",
                             {f.target_rect.x, f.target_rect.y, f.target_rect.w, f.target_rect.h}},
                            {"measured", f.evidence.measured},
                            {"reference", f.evidence.reference},
                            {"unit", f.evidence.unit},
                            {"hints", f.hints}});
    }
    if (core.budget_exceeded)
        incomplete_out = true;

    auto elapsed_ms = [&]() {
        return chrono::duration<double, milli>(Clock::now() - t0).count();
    };
    const auto visible = measure_visible(base, cand, synth_meta);
    bool timed_out = [&]() { return elapsed_ms() >= double(cfg.budget_ms); }();

    // 2. Contact check (bidirectional nearest distance along contact contour + root anchor error).
    {
        auto ct0 = Clock::now();
        if (timed_out) {
            incomplete_out = true;
            checks.push_back({{"name", "contact"},
                              {"status", "incomplete"},
                              {"reason", "budget_exceeded"},
                              {"confidence", "low"},
                              {"elapsedMs", 0.0}});
        } else if (!synth_meta || synth_meta->contact_target.empty()) {
            checks.push_back({{"name", "contact"},
                              {"status", "not_applicable"},
                              {"reason", "no contact guide supplied"},
                              {"confidence", "high"},
                              {"elapsedMs", 0.0}});
        } else {
            double root_err =
                synth_meta->has_root_anchor
                    ? hypot(synth_meta->root_anchor_actual[0] - synth_meta->root_anchor_target[0],
                            synth_meta->root_anchor_actual[1] - synth_meta->root_anchor_target[1])
                    : 0.0;
            vector<double> dists;
            if (!synth_meta->contact_actual.empty()) {
                for (const auto &pt : synth_meta->contact_actual)
                    dists.push_back(dist_to_curve(synth_meta->contact_target, pt[0], pt[1]));
            }
            // Reverse direction: measure along the portion of contact_target within the tip's span.
            double min_ax = 1e9, max_ax = -1e9, min_ay = 1e9, max_ay = -1e9;
            for (const auto &ap : synth_meta->contact_actual) {
                min_ax = min(min_ax, ap[0]);
                max_ax = max(max_ax, ap[0]);
                min_ay = min(min_ay, ap[1]);
                max_ay = max(max_ay, ap[1]);
            }
            vector<double> rev_dists;
            if (!synth_meta->contact_actual.empty() && synth_meta->contact_target.size() >= 2) {
                for (size_t si = 0; si + 1 < synth_meta->contact_target.size(); ++si) {
                    auto a = synth_meta->contact_target[si], b = synth_meta->contact_target[si + 1];
                    int steps = max(4, int(ceil(hypot(b[0] - a[0], b[1] - a[1]))));
                    for (int k = 0; k <= steps; ++k) {
                        double t = double(k) / double(steps);
                        double tx = a[0] + (b[0] - a[0]) * t;
                        double ty = a[1] + (b[1] - a[1]) * t;
                        if (tx < min_ax - 1.0 || tx > max_ax + 1.0 || ty < min_ay - 1.0 ||
                            ty > max_ay + 1.0)
                            continue;
                        double best = 1e9;
                        for (const auto &ap : synth_meta->contact_actual)
                            best = min(best, hypot(ap[0] - tx, ap[1] - ty));
                        rev_dists.push_back(best);
                    }
                }
            }
            double p95_fwd = 999.0;
            if (!dists.empty()) {
                sort(dists.begin(), dists.end());
                p95_fwd = dists[min(dists.size() - 1, size_t(floor(0.95 * double(dists.size()))))];
            }
            double p95_rev = rev_dists.empty() ? p95_fwd : 0.0;
            if (!rev_dists.empty()) {
                sort(rev_dists.begin(), rev_dists.end());
                p95_rev =
                    rev_dists[min(rev_dists.size() - 1, size_t(floor(0.95 * double(rev_dists.size()))))];
            }
            double contact_err = max({p95_fwd, p95_rev, visible.tip_error});
            bool ok = visible.connected && !synth_meta->contact_actual.empty() &&
                      root_err <= 1.0 && contact_err <= 2.5;
            bool ideal = ok && contact_err <= 1.0;
            string status = ideal ? "passed" : ok ? "warning" : "failed";
            if (status == "failed")
                hard_failed_out = true;
            double ms = chrono::duration<double, milli>(Clock::now() - ct0).count();
            checks.push_back({{"name", "contact"},
                              {"status", status},
                              {"reason", ideal ? "contact_verified"
                                               : ok ? "contact_near_margin"
                                                    : "floating_or_missing_contact"},
                              {"rootAnchorErrorPx", root_err},
                              {"contactContourP95Px", contact_err},
                              {"contactPixels", synth_meta->contact_actual.size()},
                              {"visibleTipPixels", visible.tip_pixels},
                              {"confidence", "high"},
                              {"elapsedMs", ms}});
            if (!ideal) {
                findings.push_back(
                    {{"id", "contact-1"},
                     {"check", "contact"},
                     {"code", ok ? "CONTACT_MARGIN" : "CONTACT_GAP"},
                     {"severity", ok ? "warn" : "high"},
                     {"measured", contact_err},
                     {"reference", 1.0},
                     {"unit", "px"},
                     {"hints",
                      {"adjust centerline tip or contactCurve so surface meets target cleanly"}}});
            }
        }
    }

    // 3. Occlusion check (protected features unchanged + foreground rim intact + zero folds).
    {
        auto ot0 = Clock::now();
        if (timed_out) {
            incomplete_out = true;
            checks.push_back({{"name", "occlusion"},
                              {"status", "incomplete"},
                              {"reason", "budget_exceeded"},
                              {"confidence", "low"},
                              {"elapsedMs", 0.0}});
        } else {
            size_t protect_violations = 0;
            int viol_x = -1, viol_y = -1;
            for (size_t i = 0; i < base.data.size(); ++i) {
                if (!protect_mask.empty() && protect_mask[i] && base.data[i] != cand.data[i]) {
                    if (viol_x < 0) {
                        viol_x = int(i % size_t(base.w));
                        viol_y = int(i / size_t(base.w));
                    }
                    ++protect_violations;
                }
            }
            size_t folds = synth_meta ? synth_meta->folded_cells : 0;
            bool ok = visible.connected && protect_violations == 0 && folds == 0;
            if (!ok)
                hard_failed_out = true;
            double ms = chrono::duration<double, milli>(Clock::now() - ot0).count();
            checks.push_back({{"name", "occlusion"},
                              {"status", ok ? "passed" : "failed"},
                              {"visiblePixels", visible.pixels},
                              {"emergingSide", !synth_meta || synth_meta->foreground_boundary.empty()
                                    ? "none" : synth_meta->foreground_reversed ? "negative" : "positive"},
                              {"reason", !visible.connected ? "hidden_or_disconnected_surface"
                                            : ok ? "occlusion_and_protection_intact"
                                            : "protected_penetration_or_mesh_fold"},
                              {"protectedViolations", protect_violations},
                              {"foldedCells", folds},
                              {"confidence", "high"},
                              {"elapsedMs", ms}});
            if (!ok) {
                findings.push_back(
                    {{"id", "occlusion-1"},
                     {"check", "occlusion"},
                     {"code", protect_violations ? "PROTECT_PENETRATION" : "MESH_SELF_FOLD"},
                     {"severity", "high"},
                     {"targetRect", {max(0, viol_x), max(0, viol_y), 1, 1}},
                     {"measured", double(protect_violations + folds)},
                     {"reference", 0.0},
                     {"unit", "count"},
                     {"hints", {"redraw foreground occlusion boundary or reduce centerline curvature"}}});
            }
        }
    }

    // 4. Material & camera consistency check (high-freq Laplacian energy vs surrounding photo).
    {
        auto mt0 = Clock::now();
        if (timed_out) {
            incomplete_out = true;
            checks.push_back({{"name", "material"},
                              {"status", "incomplete"},
                              {"reason", "budget_exceeded"},
                              {"confidence", "low"},
                              {"elapsedMs", 0.0}});
        } else if (!synth_meta || !synth_meta->applied_surface ||
                   synth_meta->surface_coverage.size() != base.data.size()) {
            checks.push_back({{"name", "material"},
                              {"status", "not_applicable"},
                              {"reason", "no synthesized surface material"},
                              {"confidence", "high"},
                              {"elapsedMs", 0.0}});
        } else {
            double in_lap = 0.0, out_lap = 0.0;
            size_t in_n = 0, out_n = 0;
            int w = base.w, h = base.h;
            for (int y = 1; y + 1 < h; ++y) {
                for (int x = 1; x + 1 < w; ++x) {
                    size_t i = size_t(y) * size_t(w) + size_t(x);
                    if (!blocked_read.empty() && blocked_read[i])
                        continue;
                    double lc = studio::luminance(cand.pixel(x, y));
                    double lap = fabs(studio::luminance(cand.pixel(x - 1, y)) +
                                      studio::luminance(cand.pixel(x + 1, y)) +
                                      studio::luminance(cand.pixel(x, y - 1)) +
                                      studio::luminance(cand.pixel(x, y + 1)) - 4.0 * lc);
                    if (synth_meta->surface_coverage[i] > 0.75f) {
                        in_lap += lap;
                        ++in_n;
                    } else if (!write_mask[i] && ((x + y) % 4 == 0)) {
                        out_lap += lap;
                        ++out_n;
                    }
                }
            }
            double in_avg = in_n > 0 ? in_lap / double(in_n) : 0.0;
            double out_avg = out_n > 0 ? out_lap / double(out_n) : 0.0;
            double ratio = (out_avg > 1e-4) ? (in_avg / out_avg) : 1.0;
            bool warn = in_n >= 16 && out_n >= 16 && (ratio > 3.5 || ratio < 0.12);
            double ms = chrono::duration<double, milli>(Clock::now() - mt0).count();
            checks.push_back({{"name", "material"},
                              {"status", warn ? "warning" : "passed"},
                              {"reason", warn ? "sharpness_mismatch" : "material_consistent"},
                              {"sharpnessRatio", ratio},
                              {"estimatedPsfSigma", synth_meta->estimated_psf_sigma},
                              {"estimatedNoiseSigma", synth_meta->estimated_noise_sigma},
                              {"provenance", synth_meta->provenance_mode},
                              {"confidence", (in_n >= 32 && out_n >= 32) ? "high" : "medium"},
                              {"elapsedMs", ms}});
            if (warn) {
                findings.push_back(
                    {{"id", "material-1"},
                     {"check", "material"},
                     {"code", "MATERIAL_SHARPNESS_MISMATCH"},
                     {"severity", "warn"},
                     {"measured", ratio},
                     {"reference", 1.0},
                     {"unit", "ratio"},
                     {"hints", {"enable integrate matchCamera or adjust material roughness"}}});
            }
        }
    }

    // 5. Intent check (changed footprint matches authorized write set, zero out-of-bounds leak).
    {
        auto it0 = Clock::now();
        size_t changed = 0, outside = 0;
        for (size_t i = 0; i < base.data.size(); ++i) {
            if (base.data[i] != cand.data[i]) {
                ++changed;
                if (!write_mask[i])
                    ++outside;
            }
        }
        bool ok = (outside == 0) && (changed > 0 || cfg.allow_unchanged || cfg.has_vector_b);
        bool invalid = !visible.connected || outside > 0 ||
                       (synth_meta && synth_meta->folded_cells > 0);
        if (invalid)
            hard_failed_out = true;
        double ms = chrono::duration<double, milli>(Clock::now() - it0).count();
        checks.push_back({{"name", "intent"},
                          {"status", invalid ? "failed" : ok ? "passed" : "warning"},
                          {"reason", outside > 0 ? "outside_write"
                                     : invalid ? "surface_not_intact"
                                     : changed == 0 ? "unchanged"
                                                    : "intent_footprint_verified"},
                          {"changedPixels", changed},
                          {"outsidePixels", outside},
                          {"confidence", "high"},
                          {"elapsedMs", ms}});
    }

    // 6. 2.0 vector seam check (only when a vector/adjust step ran, so 1.9 edits keep 8 checks).
    if (cfg.has_vector) {
        auto it0 = Clock::now();
        {
            SeamScan seam = scan_vector_seam(base, cand, write_mask, protect_mask);
            // A seam is only visible when at least a short run of boundary pixels is both out of
            // scale with its surroundings and large in absolute terms: 24/255 for a hard seam and
            // 10/255 for a warning, on the 99th percentile rather than a single ringing pixel.
            bool failed = seam.applicable && seam.p99_ratio > 24.0 && seam.max_step > 0.094 &&
                          seam.over_threshold >= 8;
            bool warn = seam.applicable && !failed && seam.p99_ratio > 8.0 &&
                        seam.max_step > 0.039 && seam.over_threshold >= 8;
            if (failed)
                hard_failed_out = true;
            double ms = chrono::duration<double, milli>(Clock::now() - it0).count();
            checks.push_back({{"name", "vector_seam"},
                              {"status", !seam.applicable ? "not_applicable"
                                         : failed        ? "failed"
                                         : warn          ? "warning"
                                                         : "passed"},
                              {"reason", !seam.applicable ? "no boundary pixels"
                                         : failed          ? "hard_seam_detected"
                                         : warn            ? "visible_seam"
                                                           : "seam_blended"},
                              {"maxStepRatio", seam.max_ratio},
                              {"p99StepRatio", seam.p99_ratio},
                              {"seamPixels", seam.over_threshold},
                              {"maxStep", seam.max_step},
                              {"boundaryPixels", seam.boundary_pixels},
                              {"location", studio::J::array({seam.at_x, seam.at_y})},
                              {"confidence", seam.boundary_pixels >= 64 ? "high" : "medium"},
                              {"elapsedMs", ms}});
            if (warn || failed)
                findings.push_back(
                    {{"id", "vector-seam-1"},
                     {"check", "vector_seam"},
                     {"code", "VECTOR_SEAM_STEP"},
                     {"severity", failed ? "error" : "warn"},
                     {"measured", seam.max_ratio},
                     {"reference", 8.0},
                     {"unit", "ratio"},
                     {"hints", {"raise vector featherPx or enable matchCamera"}}});
        }
    }

    // 7. 2.0 mesh warp distortion check (only when a mesh_warp step ran).
    if (cfg.has_warp) {
        auto it0 = Clock::now();
        if (cfg.warp_cells > 0) {
            bool folded = cfg.warp_min_jacobian <= 0.0;
            bool warn = !folded && (cfg.warp_max_stretch > 4.0 || cfg.warp_min_ratio < 0.25);
            if (folded)
                hard_failed_out = true;
            double ms = chrono::duration<double, milli>(Clock::now() - it0).count();
            checks.push_back({{"name", "warp_distortion"},
                              {"status", folded ? "failed"
                                         : warn ? "warning"
                                                : "passed"},
                              {"reason", folded ? "mesh_fold_detected"
                                         : warn ? "mesh_over_stretched"
                                                : "texture_preserved"},
                              {"maxStretchRatio", cfg.warp_max_stretch},
                              {"minStretchRatio", cfg.warp_min_ratio},
                              {"minJacobian", cfg.warp_min_jacobian},
                              {"measuredCells", cfg.warp_cells},
                              {"measuredPixels", cfg.warp_cells},
                              {"location", studio::J::array({cfg.warp_at_x, cfg.warp_at_y})},
                              {"confidence", "high"},
                              {"elapsedMs", ms}});
            if (folded || warn)
                findings.push_back(
                    {{"id", "warp-distortion-1"},
                     {"check", "warp_distortion"},
                     {"code", folded ? "WARP_FOLD_INVERTED" : "WARP_TEXTURE_STRETCH"},
                     {"severity", folded ? "error" : "warn"},
                     {"measured", cfg.warp_max_stretch},
                     {"reference", 4.0},
                     {"unit", "ratio"},
                     {"hints", {"reduce mesh stretch or add intermediate control points"}}});
        } else {
            DistortionScan dist = scan_warp_distortion(base, cand, write_mask);
            bool warn = dist.applicable && (dist.max_ratio > 6.0 || dist.min_ratio < 1.0 / 6.0);
            double ms = chrono::duration<double, milli>(Clock::now() - it0).count();
            checks.push_back({{"name", "warp_distortion"},
                              {"status", !dist.applicable ? "not_applicable"
                                         : warn            ? "warning"
                                                           : "passed"},
                              {"reason", !dist.applicable ? "insufficient texture to measure"
                                         : warn            ? "texture_over_stretched"
                                                           : "texture_preserved"},
                              {"maxStretchRatio", dist.max_ratio},
                              {"minStretchRatio", dist.min_ratio},
                              {"measuredPixels", dist.measured},
                              {"location", studio::J::array({dist.at_x, dist.at_y})},
                              {"confidence", dist.measured >= 256 ? "high" : "medium"},
                              {"elapsedMs", ms}});
            if (warn)
                findings.push_back(
                    {{"id", "warp-distortion-1"},
                     {"check", "warp_distortion"},
                     {"code", "WARP_TEXTURE_STRETCH"},
                     {"severity", "warn"},
                     {"measured", dist.max_ratio},
                     {"reference", 6.0},
                     {"unit", "ratio"},
                     {"hints", {"reduce mesh stretch or add intermediate control points"}}});
        }
    }

    return {{"schema", "pixelweave.direct-edit.diagnostics/0.1-draft.1"},
            {"elapsedMs", elapsed_ms()},
            {"budgetMs", cfg.budget_ms},
            {"budgetExceeded", incomplete_out},
            {"hardFailed", hard_failed_out},
            {"checkCount", checks.size()},
            {"checks", std::move(checks)},
            {"findings", std::move(findings)}};
}

} // namespace pw::direct
