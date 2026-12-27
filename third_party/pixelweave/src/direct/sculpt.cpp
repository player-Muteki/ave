#include "sculpt.hpp"
#include <algorithm>
#include <array>
#include <cmath>
#include <stdexcept>
#include <string>

namespace pw::direct {
namespace {

using namespace std;
using studio::Pixel;
using studio::Sample;

inline double srgb_to_linear_d(double v) {
    v = clamp(v, 0.0, 1.0);
    return v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4);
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

double dist_to_segment(double px, double py, double ax, double ay, double bx, double by) {
    double dx = bx - ax, dy = by - ay;
    double d2 = dx * dx + dy * dy;
    if (d2 <= 1e-12)
        return hypot(px - ax, py - ay);
    double t = clamp(((px - ax) * dx + (py - ay) * dy) / d2, 0.0, 1.0);
    return hypot(px - (ax + t * dx), py - (ay + t * dy));
}

void validate_vec_finite(const studio::J &arr, size_t n, const char *ctx) {
    if (!arr.is_array() || arr.size() != n)
        throw invalid_argument(string(ctx) + " must be an array of length " + to_string(n));
    for (size_t i = 0; i < n; ++i)
        if (!arr.at(i).is_number() || !isfinite(arr.at(i).get<double>()))
            throw invalid_argument(string(ctx) + " entries must be finite numbers");
}

} // namespace

void validate_sculpt_guide(const studio::J &g) {
    if (!g.is_object())
        throw invalid_argument("sculpt guide must be an object");
    for (auto it = g.begin(); it != g.end(); ++it) {
        const string &k = it.key();
        if (k != "shapes" && k != "albedo" && k != "lightDir" && k != "ambient" &&
            k != "wrapSss" && k != "sssColor" && k != "specular" && k != "shininess" &&
            k != "creviceAo" && k != "opacity" && k != "lockAlpha")
            throw invalid_argument("unknown field in sculpt guide: " + k);
    }
    if (!g.contains("shapes") || !g.at("shapes").is_array() || g.at("shapes").empty() ||
        g.at("shapes").size() > 128)
        throw invalid_argument("sculpt guide requires 1..128 shapes");
    for (const auto &sh : g.at("shapes")) {
        if (!sh.is_object() || !sh.contains("points") || !sh.at("points").is_array() ||
            sh.at("points").empty())
            throw invalid_argument("each sculpt shape requires non-empty points[]");
        for (const auto &pt : sh.at("points"))
            validate_vec_finite(pt, 2, "sculpt shape point");
        if (sh.contains("type") && !sh.at("type").is_string())
            throw invalid_argument("sculpt shape type must be a string");
        if (sh.contains("radius") &&
            (!sh.at("radius").is_number() || !isfinite(sh.at("radius").get<double>())))
            throw invalid_argument("sculpt shape radius must be a finite number");
        if (sh.contains("height") &&
            (!sh.at("height").is_number() || !isfinite(sh.at("height").get<double>())))
            throw invalid_argument("sculpt shape height must be a finite number");
    }
    if (g.contains("lightDir"))
        validate_vec_finite(g.at("lightDir"), 3, "sculpt lightDir");
    if (g.contains("albedo"))
        validate_vec_finite(g.at("albedo"), 3, "sculpt albedo");
    if (g.contains("sssColor"))
        validate_vec_finite(g.at("sssColor"), 3, "sculpt sssColor");
    for (auto k : {"ambient", "wrapSss", "specular", "shininess", "creviceAo", "opacity"}) {
        if (g.contains(k) && (!g.at(k).is_number() || !isfinite(g.at(k).get<double>())))
            throw invalid_argument(string("sculpt ") + k + " must be a finite number");
    }
    if (g.contains("lockAlpha") && !g.at("lockAlpha").is_boolean())
        throw invalid_argument("sculpt lockAlpha must be a boolean");
}

size_t apply_sculpt(studio::Raster &target, const studio::Rect &bounds,
                    const vector<uint8_t> &write_mask, const studio::J &g, bool lock_alpha) {
    validate_sculpt_guide(g);
    const int x0 = clamp(bounds.x, 0, target.w);
    const int y0 = clamp(bounds.y, 0, target.h);
    const int x1 = clamp(bounds.x + bounds.w, x0, target.w);
    const int y1 = clamp(bounds.y + bounds.h, y0, target.h);
    const int rw = x1 - x0, rh = y1 - y0;
    if (rw <= 0 || rh <= 0)
        return 0;

    // 1. Evaluate analytic 2.5D heightfield H(x, y)
    vector<float> H(size_t(rw) * size_t(rh), 0.0f);
    for (const auto &sh : g.at("shapes")) {
        const string type = sh.value("type", string("capsule"));
        const double radius = max(1.0, sh.value("radius", 12.0));
        const double height = sh.value("height", 8.0);
        const auto &pts = sh.at("points");
        for (int ly = 0; ly < rh; ++ly) {
            const double py = double(y0 + ly) + 0.5;
            for (int lx = 0; lx < rw; ++lx) {
                const double px = double(x0 + lx) + 0.5;
                double d = 1e9;
                if (pts.size() == 1 || type == "dome") {
                    for (const auto &pt : pts)
                        d = min(d, hypot(px - pt.at(0).get<double>(), py - pt.at(1).get<double>()));
                } else {
                    for (size_t i = 0; i + 1 < pts.size(); ++i) {
                        d = min(d, dist_to_segment(px, py, pts.at(i).at(0).get<double>(),
                                                   pts.at(i).at(1).get<double>(),
                                                   pts.at(i + 1).at(0).get<double>(),
                                                   pts.at(i + 1).at(1).get<double>()));
                    }
                }
                if (d < radius) {
                    double u = d / radius;
                    double h =
                        (type == "ridge") ? (1.0 - u) * (1.0 - u) : sqrt(max(0.0, 1.0 - u * u));
                    H[size_t(ly) * size_t(rw) + size_t(lx)] += float(height * h);
                }
            }
        }
    }

    // 2. Lighting parameters in physical linear light
    double lx_d = -0.5, ly_d = -0.6, lz_d = 0.62;
    if (g.contains("lightDir") && g.at("lightDir").is_array() && g.at("lightDir").size() == 3) {
        lx_d = g.at("lightDir").at(0).get<double>();
        ly_d = g.at("lightDir").at(1).get<double>();
        lz_d = g.at("lightDir").at(2).get<double>();
    }
    double lnorm = max(1e-6, sqrt(lx_d * lx_d + ly_d * ly_d + lz_d * lz_d));
    lx_d /= lnorm;
    ly_d /= lnorm;
    lz_d /= lnorm;

    const double ambient = clamp(g.value("ambient", 0.22), 0.0, 1.0);
    const double wrap = clamp(g.value("wrapSss", 0.35), 0.0, 1.0);
    const double spec_str = clamp(g.value("specular", 0.15), 0.0, 1.0);
    const double shininess = clamp(g.value("shininess", 24.0), 2.0, 256.0);
    const double ao_str = clamp(g.value("creviceAo", 0.35), 0.0, 1.0);
    const float opacity = float(clamp(g.value("opacity", 1.0), 0.0, 1.0));

    bool has_albedo = g.contains("albedo") && g.at("albedo").is_array() && g.at("albedo").size() == 3;
    array<double, 3> albedo{srgb_to_linear_d(0.8), srgb_to_linear_d(0.7), srgb_to_linear_d(0.65)};
    if (has_albedo)
        for (int c = 0; c < 3; ++c)
            albedo[c] = srgb_to_linear_d(clamp(g.at("albedo").at(size_t(c)).get<double>(), 0.0, 255.0) /
                                         255.0);

    array<double, 3> sss_col{srgb_to_linear_d(0.90), srgb_to_linear_d(0.45),
                             srgb_to_linear_d(0.35)};
    if (g.contains("sssColor") && g.at("sssColor").is_array() && g.at("sssColor").size() == 3)
        for (int c = 0; c < 3; ++c)
            sss_col[c] = srgb_to_linear_d(
                clamp(g.at("sssColor").at(size_t(c)).get<double>(), 0.0, 255.0) / 255.0);

    // Half-vector for Blinn-Phong specular (viewer = [0, 0, 1])
    double hx = lx_d, hy = ly_d, hz = lz_d + 1.0;
    double hnorm = max(1e-6, sqrt(hx * hx + hy * hy + hz * hz));
    hx /= hnorm;
    hy /= hnorm;
    hz /= hnorm;

    auto sample_h = [&](int x, int y) -> double {
        x = clamp(x, 0, rw - 1);
        y = clamp(y, 0, rh - 1);
        return double(H[size_t(y) * size_t(rw) + size_t(x)]);
    };

    size_t changed = 0;
    for (int ly = 0; ly < rh; ++ly) {
        const int gy = y0 + ly;
        for (int lx = 0; lx < rw; ++lx) {
            const int gx = x0 + lx;
            const size_t gi = size_t(gy) * size_t(target.w) + size_t(gx);
            if (!write_mask[gi])
                continue;
            const double hc = sample_h(lx, ly);
            if (fabs(hc) < 1e-5)
                continue;

            double dhdx = 0.5 * (sample_h(lx + 1, ly) - sample_h(lx - 1, ly));
            double dhdy = 0.5 * (sample_h(lx, ly + 1) - sample_h(lx, ly - 1));
            double nlen = sqrt(dhdx * dhdx + dhdy * dhdy + 1.0);
            double nx = -dhdx / nlen, ny = -dhdy / nlen, nz = 1.0 / nlen;

            // Crevice AO from positive Laplacian (concave valleys)
            double lap = (sample_h(lx - 1, ly) + sample_h(lx + 1, ly) + sample_h(lx, ly - 1) +
                          sample_h(lx, ly + 1)) *
                             0.25 -
                         hc;
            double ao = 1.0 - ao_str * clamp(lap * 0.6, 0.0, 0.85);

            double ndotl = nx * lx_d + ny * ly_d + nz * lz_d;
            double diff = max(0.0, ndotl);
            double wrap_diff = clamp((ndotl + wrap) / (1.0 + wrap), 0.0, 1.0);
            double sss_band = max(0.0, wrap_diff - diff);
            double spec = spec_str * pow(max(0.0, nx * hx + ny * hy + nz * hz), shininess);

            auto &dst = target.data[gi];
            const auto prev = dst;
            const Pixel dst_p = target.pixel(gx, gy);
            array<double, 3> base_col{};
            if (has_albedo) {
                base_col = albedo;
            } else if (dst_p.a > 1e-6f) {
                base_col = {double(dst_p.r / dst_p.a), double(dst_p.g / dst_p.a),
                            double(dst_p.b / dst_p.a)};
            }

            array<float, 3> lit{};
            for (int c = 0; c < 3; ++c) {
                double v = (base_col[size_t(c)] * (ambient + (1.0 - ambient) * diff) +
                            sss_col[size_t(c)] * sss_band * 0.35 + spec) *
                           ao;
                lit[size_t(c)] = float(clamp(v, 0.0, 1.0));
            }

            Pixel out_p{};
            if (lock_alpha) {
                const float a = dst_p.a;
                if (a > 1e-6f) {
                    const float r = (dst_p.r / a) * (1.0f - opacity) + lit[0] * opacity;
                    const float gr = (dst_p.g / a) * (1.0f - opacity) + lit[1] * opacity;
                    const float b = (dst_p.b / a) * (1.0f - opacity) + lit[2] * opacity;
                    out_p = {r * a, gr * a, b * a, a};
                }
            } else {
                const float out_a = opacity + dst_p.a * (1.0f - opacity);
                out_p = {lit[0] * opacity + dst_p.r * (1.0f - opacity),
                         lit[1] * opacity + dst_p.g * (1.0f - opacity),
                         lit[2] * opacity + dst_p.b * (1.0f - opacity), out_a};
            }
            dst = quantize_for_raster(out_p, target, prev[3], lock_alpha);
            if (dst != prev)
                changed++;
        }
    }
    return changed;
}

void validate_texture_transfer_guide(const studio::J &g) {
    if (!g.is_object())
        throw invalid_argument("texture_transfer guide must be an object");
    for (auto it = g.begin(); it != g.end(); ++it) {
        const string &k = it.key();
        if (k != "donorRect" && k != "strength" && k != "blurRadius" &&
            k != "tileMode" && k != "lockAlpha")
            throw invalid_argument("unknown field in texture_transfer guide: " + k);
    }
    if (!g.contains("donorRect") || !g.at("donorRect").is_array() || g.at("donorRect").size() != 4)
        throw invalid_argument("texture_transfer requires donorRect [x, y, w, h]");
    for (size_t i = 0; i < 4; ++i)
        if (!g.at("donorRect").at(i).is_number_integer())
            throw invalid_argument("texture_transfer donorRect entries must be integers");
    if (g.at("donorRect").at(2).get<int64_t>() <= 0 || g.at("donorRect").at(3).get<int64_t>() <= 0)
        throw invalid_argument("texture_transfer donorRect width/height must be positive");
    if (g.contains("strength") &&
        (!g.at("strength").is_number() || !isfinite(g.at("strength").get<double>())))
        throw invalid_argument("texture_transfer strength must be a finite number");
    if (g.contains("blurRadius") && !g.at("blurRadius").is_number_integer())
        throw invalid_argument("texture_transfer blurRadius must be an integer");
    if (g.contains("tileMode") && !g.at("tileMode").is_string())
        throw invalid_argument("texture_transfer tileMode must be a string");
    if (g.contains("lockAlpha") && !g.at("lockAlpha").is_boolean())
        throw invalid_argument("texture_transfer lockAlpha must be a boolean");
}

size_t apply_texture_transfer(studio::Raster &target, const studio::Raster &source,
                              const studio::Rect &bounds, const vector<uint8_t> &write_mask,
                              const vector<uint8_t> *blocked_read_opt, const studio::J &g,
                              bool lock_alpha) {
    validate_texture_transfer_guide(g);
    const auto &dr = g.at("donorRect");
    const int dx0 = clamp(dr.at(0).get<int>(), 0, source.w);
    const int dy0 = clamp(dr.at(1).get<int>(), 0, source.h);
    const int dx1 = clamp(dr.at(0).get<int>() + dr.at(2).get<int>(), dx0, source.w);
    const int dy1 = clamp(dr.at(1).get<int>() + dr.at(3).get<int>(), dy0, source.h);
    const int dw = dx1 - dx0, dh = dy1 - dy0;
    if (dw <= 0 || dh <= 0)
        return 0;

    // Check blocked_read inside donorRect (zero-leak privacy)
    if (blocked_read_opt && !blocked_read_opt->empty()) {
        for (int y = dy0; y < dy1; ++y)
            for (int x = dx0; x < dx1; ++x)
                if ((*blocked_read_opt)[size_t(y) * size_t(source.w) + size_t(x)])
                    throw invalid_argument("texture_transfer donorRect overlaps sensitive/blocked region");
    }

    const int rad = clamp(g.value("blurRadius", 3), 1, 16);
    const float strength = float(clamp(g.value("strength", 1.0), 0.0, 2.0));
    const bool mirror = g.value("tileMode", string("mirror")) != "repeat";

    // Extract high-frequency band in linear light using O(dw * dh) separable prefix-sum box blur.
    const size_t dn = size_t(dw) * size_t(dh);
    vector<array<float, 3>> donor(dn);
    for (int y = 0; y < dh; ++y) {
        for (int x = 0; x < dw; ++x) {
            const Pixel p = source.pixel(dx0 + x, dy0 + y);
            if (p.a > 1e-6f)
                donor[size_t(y) * size_t(dw) + size_t(x)] = {
                    studio::unit(p.r / p.a), studio::unit(p.g / p.a), studio::unit(p.b / p.a)};
            else
                donor[size_t(y) * size_t(dw) + size_t(x)] = {0.0f, 0.0f, 0.0f};
        }
    }

    // Horizontal pass (prefix sums -> O(1) per pixel, zero drift)
    vector<array<float, 3>> hblur(dn);
    vector<array<double, 3>> pref_x(size_t(dw) + 1);
    for (int y = 0; y < dh; ++y) {
        pref_x[0] = {0.0, 0.0, 0.0};
        for (int x = 0; x < dw; ++x) {
            const auto &p = donor[size_t(y) * size_t(dw) + size_t(x)];
            for (int c = 0; c < 3; ++c)
                pref_x[size_t(x + 1)][size_t(c)] = pref_x[size_t(x)][size_t(c)] + double(p[size_t(c)]);
        }
        for (int x = 0; x < dw; ++x) {
            const int l = max(0, x - rad);
            const int r = min(dw - 1, x + rad);
            const double inv = 1.0 / double(r - l + 1);
            auto &dst = hblur[size_t(y) * size_t(dw) + size_t(x)];
            for (int c = 0; c < 3; ++c)
                dst[size_t(c)] = float((pref_x[size_t(r + 1)][size_t(c)] -
                                        pref_x[size_t(l)][size_t(c)]) *
                                       inv);
        }
    }

    // Vertical pass + HF subtraction (O(1) per pixel)
    vector<array<float, 3>> hf(dn);
    vector<array<double, 3>> pref_y(size_t(dh) + 1);
    for (int x = 0; x < dw; ++x) {
        pref_y[0] = {0.0, 0.0, 0.0};
        for (int y = 0; y < dh; ++y) {
            const auto &p = hblur[size_t(y) * size_t(dw) + size_t(x)];
            for (int c = 0; c < 3; ++c)
                pref_y[size_t(y + 1)][size_t(c)] = pref_y[size_t(y)][size_t(c)] + double(p[size_t(c)]);
        }
        for (int y = 0; y < dh; ++y) {
            const int t = max(0, y - rad);
            const int b = min(dh - 1, y + rad);
            const double inv = 1.0 / double(b - t + 1);
            const size_t idx = size_t(y) * size_t(dw) + size_t(x);
            for (int c = 0; c < 3; ++c) {
                const float low = float((pref_y[size_t(b + 1)][size_t(c)] -
                                         pref_y[size_t(t)][size_t(c)]) *
                                        inv);
                hf[idx][size_t(c)] = donor[idx][size_t(c)] - low;
            }
        }
    }

    auto wrap_coord = [&](int v, int len) -> int {
        if (len <= 1)
            return 0;
        if (!mirror)
            return ((v % len) + len) % len;
        int period = 2 * len;
        int m = ((v % period) + period) % period;
        return m < len ? m : (period - 1 - m);
    };

    const int x0 = clamp(bounds.x, 0, target.w);
    const int y0 = clamp(bounds.y, 0, target.h);
    const int x1 = clamp(bounds.x + bounds.w, x0, target.w);
    const int y1 = clamp(bounds.y + bounds.h, y0, target.h);
    size_t changed = 0;
    for (int gy = y0; gy < y1; ++gy) {
        const int ty = wrap_coord(gy - y0, dh);
        for (int gx = x0; gx < x1; ++gx) {
            const size_t gi = size_t(gy) * size_t(target.w) + size_t(gx);
            if (!write_mask[gi])
                continue;
            const Pixel dst_p = target.pixel(gx, gy);
            if (dst_p.a <= 1e-6f)
                continue;
            const int tx = wrap_coord(gx - x0, dw);
            const auto &d = hf[size_t(ty) * size_t(dw) + size_t(tx)];
            const float r = studio::unit((dst_p.r / dst_p.a) + strength * d[0]);
            const float gr = studio::unit((dst_p.g / dst_p.a) + strength * d[1]);
            const float b = studio::unit((dst_p.b / dst_p.a) + strength * d[2]);
            Pixel out_p{r * dst_p.a, gr * dst_p.a, b * dst_p.a, dst_p.a};
            auto &dst = target.data[gi];
            const auto prev = dst;
            dst = quantize_for_raster(out_p, target, prev[3], lock_alpha);
            if (dst != prev)
                changed++;
        }
    }
    return changed;
}

} // namespace pw::direct
