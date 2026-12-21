#include "diagnostics.hpp"
#include "parallel.hpp"
#include <algorithm>
#include <cmath>
#include <deque>
#include <limits>
#include <tuple>

namespace pw::studio {
using namespace std;

const char *label(DiagnosticIntent v) {
    switch (v) {
    case DiagnosticIntent::repair:
        return "repair";
    case DiagnosticIntent::composite:
        return "composite";
    case DiagnosticIntent::grade:
        return "grade";
    case DiagnosticIntent::replace:
        return "replace";
    case DiagnosticIntent::unspecified:
        return "unspecified";
    }
    return "unspecified";
}

const char *label(DiagnosticCheck v) {
    switch (v) {
    case DiagnosticCheck::copy:
        return "copy";
    case DiagnosticCheck::structure:
        return "structure";
    case DiagnosticCheck::light:
        return "light";
    case DiagnosticCheck::detail:
        return "detail";
    }
    return "copy";
}

const char *label(CheckStatus v) {
    switch (v) {
    case CheckStatus::clean:
        return "clean";
    case CheckStatus::flagged:
        return "flagged";
    case CheckStatus::insufficient_evidence:
        return "insufficient_evidence";
    case CheckStatus::not_applicable:
        return "not_applicable";
    case CheckStatus::budget_exceeded:
        return "budget_exceeded";
    }
    return "clean";
}

const char *label(Severity v) {
    switch (v) {
    case Severity::info:
        return "info";
    case Severity::warn:
        return "warn";
    case Severity::high:
        return "high";
    }
    return "warn";
}

const char *label(Reliability v) {
    switch (v) {
    case Reliability::low:
        return "low";
    case Reliability::medium:
        return "medium";
    case Reliability::high:
        return "high";
    }
    return "medium";
}

namespace diag_detail {
namespace {
double ms_since(Clock::time_point t) {
    return chrono::duration<double, milli>(Clock::now() - t).count();
}

bool excluded_sample(Sample s) { return s[3] > 0 && (s[0] > 0 || s[1] > 0 || s[2] > 0); }

int severity_rank(Severity s) {
    switch (s) {
    case Severity::high:
        return 3;
    case Severity::warn:
        return 2;
    case Severity::info:
        return 1;
    }
    return 0;
}
} // namespace

Rect expand_rect(Rect r, int pad, int w, int h) {
    int x0 = max(0, r.x - pad);
    int y0 = max(0, r.y - pad);
    int x1 = min(w, r.x + r.w + pad);
    int y1 = min(h, r.y + r.h + pad);
    return {x0, y0, max(1, x1 - x0), max(1, y1 - y0)};
}

InspectHint make_inspect(Rect target, int w, int h) {
    int pad = max(32, int(lround(0.25 * max(target.w, target.h))));
    Rect crop = expand_rect(target, pad, w, h);
    int long_side = max(crop.w, crop.h);
    int zoom = clamp(int(floor(768.0 / max(1, long_side))), 1, 8);
    int grid = long_side <= 128 ? 16 : (long_side <= 512 ? 32 : 64);
    return {crop, zoom, grid};
}

RoiBands build_roi_bands(const Context &ctx, const Component &comp, int margin) {
    RoiBands rb;
    rb.roi = expand_rect(comp.bbox, margin, ctx.base.w, ctx.base.h);
    rb.rw = rb.roi.w;
    rb.rh = rb.roi.h;
    const size_t n = size_t(rb.rw) * size_t(rb.rh);
    rb.in_comp.assign(n, 0);
    rb.dist_in.assign(n, 0);
    rb.dist_out.assign(n, 0);
    rb.y_base.assign(n, 0.f);
    rb.y_cand.assign(n, 0.f);
    rb.opaque.assign(n, 0);

    const int ox = rb.roi.x;
    const int oy = rb.roi.y;
    const int w = ctx.base.w;
    for (int y = 0; y < rb.rh; ++y) {
        int gy = oy + y;
        for (int x = 0; x < rb.rw; ++x) {
            int gx = ox + x;
            size_t li = size_t(y) * rb.rw + x;
            rb.in_comp[li] = (ctx.comp_at(gx, gy) == comp.id) ? 1 : 0;
            Pixel pb = ctx.base.pixel(gx, gy);
            Pixel pc = ctx.cand.pixel(gx, gy);
            rb.y_base[li] = luminance(pb);
            rb.y_cand[li] = luminance(pc);
            rb.opaque[li] =
                (ctx.base.at(gx, gy)[3] == 65535 && ctx.cand.at(gx, gy)[3] == 65535) ? 1 : 0;
        }
    }

    // Bounded 4-connected BFS for dist_in (up to 40 px inside component) and dist_out (up to 40 px
    // outside component, avoiding pixels belonging to any changed component).
    constexpr uint8_t kMaxDist = 40;
    deque<pair<int, int>> q_in, q_out;
    for (int y = 0; y < rb.rh; ++y) {
        for (int x = 0; x < rb.rw; ++x) {
            size_t li = size_t(y) * rb.rw + x;
            if (rb.in_comp[li]) {
                bool edge = (x == 0 || y == 0 || x + 1 == rb.rw || y + 1 == rb.rh);
                if (!edge) {
                    edge = !rb.in_comp[li - 1] || !rb.in_comp[li + 1] || !rb.in_comp[li - rb.rw] ||
                           !rb.in_comp[li + rb.rw];
                }
                if (edge) {
                    rb.dist_in[li] = 1;
                    q_in.emplace_back(x, y);
                }
            } else {
                size_t gi = size_t(oy + y) * w + size_t(ox + x);
                if (ctx.is_vis(gi))
                    continue;
                bool adj = (x > 0 && rb.in_comp[li - 1]) || (x + 1 < rb.rw && rb.in_comp[li + 1]) ||
                           (y > 0 && rb.in_comp[li - rb.rw]) ||
                           (y + 1 < rb.rh && rb.in_comp[li + rb.rw]);
                if (adj) {
                    rb.dist_out[li] = 1;
                    q_out.emplace_back(x, y);
                }
            }
        }
    }

    constexpr int kDx[4] = {-1, 1, 0, 0};
    constexpr int kDy[4] = {0, 0, -1, 1};
    while (!q_in.empty()) {
        auto [x, y] = q_in.front();
        q_in.pop_front();
        uint8_t d = rb.dist_in[size_t(y) * rb.rw + x];
        if (d >= kMaxDist)
            continue;
        for (int k = 0; k < 4; ++k) {
            int nx = x + kDx[k], ny = y + kDy[k];
            if (nx < 0 || ny < 0 || nx >= rb.rw || ny >= rb.rh)
                continue;
            size_t nli = size_t(ny) * rb.rw + nx;
            if (rb.in_comp[nli] && rb.dist_in[nli] == 0) {
                rb.dist_in[nli] = uint8_t(d + 1);
                q_in.emplace_back(nx, ny);
            }
        }
    }

    while (!q_out.empty()) {
        auto [x, y] = q_out.front();
        q_out.pop_front();
        uint8_t d = rb.dist_out[size_t(y) * rb.rw + x];
        if (d >= kMaxDist)
            continue;
        for (int k = 0; k < 4; ++k) {
            int nx = x + kDx[k], ny = y + kDy[k];
            if (nx < 0 || ny < 0 || nx >= rb.rw || ny >= rb.rh)
                continue;
            size_t nli = size_t(ny) * rb.rw + nx;
            size_t ngi = size_t(oy + ny) * w + size_t(ox + nx);
            if (!rb.in_comp[nli] && !ctx.is_vis(ngi) && rb.dist_out[nli] == 0) {
                rb.dist_out[nli] = uint8_t(d + 1);
                q_out.emplace_back(nx, ny);
            }
        }
    }
    return rb;
}

} // namespace diag_detail

DiagnosticResult diagnose(const Raster &base, const Raster &cand, const Gate &gate,
                          const DiagnosticConfig &cfg, const Staging &out, const string &stem) {
    using namespace diag_detail;
    auto t0 = Clock::now();
    auto deadline = t0 + chrono::milliseconds(cfg.budget_ms);

    const int w = base.w;
    const int h = base.h;
    const size_t total = size_t(w) * size_t(h);

    Context ctx{base, cand, gate, cfg, vector<uint8_t>(total, 0), {}, {}, {}, {}, t0, deadline};

    // Row-parallel dual-set footprint scan using a single 1 B/px bitflag buffer.
    struct RowStats {
        uint64_t exact = 0;
        uint64_t vis = 0;
        uint64_t vis_interior = 0;
        int min_x = numeric_limits<int>::max();
        int max_x = -1;
    };
    vector<RowStats> rows(static_cast<size_t>(h));
    parallel_for(h, cfg.jobs, [&](int y) {
        RowStats rs;
        const bool has_excl = bool(cfg.exclude);
        for (int x = 0; x < w; ++x) {
            size_t i = size_t(y) * w + x;
            uint8_t f = 0;
            bool excl = has_excl && excluded_sample(cfg.exclude->at(x, y));
            if (excl)
                f |= kFlagExcl;
            auto a = base.at(x, y);
            auto b = cand.at(x, y);
            if (a != b) {
                f |= kFlagExact;
                ++rs.exact;
                if (!excl) {
                    int max_code = 0;
                    for (int k = 0; k < 4; ++k)
                        max_code = max(max_code, abs(int(a[k]) - int(b[k])));
                    bool is_vis = max_code >= 514;
                    if (!is_vis) {
                        float dy = abs(luminance(base.pixel(x, y)) - luminance(cand.pixel(x, y)));
                        is_vis = dy >= 0.004f;
                    }
                    if (is_vis) {
                        f |= kFlagVis;
                        ++rs.vis;
                        rs.min_x = min(rs.min_x, x);
                        rs.max_x = max(rs.max_x, x);
                        bool touches_gate_out = false;
                        if (x > 0 && !gate.allows(x - 1, y))
                            touches_gate_out = true;
                        else if (x + 1 < w && !gate.allows(x + 1, y))
                            touches_gate_out = true;
                        else if (y > 0 && !gate.allows(x, y - 1))
                            touches_gate_out = true;
                        else if (y + 1 < h && !gate.allows(x, y + 1))
                            touches_gate_out = true;
                        if (!touches_gate_out)
                            ++rs.vis_interior;
                    }
                }
            }
            ctx.flags[i] = f;
        }
        rows[size_t(y)] = rs;
    });

    int gx0 = w, gy0 = h, gx1 = -1, gy1 = -1;
    uint64_t vis_interior = 0;
    for (int y = 0; y < h; ++y) {
        const auto &rs = rows[size_t(y)];
        ctx.footprint.exact_changed += rs.exact;
        ctx.footprint.visible_changed += rs.vis;
        vis_interior += rs.vis_interior;
        if (rs.vis > 0) {
            gx0 = min(gx0, rs.min_x);
            gx1 = max(gx1, rs.max_x);
            gy0 = min(gy0, y);
            gy1 = max(gy1, y);
        }
    }
    if (ctx.footprint.visible_changed > 0) {
        ctx.footprint.bbox = {gx0, gy0, gx1 - gx0 + 1, gy1 - gy0 + 1};
        ctx.footprint.interior_ratio = double(vis_interior) / double(ctx.footprint.visible_changed);
    } else {
        ctx.footprint.bbox = {0, 0, 0, 0};
        ctx.footprint.interior_ratio = 1.0;
    }

    // Deterministic 2D 8-connected components scoped strictly to the footprint bbox.
    // Close 1-px internal pinholes / zero-crossing lines so solid patches over striped
    // textures do not fracture into thin slivers, while keeping exact/vis counts exact.
    if (ctx.footprint.visible_changed > 0) {
        ctx.comp_box = ctx.footprint.bbox;
        const int bx = ctx.comp_box.x, by = ctx.comp_box.y;
        const int bw = ctx.comp_box.w, bh = ctx.comp_box.h;

        {
            // Temporary dilation buffer allocated strictly over (bbox + 1 px), released before BFS.
            int dx0 = max(0, gx0 - 1), dy0 = max(0, gy0 - 1);
            int dx1 = min(w - 1, gx1 + 1), dy1 = min(h - 1, gy1 + 1);
            int dw = dx1 - dx0 + 1, dh = dy1 - dy0 + 1;
            vector<uint8_t> dilated(size_t(dw) * size_t(dh), 0);
            for (int y = dy0; y <= dy1; ++y) {
                for (int x = dx0; x <= dx1; ++x) {
                    bool any = false;
                    for (int dy = -1; dy <= 1 && !any; ++dy) {
                        int ny = y + dy;
                        if (ny < gy0 || ny > gy1)
                            continue;
                        for (int dx = -1; dx <= 1; ++dx) {
                            int nx = x + dx;
                            if (nx < gx0 || nx > gx1)
                                continue;
                            if (ctx.is_vis(size_t(ny) * w + nx)) {
                                any = true;
                                break;
                            }
                        }
                    }
                    if (any)
                        dilated[size_t(y - dy0) * size_t(dw) + size_t(x - dx0)] = 1;
                }
            }
            for (int y = gy0; y <= gy1; ++y) {
                for (int x = gx0; x <= gx1; ++x) {
                    size_t i = size_t(y) * w + x;
                    if (ctx.is_vis(i)) {
                        ctx.flags[i] |= kFlagClosed;
                        continue;
                    }
                    if (ctx.is_excl(i))
                        continue;
                    bool all_d = true;
                    for (int dy = -1; dy <= 1 && all_d; ++dy) {
                        int ny = y + dy;
                        if (ny < dy0 || ny > dy1) {
                            all_d = false;
                            break;
                        }
                        for (int dx = -1; dx <= 1; ++dx) {
                            int nx = x + dx;
                            if (nx < dx0 || nx > dx1 ||
                                !dilated[size_t(ny - dy0) * size_t(dw) + size_t(nx - dx0)]) {
                                all_d = false;
                                break;
                            }
                        }
                    }
                    if (all_d)
                        ctx.flags[i] |= kFlagClosed;
                }
            }
        }

        // BFS uses kFlagVisited directly inside ctx.flags (0 extra full-frame arrays).
        vector<pair<int, int>> stack;
        vector<Component> raw_comps;
        vector<vector<int>> raw_pixels;
        for (int y = gy0; y <= gy1; ++y) {
            for (int x = gx0; x <= gx1; ++x) {
                size_t start_i = size_t(y) * w + x;
                if (!(ctx.flags[start_i] & kFlagClosed) || (ctx.flags[start_i] & kFlagVisited))
                    continue;
                ctx.flags[start_i] |= kFlagVisited;
                stack.clear();
                stack.emplace_back(x, y);
                int cminx = x, cmaxx = x, cminy = y, cmaxy = y;
                vector<int> pts;
                while (!stack.empty()) {
                    auto [cx, cy] = stack.back();
                    stack.pop_back();
                    int local_i = (cy - by) * bw + (cx - bx);
                    pts.push_back(local_i);
                    cminx = min(cminx, cx);
                    cmaxx = max(cmaxx, cx);
                    cminy = min(cminy, cy);
                    cmaxy = max(cmaxy, cy);
                    for (int dy = -1; dy <= 1; ++dy) {
                        int ny = cy + dy;
                        if (ny < gy0 || ny > gy1)
                            continue;
                        for (int dx = -1; dx <= 1; ++dx) {
                            if (dx == 0 && dy == 0)
                                continue;
                            int nx = cx + dx;
                            if (nx < gx0 || nx > gx1)
                                continue;
                            size_t ni = size_t(ny) * w + nx;
                            if ((ctx.flags[ni] & kFlagClosed) && !(ctx.flags[ni] & kFlagVisited)) {
                                ctx.flags[ni] |= kFlagVisited;
                                stack.emplace_back(nx, ny);
                            }
                        }
                    }
                }
                Component comp;
                comp.id = int(raw_comps.size());
                comp.pixels = uint64_t(pts.size());
                comp.bbox = {cminx, cminy, cmaxx - cminx + 1, cmaxy - cminy + 1};
                raw_comps.push_back(comp);
                raw_pixels.push_back(std::move(pts));
            }
        }

        // Keep major components (>= 16 px); if all are tiny specks, keep all so components > 0.
        bool any_major = any_of(raw_comps.begin(), raw_comps.end(),
                                [](const Component &c) { return c.pixels >= 16; });
        vector<pair<Component, size_t>> kept;
        for (size_t idx = 0; idx < raw_comps.size(); ++idx) {
            if (!any_major || raw_comps[idx].pixels >= 16)
                kept.emplace_back(raw_comps[idx], idx);
        }
        sort(kept.begin(), kept.end(), [](const auto &a, const auto &b) {
            const auto &ca = a.first;
            const auto &cb = b.first;
            return make_tuple(ca.bbox.y, ca.bbox.x, cb.pixels) <
                   make_tuple(cb.bbox.y, cb.bbox.x, ca.pixels);
        });
        constexpr size_t kMaxComponents = 32000;
        if (kept.size() > kMaxComponents)
            kept.resize(kMaxComponents);

        ctx.comp_id.assign(size_t(bw) * size_t(bh), -1);
        ctx.components.reserve(kept.size());
        for (size_t k = 0; k < kept.size(); ++k) {
            Component c = kept[k].first;
            c.id = int(k);
            ctx.components.push_back(c);
            for (int li : raw_pixels[kept[k].second])
                ctx.comp_id[size_t(li)] = int16_t(c.id);
        }
        ctx.footprint.components = uint64_t(ctx.components.size());
    }

    DiagnosticResult result;
    result.intent = cfg.intent;
    result.footprint = ctx.footprint;

    bool budget_hit = false;
    vector<Finding> all_findings;

    for (DiagnosticCheck chk : cfg.checks) {
        CheckSummary summary;
        summary.check = chk;
        auto chk_t0 = Clock::now();
        if (budget_hit || ctx.timed_out()) {
            budget_hit = true;
            summary.status = CheckStatus::budget_exceeded;
            summary.reason = "time_budget_hit";
            summary.limitations = {"analysis_stopped_by_budget_ms"};
            summary.elapsed_ms = ms_since(chk_t0);
            result.checks.push_back(std::move(summary));
            continue;
        }

        vector<Finding> chk_findings;
        bool chk_budget = false;
        switch (chk) {
        case DiagnosticCheck::copy:
            run_copy_check(ctx, summary, chk_findings, chk_budget);
            break;
        case DiagnosticCheck::structure:
            run_structure_check(ctx, summary, chk_findings, chk_budget);
            break;
        case DiagnosticCheck::light:
            run_light_check(ctx, summary, chk_findings, chk_budget);
            break;
        case DiagnosticCheck::detail:
            run_detail_check(ctx, summary, chk_findings, chk_budget);
            break;
        }
        if (chk_budget) {
            budget_hit = true;
            summary.status = CheckStatus::budget_exceeded;
            summary.reason = "time_budget_hit";
            summary.limitations.push_back("analysis_stopped_by_budget_ms");
            chk_findings.clear();
        }
        summary.elapsed_ms = ms_since(chk_t0);
        result.checks.push_back(std::move(summary));
        for (auto &f : chk_findings)
            all_findings.push_back(std::move(f));
    }

    // Deterministic finding ordering and maxFindings truncation.
    stable_sort(all_findings.begin(), all_findings.end(), [](const Finding &a, const Finding &b) {
        int sa = severity_rank(a.severity), sb = severity_rank(b.severity);
        if (sa != sb)
            return sa > sb;
        if (a.sort_score != b.sort_score)
            return a.sort_score > b.sort_score;
        if (a.check != b.check)
            return int(a.check) < int(b.check);
        return make_tuple(a.target_rect.y, a.target_rect.x, a.target_rect.w, a.target_rect.h,
                          a.code) < make_tuple(b.target_rect.y, b.target_rect.x, b.target_rect.w,
                                               b.target_rect.h, b.code);
    });

    if (int(all_findings.size()) > cfg.max_findings) {
        result.truncated_findings = uint64_t(all_findings.size() - size_t(cfg.max_findings));
        all_findings.resize(size_t(cfg.max_findings));
    }

    array<int, 4> next_id{1, 1, 1, 1};
    for (auto &f : all_findings) {
        int idx = int(f.check);
        f.id = string(label(f.check)) + "-" + to_string(next_id[size_t(idx)]++);
    }
    result.findings = std::move(all_findings);
    result.budget_exceeded = budget_hit;

    bool need_review = result.budget_exceeded || !result.findings.empty();
    for (const auto &c : result.checks) {
        if (c.status == CheckStatus::flagged || c.status == CheckStatus::insufficient_evidence ||
            c.status == CheckStatus::budget_exceeded)
            need_review = true;
    }
    result.review_required = need_review;

    if (cfg.preview_bytes > 0 && !result.findings.empty())
        render_diagnostic_previews(ctx, result, out, stem, result.previews);

    result.elapsed_ms = ms_since(t0);
    return result;
}

} // namespace pw::studio
