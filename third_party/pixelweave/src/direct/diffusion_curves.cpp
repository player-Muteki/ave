#include "diffusion_curves.hpp"
#include "repair/poisson_amg.hpp"
#include <algorithm>
#include <array>
#include <cmath>
#include <queue>
#include <stdexcept>
#include <string>

namespace pw::direct {
namespace {

using namespace std;
using studio::Pixel;
using studio::Sample;

inline float srgb_to_linear_f(double v) {
    v = clamp(v, 0.0, 1.0);
    return float(v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4));
}

inline uint16_t byte_sample(uint16_t v) {
    return uint16_t(((unsigned(v) + 128u) / 257u) * 257u);
}

inline Sample quantize_for_raster(Pixel p, const studio::Raster &ref, uint16_t orig_alpha,
                                  bool lock_alpha) {
    Sample s = studio::encode(p, ref.linear);
    if (ref.depth == 8) {
        for (int c = 0; c < 4; ++c)
            s[c] = byte_sample(s[c]);
    }
    if (lock_alpha)
        s[3] = orig_alpha;
    return s;
}

array<float, 3> parse_rgb_linear(const studio::J &arr) {
    if (!arr.is_array() || arr.size() != 3)
        throw invalid_argument("diffusion_curves color must be [r,g,b]");
    array<float, 3> out{};
    for (size_t i = 0; i < 3; ++i) {
        if (!arr.at(i).is_number() || !isfinite(arr.at(i).get<double>()))
            throw invalid_argument("diffusion_curves color entries must be finite numbers");
        out[i] = srgb_to_linear_f(clamp(arr.at(i).get<double>(), 0.0, 255.0) / 255.0);
    }
    return out;
}

void validate_point2(const studio::J &pt, const char *ctx) {
    if (!pt.is_array() || pt.size() != 2 || !pt.at(0).is_number() || !pt.at(1).is_number() ||
        !isfinite(pt.at(0).get<double>()) || !isfinite(pt.at(1).get<double>()))
        throw invalid_argument(string(ctx) + " must be [x, y] finite numbers");
}

} // namespace

void validate_diffusion_curves_guide(const studio::J &g) {
    if (!g.is_object())
        throw invalid_argument("diffusion_curves guide must be an object");
    for (auto it = g.begin(); it != g.end(); ++it) {
        const string &k = it.key();
        if (k != "curves" && k != "iterations" && k != "blurSigma" &&
            k != "opacity" && k != "lockAlpha" && k != "boundaryMode")
            throw invalid_argument("unknown field in diffusion_curves guide: " + k);
    }
    if (!g.contains("curves") || !g.at("curves").is_array() || g.at("curves").empty() ||
        g.at("curves").size() > 256)
        throw invalid_argument("diffusion_curves requires 1..256 curves");
    if (g.contains("iterations") && !g.at("iterations").is_number_integer())
        throw invalid_argument("diffusion_curves iterations must be an integer");
    if (g.contains("blurSigma") &&
        (!g.at("blurSigma").is_number() || !isfinite(g.at("blurSigma").get<double>())))
        throw invalid_argument("diffusion_curves blurSigma must be a finite number");
    if (g.contains("opacity") &&
        (!g.at("opacity").is_number() || !isfinite(g.at("opacity").get<double>())))
        throw invalid_argument("diffusion_curves opacity must be a finite number");
    if (g.contains("lockAlpha") && !g.at("lockAlpha").is_boolean())
        throw invalid_argument("diffusion_curves lockAlpha must be a boolean");
    if (g.contains("boundaryMode")) {
        if (!g.at("boundaryMode").is_string())
            throw invalid_argument("diffusion_curves boundaryMode must be a string");
        const auto &bm = g.at("boundaryMode").get_ref<const string &>();
        if (bm != "canvas" && bm != "curves")
            throw invalid_argument("diffusion_curves boundaryMode must be canvas or curves");
    }
    for (const auto &c : g.at("curves")) {
        if (!c.is_object() || !c.contains("points") || !c.at("points").is_array() ||
            c.at("points").size() < 2)
            throw invalid_argument("each diffusion curve requires points[] with >= 2 points");
        for (const auto &pt : c.at("points"))
            validate_point2(pt, "diffusion_curves curve point");
        if (!c.contains("color") && (!c.contains("leftColor") || !c.contains("rightColor")))
            throw invalid_argument("each diffusion curve requires color or leftColor+rightColor");
        if (c.contains("color"))
            (void)parse_rgb_linear(c.at("color"));
        if (c.contains("leftColor"))
            (void)parse_rgb_linear(c.at("leftColor"));
        if (c.contains("rightColor"))
            (void)parse_rgb_linear(c.at("rightColor"));
    }
}

size_t apply_diffusion_curves(studio::Raster &target, const studio::Rect &bounds,
                              const vector<uint8_t> &write_mask, const studio::J &g,
                              bool lock_alpha) {
    validate_diffusion_curves_guide(g);
    const int x0 = clamp(bounds.x, 0, target.w);
    const int y0 = clamp(bounds.y, 0, target.h);
    const int x1 = clamp(bounds.x + bounds.w, x0, target.w);
    const int y1 = clamp(bounds.y + bounds.h, y0, target.h);
    const int rw = x1 - x0, rh = y1 - y0;
    if (rw <= 0 || rh <= 0)
        return 0;

    const size_t n = size_t(rw) * size_t(rh);
    const bool keep_border = g.value("boundaryMode", string("canvas")) == "canvas";
    const float opacity = float(clamp(g.value("opacity", 1.0), 0.0, 1.0));
    const int max_vcycles = clamp(g.value("iterations", 32), 8, 64);

    // 0 = free unknown inside write_mask, 1 = fixed Dirichlet constraint
    vector<uint8_t> fixed(n, 0);
    vector<uint8_t> active(n, 0);
    vector<array<float, 3>> val(n, {0.0f, 0.0f, 0.0f});

    for (int ly = 0; ly < rh; ++ly) {
        const int gy = y0 + ly;
        for (int lx = 0; lx < rw; ++lx) {
            const int gx = x0 + lx;
            const size_t li = size_t(ly) * size_t(rw) + size_t(lx);
            const size_t gi = size_t(gy) * size_t(target.w) + size_t(gx);
            const Pixel p = target.pixel(gx, gy);
            if (p.a > 1e-6f)
                val[li] = {studio::unit(p.r / p.a), studio::unit(p.g / p.a),
                           studio::unit(p.b / p.a)};
            if (write_mask[gi]) {
                active[li] = 1;
            } else if (keep_border) {
                fixed[li] = 1;
            }
        }
    }

    // Rasterize curve constraints in linear light (leftColor on +normal side, rightColor on -normal side)
    for (const auto &c : g.at("curves")) {
        array<float, 3> lc, rc;
        if (c.contains("color")) {
            lc = rc = parse_rgb_linear(c.at("color"));
        } else {
            lc = parse_rgb_linear(c.at("leftColor"));
            rc = parse_rgb_linear(c.at("rightColor"));
        }
        const auto &pts = c.at("points");
        for (size_t i = 0; i + 1 < pts.size(); ++i) {
            double ax = pts.at(i).at(0).get<double>(), ay = pts.at(i).at(1).get<double>();
            double bx = pts.at(i + 1).at(0).get<double>(), by = pts.at(i + 1).at(1).get<double>();
            double dx = bx - ax, dy = by - ay;
            double len = hypot(dx, dy);
            int steps = max(1, int(ceil(len * 2.0)));
            double nx = (len > 1e-6) ? (-dy / len) : 0.0;
            double ny = (len > 1e-6) ? (dx / len) : 1.0;
            for (int s = 0; s <= steps; ++s) {
                double t = double(s) / double(steps);
                double px = ax + dx * t, py = ay + dy * t;
                auto stamp = [&](double sx, double sy, const array<float, 3> &col) {
                    int lx = int(floor(sx)) - x0, ly = int(floor(sy)) - y0;
                    if (lx < 0 || ly < 0 || lx >= rw || ly >= rh)
                        return;
                    size_t li = size_t(ly) * size_t(rw) + size_t(lx);
                    if (!active[li])
                        return;
                    val[li] = col;
                    fixed[li] = 1;
                };
                if (lc == rc) {
                    stamp(px, py, lc);
                } else {
                    stamp(px + nx * 0.75, py + ny * 0.75, lc);
                    stamp(px - nx * 0.75, py - ny * 0.75, rc);
                }
            }
        }
    }

    // Mark unknowns reachable from at least one Dirichlet constraint so connected domains solve
    // pure harmonic Laplace (lambda = 0), while isolated unconstrained islands get lambda = 1e-4.
    vector<uint8_t> has_bc(n, 0);
    {
        queue<int> q;
        for (size_t li = 0; li < n; ++li) {
            if (fixed[li]) {
                has_bc[li] = 1;
                q.push(int(li));
            }
        }
        while (!q.empty()) {
            int cur = q.front();
            q.pop();
            int lx = cur % rw, ly = cur / rw;
            auto push_nb = [&](int nx, int ny) {
                if (nx < 0 || ny < 0 || nx >= rw || ny >= rh)
                    return;
                size_t ni = size_t(ny) * size_t(rw) + size_t(nx);
                if (!has_bc[ni] && active[ni]) {
                    has_bc[ni] = 1;
                    q.push(int(ni));
                }
            };
            push_nb(lx - 1, ly);
            push_nb(lx + 1, ly);
            push_nb(lx, ly - 1);
            push_nb(lx, ly + 1);
        }
    }

    // Assemble linear-light Laplace system and solve with shared multi-level PoissonAMG.
    vector<int> unk_id(n, -1);
    vector<size_t> id_to_li;
    id_to_li.reserve(n);
    for (size_t li = 0; li < n; ++li) {
        if (active[li] && !fixed[li]) {
            unk_id[li] = int(id_to_li.size());
            id_to_li.push_back(li);
        }
    }

    if (!id_to_li.empty()) {
        constexpr float kIsoLambda = 1e-4f;
        repair::PoissonAMG amg(id_to_li.size());
        for (size_t k = 0; k < id_to_li.size(); ++k) {
            const size_t li = id_to_li[k];
            const int lx = int(li % size_t(rw));
            const int ly = int(li / size_t(rw));
            auto &row = amg.row(k);
            row.x = lx;
            row.y = ly;
            row.material = 0;
            const float reg = has_bc[li] ? 0.0f : kIsoLambda;
            row.diagonal = reg;
            Pixel rhs{val[li][0] * reg, val[li][1] * reg, val[li][2] * reg, 0.0f};
            amg.solution(k) = {val[li][0], val[li][1], val[li][2], 0.0f};

            auto add_nb = [&](int nx, int ny) {
                if (nx < 0 || ny < 0 || nx >= rw || ny >= rh)
                    return;
                const size_t ni = size_t(ny) * size_t(rw) + size_t(nx);
                if (fixed[ni]) {
                    row.diagonal += 1.0f;
                    rhs.r += val[ni][0];
                    rhs.g += val[ni][1];
                    rhs.b += val[ni][2];
                } else if (unk_id[ni] >= 0) {
                    row.diagonal += 1.0f;
                    row.add(unk_id[ni], 1);
                }
            };
            add_nb(lx - 1, ly);
            add_nb(lx + 1, ly);
            add_nb(lx, ly - 1);
            add_nb(lx, ly + 1);
            if (row.diagonal <= 0.0f) {
                row.diagonal = 1.0f;
                rhs = {val[li][0], val[li][1], val[li][2], 0.0f};
            }
            amg.rhs(k) = rhs;
        }
        amg.build(7);
        auto res = amg.solve(1e-5f, max_vcycles);
        for (size_t k = 0; k < id_to_li.size(); ++k) {
            const size_t li = id_to_li[k];
            val[li] = {studio::unit(res.u[k].r), studio::unit(res.u[k].g),
                       studio::unit(res.u[k].b)};
        }
    }

    // Optional separable Gaussian blur post-filter in linear light inside active pixels
    const double sigma = clamp(g.value("blurSigma", 0.0), 0.0, 12.0);
    if (sigma >= 0.35) {
        int rad = clamp(int(ceil(sigma * 2.5)), 1, 24);
        vector<float> kern(size_t(2 * rad + 1));
        float ksum = 0.0f;
        for (int k = -rad; k <= rad; ++k) {
            kern[size_t(k + rad)] = float(exp(-0.5 * (k * k) / (sigma * sigma)));
            ksum += kern[size_t(k + rad)];
        }
        for (float &v : kern)
            v /= ksum;
        vector<array<float, 3>> tmp = val;
        for (int ly = 0; ly < rh; ++ly) {
            for (int lx = 0; lx < rw; ++lx) {
                size_t li = size_t(ly) * size_t(rw) + size_t(lx);
                if (!active[li])
                    continue;
                array<float, 3> acc{0, 0, 0};
                float ws = 0.0f;
                for (int k = -rad; k <= rad; ++k) {
                    int nx = clamp(lx + k, 0, rw - 1);
                    float w = kern[size_t(k + rad)];
                    for (int ch = 0; ch < 3; ++ch)
                        acc[ch] += val[size_t(ly) * size_t(rw) + size_t(nx)][ch] * w;
                    ws += w;
                }
                for (int ch = 0; ch < 3; ++ch)
                    tmp[li][ch] = acc[ch] / ws;
            }
        }
        for (int ly = 0; ly < rh; ++ly) {
            for (int lx = 0; lx < rw; ++lx) {
                size_t li = size_t(ly) * size_t(rw) + size_t(lx);
                if (!active[li])
                    continue;
                array<float, 3> acc{0, 0, 0};
                float ws = 0.0f;
                for (int k = -rad; k <= rad; ++k) {
                    int ny = clamp(ly + k, 0, rh - 1);
                    float w = kern[size_t(k + rad)];
                    for (int ch = 0; ch < 3; ++ch)
                        acc[ch] += tmp[size_t(ny) * size_t(rw) + size_t(lx)][ch] * w;
                    ws += w;
                }
                for (int ch = 0; ch < 3; ++ch)
                    val[li][ch] = acc[ch] / ws;
            }
        }
    }

    size_t changed = 0;
    for (int ly = 0; ly < rh; ++ly) {
        const int gy = y0 + ly;
        for (int lx = 0; lx < rw; ++lx) {
            const int gx = x0 + lx;
            const size_t li = size_t(ly) * size_t(rw) + size_t(lx);
            if (!active[li])
                continue;
            const size_t gi = size_t(gy) * size_t(target.w) + size_t(gx);
            auto &dst = target.data[gi];
            const auto prev = dst;
            const Pixel dst_p = target.pixel(gx, gy);
            Pixel out_p{};
            if (lock_alpha) {
                const float a = dst_p.a;
                if (a > 1e-6f) {
                    const float r = (dst_p.r / a) * (1.0f - opacity) + val[li][0] * opacity;
                    const float gr = (dst_p.g / a) * (1.0f - opacity) + val[li][1] * opacity;
                    const float b = (dst_p.b / a) * (1.0f - opacity) + val[li][2] * opacity;
                    out_p = {r * a, gr * a, b * a, a};
                }
            } else {
                const float out_a = opacity + dst_p.a * (1.0f - opacity);
                out_p = {val[li][0] * opacity + dst_p.r * (1.0f - opacity),
                         val[li][1] * opacity + dst_p.g * (1.0f - opacity),
                         val[li][2] * opacity + dst_p.b * (1.0f - opacity), out_a};
            }
            dst = quantize_for_raster(out_p, target, prev[3], lock_alpha);
            if (dst != prev)
                changed++;
        }
    }
    return changed;
}

} // namespace pw::direct
