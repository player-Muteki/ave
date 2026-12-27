#include "synthesize.hpp"
#include "camera_match.hpp"
#include "delivery/delivery.hpp"
#include <algorithm>
#include <cmath>
#include <limits>

namespace pw::direct {
using namespace std;
using delivery::Refusal;
using studio::Pixel;
using studio::Point;
using studio::Raster;
using studio::Sample;

namespace {

inline float srgb_to_lin(float v) {
    v = clamp(v, 0.0f, 1.0f);
    return v <= 0.04045f ? v / 12.92f : powf((v + 0.055f) / 1.055f, 2.4f);
}

inline Sample quantize_for_raster(Pixel p, const Raster &ref, uint16_t orig_alpha,
                                  bool keep_alpha) {
    Sample s = studio::encode(p, ref.linear);
    if (ref.depth == 8) {
        for (int k = 0; k < 4; ++k)
            s[k] = uint16_t(((unsigned(s[k]) + 128u) / 257u) * 257u);
    }
    if (keep_alpha)
        s[3] = orig_alpha;
    return s;
}

inline uint32_t hash2d(int x, int y, uint32_t seed) {
    uint32_t h = uint32_t(x) * 374761393u + uint32_t(y) * 668265263u + seed * 1442695041u;
    h = (h ^ (h >> 13)) * 1274126177u;
    return h ^ (h >> 16);
}

inline float value_noise_2d(double x, double y, uint32_t seed) {
    int ix = int(floor(x)), iy = int(floor(y));
    double fx = x - ix, fy = y - iy;
    double ux = fx * fx * (3.0 - 2.0 * fx);
    double uy = fy * fy * (3.0 - 2.0 * fy);
    auto v = [&](int gx, int gy) {
        return float(hash2d(gx, gy, seed) & 0xffffu) * (1.0f / 65535.0f);
    };
    float a = v(ix, iy), b = v(ix + 1, iy), c = v(ix, iy + 1), d = v(ix + 1, iy + 1);
    float ab = a + float(ux) * (b - a);
    float cd = c + float(ux) * (d - c);
    return ab + float(uy) * (cd - ab);
}

inline float fbm2d(double x, double y, uint32_t seed, int octaves = 4) {
    float sum = 0.0f, amp = 0.5f, norm = 0.0f;
    double freq = 1.0;
    for (int o = 0; o < octaves; ++o) {
        sum += amp * value_noise_2d(x * freq, y * freq, seed + uint32_t(o * 97));
        norm += amp;
        amp *= 0.5f;
        freq *= 2.03;
    }
    return norm > 0.0f ? sum / norm : 0.5f;
}

// Smooth Catmull-Rom / piecewise-cubic spline evaluation along `pts` for u in [0, 1].
Point eval_polyline_smooth(const vector<Point> &pts, double u, Point *tangent_out = nullptr) {
    if (pts.empty())
        return {0.0, 0.0};
    if (pts.size() == 1) {
        if (tangent_out)
            *tangent_out = {0.0, -1.0};
        return pts[0];
    }
    u = clamp(u, 0.0, 1.0);
    // Arc-length reparameterization so u is uniform along curve length.
    vector<double> cum(pts.size(), 0.0);
    for (size_t i = 1; i < pts.size(); ++i)
        cum[i] = cum[i - 1] + hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    double total = cum.back();
    if (total < 1e-6) {
        if (tangent_out)
            *tangent_out = {0.0, -1.0};
        return pts[0];
    }
    double target_s = u * total;
    size_t seg = 0;
    while (seg + 1 < pts.size() - 1 && cum[seg + 1] < target_s)
        ++seg;
    double seg_len = max(1e-6, cum[seg + 1] - cum[seg]);
    double t = clamp((target_s - cum[seg]) / seg_len, 0.0, 1.0);

    Point p0 = seg > 0 ? pts[seg - 1] : pts[0];
    Point p1 = pts[seg];
    Point p2 = pts[seg + 1];
    Point p3 = (seg + 2 < pts.size()) ? pts[seg + 2] : pts.back();

    // Centripetal-style Catmull-Rom blend
    double t2 = t * t, t3 = t2 * t;
    Point out{};
    Point tang{};
    for (int k : {0, 1}) {
        double m1 = 0.5 * (p2[k] - p0[k]);
        double m2 = 0.5 * (p3[k] - p1[k]);
        out[k] = (2 * t3 - 3 * t2 + 1) * p1[k] + (t3 - 2 * t2 + t) * m1 +
                 (-2 * t3 + 3 * t2) * p2[k] + (t3 - t2) * m2;
        tang[k] = (6 * t2 - 6 * t) * p1[k] + (3 * t2 - 4 * t + 1) * m1 +
                  (-6 * t2 + 6 * t) * p2[k] + (3 * t2 - 2 * t) * m2;
    }
    if (tangent_out) {
        double len = hypot(tang[0], tang[1]);
        if (len < 1e-6) {
            tang = {p2[0] - p1[0], p2[1] - p1[1]};
            len = max(1e-6, hypot(tang[0], tang[1]));
        }
        *tangent_out = {tang[0] / len, tang[1] / len};
    }
    return out;
}

double eval_profile(const vector<double> &prof, double u, double fallback) {
    if (prof.empty())
        return fallback;
    if (prof.size() == 1)
        return prof[0];
    u = clamp(u, 0.0, 1.0);
    double pos = u * double(prof.size() - 1);
    size_t i = min(prof.size() - 2, size_t(floor(pos)));
    double f = pos - double(i);
    double sm = f * f * (3.0 - 2.0 * f);
    return prof[i] * (1.0 - sm) + prof[i + 1] * sm;
}

double point_to_curve_dist(const vector<Point> &curve, double x, double y,
                           Point *nearest_out = nullptr, double *signed_side_out = nullptr) {
    if (curve.empty())
        return 1e9;
    if (curve.size() == 1) {
        if (nearest_out)
            *nearest_out = curve[0];
        if (signed_side_out)
            *signed_side_out = 0.0;
        return hypot(x - curve[0][0], y - curve[0][1]);
    }
    double best_d2 = 1e30;
    Point best_p = curve[0];
    double best_side = 0.0;
    for (size_t i = 0; i + 1 < curve.size(); ++i) {
        Point a = curve[i], b = curve[i + 1];
        double dx = b[0] - a[0], dy = b[1] - a[1];
        double len2 = dx * dx + dy * dy;
        double t = len2 > 1e-9 ? clamp(((x - a[0]) * dx + (y - a[1]) * dy) / len2, 0.0, 1.0) : 0.0;
        double px = a[0] + t * dx, py = a[1] + t * dy;
        double d2 = (x - px) * (x - px) + (y - py) * (y - py);
        if (d2 < best_d2) {
            best_d2 = d2;
            best_p = {px, py};
            double len = sqrt(max(1e-9, len2));
            best_side = (dx * (y - a[1]) - dy * (x - a[0])) / len;
        }
    }
    if (nearest_out)
        *nearest_out = best_p;
    if (signed_side_out)
        *signed_side_out = best_side;
    return sqrt(best_d2);
}

// Bilinear sample from base strictly respecting blocked_read (falls back to nearest permitted pixel).
Pixel sample_bilinear_safe(const Raster &base, const vector<uint8_t> &blocked, double x, double y,
                           int fallback_x, int fallback_y) {
    int w = base.w, h = base.h;
    x = clamp(x, 0.0, double(w - 1));
    y = clamp(y, 0.0, double(h - 1));
    int x0 = int(floor(x)), y0 = int(floor(y));
    int x1 = min(w - 1, x0 + 1), y1 = min(h - 1, y0 + 1);
    float fx = float(x - x0), fy = float(y - y0);
    auto ok = [&](int px, int py) {
        size_t i = size_t(py) * size_t(w) + size_t(px);
        return blocked.empty() || !blocked[i];
    };
    if (!ok(x0, y0) || !ok(x1, y0) || !ok(x0, y1) || !ok(x1, y1)) {
        if (ok(fallback_x, fallback_y))
            return base.pixel(fallback_x, fallback_y);
        return Pixel{0, 0, 0, 1};
    }
    Pixel c00 = base.pixel(x0, y0), c10 = base.pixel(x1, y0);
    Pixel c01 = base.pixel(x0, y1), c11 = base.pixel(x1, y1);
    Pixel top = c00 * (1.0f - fx) + c10 * fx;
    Pixel bot = c01 * (1.0f - fx) + c11 * fx;
    return top * (1.0f - fy) + bot * fy;
}

struct RibbonVertex {
    double x = 0, y = 0, z = 0;
    double u = 0, v = 0;
    float nx = 0, ny = 0, nz = 1;
};

// Point-in-triangle barycentric coordinates
bool barycentric(double px, double py, double ax, double ay, double bx, double by, double cx,
                 double cy, double &w0, double &w1, double &w2) {
    double den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (fabs(den) < 1e-12)
        return false;
    w0 = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / den;
    w1 = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / den;
    w2 = 1.0 - w0 - w1;
    return w0 >= -1e-6 && w1 >= -1e-6 && w2 >= -1e-6;
}

Pixel evaluate_material(const SurfaceParams &params, double u, double v, float nx, float ny,
                        float nz, const array<float, 3> &light_dir, double px, double py,
                        unsigned variant) {
    // Base albedo in linear light depending on named procedural material (zero external models!).
    array<float, 3> base_lin{};
    array<float, 3> root_lin{};
    if (params.has_base_color) {
        for (int k = 0; k < 3; ++k) {
            base_lin[k] = srgb_to_lin(params.base_color_srgb[k]);
            root_lin[k] = base_lin[k] * params.root_scale;
        }
    } else if (params.material == "organic-leaf") {
        base_lin = {srgb_to_lin(0.28f), srgb_to_lin(0.56f), srgb_to_lin(0.22f)};
        root_lin = {srgb_to_lin(0.16f), srgb_to_lin(0.36f), srgb_to_lin(0.12f)};
    } else if (params.material == "fabric-weave") {
        base_lin = {srgb_to_lin(0.72f), srgb_to_lin(0.26f), srgb_to_lin(0.24f)};
        root_lin = {srgb_to_lin(0.42f), srgb_to_lin(0.14f), srgb_to_lin(0.14f)};
    } else if (params.material == "smooth-gloss") {
        base_lin = {srgb_to_lin(0.64f), srgb_to_lin(0.66f), srgb_to_lin(0.70f)};
        root_lin = {srgb_to_lin(0.38f), srgb_to_lin(0.40f), srgb_to_lin(0.44f)};
    } else {
        // Default: "wet-soft-tissue" — warm rose-pink body with deeper cavity root & slightly
        // lighter hydrated tip.
        base_lin = {srgb_to_lin(0.84f), srgb_to_lin(0.46f), srgb_to_lin(0.50f)};
        root_lin = {srgb_to_lin(0.48f), srgb_to_lin(0.15f), srgb_to_lin(0.20f)};
    }
    if (!params.has_base_color && fabsf(params.root_scale - 0.42f) > 1e-4f) {
        for (int k = 0; k < 3; ++k)
            root_lin[k] = base_lin[k] * params.root_scale;
    }

    // Subtle variant tint/shading shift for candidate diversity without breaking realism.
    float var_warm = (variant == 1) ? 1.04f : (variant == 2) ? 0.96f : 1.0f;
    float var_wet = clamp(float(params.wetness) + (variant == 2 ? 0.08f : variant == 3 ? -0.06f : 0.0f),
                          0.0f, 1.0f);

    // Non-periodic multi-scale papillae / organic micro-grain in pixel-matched space.
    uint32_t mseed = params.seed ^ (variant * 2654435761u);
    float micro = fbm2d(px * 0.42, py * 0.42, mseed, 3);
    float fine = fbm2d(px * 1.15 + 17.3, py * 1.15 - 9.1, mseed + 31u, 2);
    float bump_gx = (fbm2d((px + 0.7) * 0.85, py * 0.85, mseed + 7u, 2) -
                     fbm2d((px - 0.7) * 0.85, py * 0.85, mseed + 7u, 2));
    float bump_gy = (fbm2d(px * 0.85, (py + 0.7) * 0.85, mseed + 7u, 2) -
                     fbm2d(px * 0.85, (py - 0.7) * 0.85, mseed + 7u, 2));

    float bump_amp = params.material == "smooth-gloss" ? 0.06f : 0.32f;
    float pnx = nx + bump_gx * bump_amp;
    float pny = ny + bump_gy * bump_amp;
    float pnz = nz;
    float nlen = sqrtf(pnx * pnx + pny * pny + pnz * pnz);
    if (nlen > 1e-6f) {
        pnx /= nlen;
        pny /= nlen;
        pnz /= nlen;
    }

    // Root-to-tip albedo gradient + medial groove darkening + micro-texture modulation.
    float u_f = float(clamp(u, 0.0, 1.0));
    float v_abs = float(fabs(v));
    float root_blend = clamp(u_f * 2.2f, 0.0f, 1.0f);
    float groove_ao =
        1.0f - float(params.groove_depth) * 0.42f * expf(-v_abs * v_abs * 18.0f) *
                   sinf(u_f * 3.14159265f);
    float edge_sss = powf(clamp(1.0f - max(0.0f, pnz), 0.0f, 1.0f), 2.2f) * 0.16f;
    float tex_mod = 0.90f + 0.14f * micro + 0.06f * fine;

    array<float, 3> albedo{};
    for (int k = 0; k < 3; ++k) {
        float c = root_lin[k] * (1.0f - root_blend) + base_lin[k] * root_blend;
        if (k == 0)
            c *= var_warm;
        albedo[k] = clamp(c * groove_ao * tex_mod + edge_sss * base_lin[k], 0.0f, 1.0f);
    }

    // Principled-inspired lighting in linear RGB: diffuse + wrap subsurface + dual-lobe wet spec.
    float lx = light_dir[0], ly = light_dir[1], lz = light_dir[2];
    float ndotl = pnx * lx + pny * ly + pnz * lz;
    float diffuse = max(0.0f, ndotl);
    // Soft subsurface wrap illumination prevents hard plastic terminator on organic tissue.
    float wrap_sss = max(0.0f, (ndotl + 0.35f) / 1.35f);
    float root_cavity_ao =
        params.root_ao_floor +
        (1.0f - params.root_ao_floor) * clamp(u_f * 3.2f, 0.0f, 1.0f);
    float ambient = 0.26f * root_cavity_ao;

    // View vector V = (0, 0, 1) (camera orthographic/telephoto view)
    float hx = lx, hy = ly, hz = lz + 1.0f;
    float hlen = sqrtf(hx * hx + hy * hy + hz * hz);
    if (hlen > 1e-6f) {
        hx /= hlen;
        hy /= hlen;
        hz /= hlen;
    }
    float ndoth = max(0.0f, pnx * hx + pny * hy + pnz * hz);
    float ndotv = max(0.0f, pnz);
    float fresnel = 0.028f + (1.0f - 0.028f) * powf(1.0f - ndotv, 5.0f);

    float rough = clamp(float(params.roughness), 0.08f, 0.95f);
    float broad_exp = 8.0f / max(0.08f, rough * rough);
    float tight_exp = 64.0f / max(0.06f, rough * rough);
    float spec_broad = powf(ndoth, min(broad_exp, 60.0f)) * 0.18f * (0.4f + 0.6f * var_wet);
    float spec_wet = powf(ndoth, min(tight_exp, 220.0f)) * 0.42f * var_wet *
                     (0.65f + 0.5f * micro) * root_cavity_ao;
    float spec = (spec_broad + spec_wet) * (0.45f + 3.2f * fresnel);

    // Specular tint is near-neutral warm-white; body color carries diffuse + subsurface.
    Pixel out{};
    out.r = clamp(albedo[0] * (ambient + 0.62f * diffuse + 0.28f * wrap_sss * root_cavity_ao) +
                      spec * 1.00f,
                  0.0f, 0.99f);
    out.g = clamp(albedo[1] * (ambient + 0.62f * diffuse + 0.22f * wrap_sss * root_cavity_ao) +
                      spec * 0.97f,
                  0.0f, 0.99f);
    out.b = clamp(albedo[2] * (ambient + 0.62f * diffuse + 0.22f * wrap_sss * root_cavity_ao) +
                      spec * 0.96f,
                  0.0f, 0.99f);
    out.a = 1.0f;
    return out;
}

} // namespace

void apply_cavity_shape(const Raster &base, Raster &target, const vector<uint8_t> &write_mask,
                        const vector<uint8_t> &blocked_read, const SurfaceParams &params,
                        unsigned variant, SynthesizeMeta &meta) {
    if (params.lip_gap_curve.size() < 2)
        return;
    meta.applied_shape = true;
    int w = base.w, h = base.h;
    double gap_w = params.lip_gap_width_px * (variant == 1 ? 1.15 : variant == 2 ? 0.92 : 1.0);
    double shift = params.lower_lip_shift_px * (variant == 1 ? 1.15 : variant == 2 ? 0.90 : 1.0);
    double influence_r = max(12.0, gap_w * 3.5);

    // Compute bounding box of write_mask to avoid scanning whole frame.
    int x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (int y = 0; y < h; ++y)
        for (int x = 0; x < w; ++x)
            if (write_mask[size_t(y) * size_t(w) + size_t(x)]) {
                x0 = min(x0, x);
                y0 = min(y0, y);
                x1 = max(x1, x);
                y1 = max(y1, y);
            }
    if (x1 < x0)
        return;

    for (int y = y0; y <= y1; ++y) {
        for (int x = x0; x <= x1; ++x) {
            size_t idx = size_t(y) * size_t(w) + size_t(x);
            if (!write_mask[idx])
                continue;
            Point nearest{};
            double signed_d = 0.0;
            double dist = point_to_curve_dist(params.lip_gap_curve, x + 0.5, y + 0.5, &nearest,
                                              &signed_d);
            if (dist > influence_r)
                continue;
            // Taper opening smoothly near the left/right corners of the lip gap.
            double d_start = hypot(nearest[0] - params.lip_gap_curve.front()[0],
                                   nearest[1] - params.lip_gap_curve.front()[1]);
            double d_end = hypot(nearest[0] - params.lip_gap_curve.back()[0],
                                 nearest[1] - params.lip_gap_curve.back()[1]);
            double corner_taper = clamp(min(d_start, d_end) / max(3.0, gap_w * 1.2), 0.0, 1.0);
            corner_taper = corner_taper * corner_taper * (3.0 - 2.0 * corner_taper);
            double local_gap = gap_w * corner_taper;

            // Smooth downward displacement on lower-lip side (y > nearest.y) for organic opening.
            Pixel p = target.pixel(x, y);
            if (y + 0.5 > nearest[1] && dist < influence_r && shift > 0.0) {
                double fall = max(0.0, 1.0 - dist / influence_r);
                double dy = shift * corner_taper * fall * fall;
                p = sample_bilinear_safe(base, blocked_read, x - 0.0, y - dy, x, y);
            }
            // Darken oral cavity interior inside local_gap around the lip opening.
            if (local_gap > 0.3 && dist < local_gap * 1.45) {
                double inside = clamp(1.0 - dist / max(0.5, local_gap * 1.25), 0.0, 1.0);
                inside = inside * inside * (3.0 - 2.0 * inside);
                float dark = 1.0f - float(params.cavity_darkening * inside);
                Pixel cavity{srgb_to_lin(0.14f), srgb_to_lin(0.05f), srgb_to_lin(0.06f), p.a};
                p.r = p.r * dark + cavity.r * (1.0f - dark);
                p.g = p.g * dark + cavity.g * (1.0f - dark);
                p.b = p.b * dark + cavity.b * (1.0f - dark);
            }
            target.data[idx] = quantize_for_raster(p, target, base.data[idx][3], true);
            ++meta.written_pixels;
        }
    }
}

void apply_curved_surface(const Raster &base, Raster &target, const vector<uint8_t> &write_mask,
                          const vector<uint8_t> &blocked_read, const SurfaceParams &params,
                          unsigned variant, SynthesizeMeta &meta) {
    if (params.centerline.size() < 2)
        throw Refusal("NEEDS_GUIDANCE", "curved surface requires a centerline with >= 2 points");
    meta.applied_surface = true;
    meta.material = params.material;
    meta.provenance_mode = "procedural-zero-model";

    int w = base.w, h = base.h;
    meta.surface_coverage.assign(size_t(w) * size_t(h), 0.0f);

    // Estimate lighting & camera stats strictly from permitted non-blocked context.
    camera::SceneStats stats;
    stats.light_dir = params.light_dir;
    camera::estimate_scene_stats(base, write_mask, blocked_read, stats, params.has_light_dir);
    array<float, 3> light_dir = stats.light_dir;
    meta.estimated_light = stats.light_dir;
    meta.estimated_psf_sigma = stats.psf_sigma;
    meta.estimated_noise_sigma = stats.noise_sigma;

    // Build variant-perturbed centerline so candidates 0..3 have genuine geometric diversity.
    vector<Point> center = params.centerline;
    if (variant > 0 && center.size() >= 3) {
        double bend_dx = (variant == 1) ? 1.5 : (variant == 2) ? -1.5 : 0.8;
        double bend_dy = (variant == 1) ? -1.2 : (variant == 2) ? 0.6 : -0.6;
        for (size_t i = 1; i + 1 < center.size(); ++i) {
            double weight = sin(double(i) / double(center.size() - 1) * 3.14159265);
            center[i][0] += bend_dx * weight;
            center[i][1] += bend_dy * weight;
        }
    }
    // If contactCurve is provided and tip is within conformal reach (<= 8 px), snap tip cleanly
    // onto contactCurve; if intentionally far away, leave floating so contact diagnostic catches it.
    if (!params.contact_curve.empty()) {
        meta.contact_target = params.contact_curve;
        Point snapped{};
        double tip_gap =
            point_to_curve_dist(params.contact_curve, center.back()[0], center.back()[1], &snapped);
        if (tip_gap <= 8.0)
            center.back() = snapped;
    }

    meta.tip_anchor = center.back();
    meta.contact_target = params.contact_curve;
    meta.has_root_anchor = true;
    meta.root_anchor_target = params.centerline.front();
    meta.root_anchor_actual = center.front();

    double width_scale = (variant == 1) ? 1.10 : (variant == 2) ? 0.90 : (variant == 3) ? 1.04 : 1.0;

    // Curvature-adaptive dense ribbon grid (Nu x Nv).
    constexpr int Nu = 64;
    constexpr int Nv = 24;
    vector<RibbonVertex> grid(size_t(Nu + 1) * size_t(Nv + 1));

    for (int iu = 0; iu <= Nu; ++iu) {
        double u = double(iu) / double(Nu);
        Point tang{};
        Point c = eval_polyline_smooth(center, u, &tang);
        // Perpendicular lateral vector in canvas plane.
        Point lat{-tang[1], tang[0]};
        double half_w = eval_profile(params.width_profile, u, 12.0) * width_scale;
        // Keep the snap at the center. Projecting successive rings onto the
        // same curve crushes their Jacobian and gives the tip a straight edge.
        double cap = clamp((u - 0.76) / 0.24, 0.0, 1.0);
        // 2.0 root cap: open keeps the 1.9 flat cut, rounded/tapered close it organically.
        double root_cap = 1.0;
        if (params.cap_mode == 1) {
            double r = clamp(u / max(1e-6, params.cap_length), 0.0, 1.0);
            root_cap = sqrt(max(0.0, 1.0 - (1.0 - r) * (1.0 - r)));
        } else if (params.cap_mode == 2) {
            root_cap = clamp(u / max(1e-6, params.cap_length), 0.0, 1.0);
        }
        double eff_w = max(0.75, half_w * sqrt(1.0 - cap * cap) * root_cap);
        double elev_base =
            params.elevation_profile.empty()
                ? (0.15 + 0.85 * sin(u * 2.55) + (u > 0.75 ? -0.15 * (u - 0.75) / 0.25 : 0.0))
                : eval_profile(params.elevation_profile, u, 0.6);

        for (int iv = 0; iv <= Nv; ++iv) {
            double v = -1.0 + 2.0 * double(iv) / double(Nv); // [-1, 1]
            // Cross-section dome with subtle medial sulcus groove along v = 0.
            double dome = sqrt(max(0.0, 1.0 - v * v));
            double groove = params.groove_depth * exp(-v * v * 16.0) * sin(u * 3.14159265);
            double z = elev_base * params.thickness_px + (dome - groove) * params.thickness_px * 0.7;

            // Normal from analytical cross-section derivative + longitudinal curl slope.
            double dz_dv = (-v / max(0.18, dome) +
                            params.groove_depth * 32.0 * v * exp(-v * v * 16.0) *
                                sin(u * 3.14159265));
            double curl_tilt = 0.38 * cos(u * 2.6) - 0.7 * cap * cap;
            double nx = lat[0] * (-dz_dv * 0.55) + tang[0] * (-curl_tilt);
            double ny = lat[1] * (-dz_dv * 0.55) + tang[1] * (-curl_tilt);
            double nz = 1.0;
            double nl = sqrt(nx * nx + ny * ny + nz * nz);

            RibbonVertex rv;
            rv.x = c[0] + lat[0] * (v * eff_w);
            rv.y = c[1] + lat[1] * (v * eff_w);
            rv.z = z;
            rv.u = u;
            rv.v = v;
            rv.nx = float(nx / nl);
            rv.ny = float(ny / nl);
            rv.nz = float(nz / nl);
            grid[size_t(iu) * size_t(Nv + 1) + size_t(iv)] = rv;
        }
    }

    // Check Jacobian / signed area of every mesh quad cell for folds/self-intersection.
    size_t folded = 0;
    // 2.0: transfer real high-frequency detail strictly from permitted (non-blocked) donor pixels
    // inside textureSourceMask. Supports both overlapping and disjoint donor regions via mirrored
    // tiling over the donor patch so disjoint textureSourceMask actually transfers real photo grain.
    struct DonorPatch {
        int x0 = 0, y0 = 0, pw = 0, ph = 0;
        vector<float> detail;
        vector<uint8_t> valid;
        vector<float> fallback;
        bool active() const { return !fallback.empty() && pw > 0 && ph > 0; }
        float sample(int x, int y, uint32_t seed) const {
            if (!active())
                return 0.0f;
            auto mirror = [](int v, int n) -> int {
                if (n <= 1)
                    return 0;
                int period = 2 * (n - 1);
                int r = v % period;
                if (r < 0)
                    r += period;
                return r < n ? r : (period - r);
            };
            int lx = (x >= x0 && x < x0 + pw) ? (x - x0) : mirror(x - x0, pw);
            int ly = (y >= y0 && y < y0 + ph) ? (y - y0) : mirror(y - y0, ph);
            size_t pi = size_t(ly) * size_t(pw) + size_t(lx);
            if (valid[pi])
                return detail[pi];
            return fallback[hash2d(x, y, seed + 911u) % fallback.size()];
        }
    } donor_patch;

    if (!params.texture_mask.empty() && params.texture_mask.size() == base.data.size()) {
        const int bw_full = base.w, bh_full = base.h;
        int dx0 = bw_full, dy0 = bh_full, dx1 = -1, dy1 = -1;
        for (int y = 0; y < bh_full; ++y) {
            for (int x = 0; x < bw_full; ++x) {
                size_t i = size_t(y) * size_t(bw_full) + size_t(x);
                if (!params.texture_mask[i])
                    continue;
                if (!blocked_read.empty() && blocked_read[i])
                    continue;
                dx0 = min(dx0, x);
                dy0 = min(dy0, y);
                dx1 = max(dx1, x);
                dy1 = max(dy1, y);
            }
        }
        if (dx1 >= dx0 && dy1 >= dy0) {
            donor_patch.x0 = dx0;
            donor_patch.y0 = dy0;
            donor_patch.pw = dx1 - dx0 + 1;
            donor_patch.ph = dy1 - dy0 + 1;
            const size_t pn = size_t(donor_patch.pw) * size_t(donor_patch.ph);
            vector<float> luma(pn, 0.0f);
            donor_patch.valid.assign(pn, 0);
            donor_patch.detail.assign(pn, 0.0f);
            // Strictly read ONLY permitted non-blocked donor pixels (zero leakage from blocked_read).
            for (int y = dy0; y <= dy1; ++y) {
                for (int x = dx0; x <= dx1; ++x) {
                    size_t fi = size_t(y) * size_t(bw_full) + size_t(x);
                    if (!params.texture_mask[fi])
                        continue;
                    if (!blocked_read.empty() && blocked_read[fi])
                        continue;
                    size_t pi = size_t(y - dy0) * size_t(donor_patch.pw) + size_t(x - dx0);
                    luma[pi] = studio::luminance(base.pixel(x, y));
                    donor_patch.valid[pi] = 1;
                }
            }
            for (int ly = 0; ly < donor_patch.ph; ++ly) {
                for (int lx = 0; lx < donor_patch.pw; ++lx) {
                    size_t pi = size_t(ly) * size_t(donor_patch.pw) + size_t(lx);
                    if (!donor_patch.valid[pi])
                        continue;
                    float sum = 0.0f;
                    int cnt = 0;
                    for (int dy = -1; dy <= 1; ++dy) {
                        int ny = ly + dy;
                        if (ny < 0 || ny >= donor_patch.ph)
                            continue;
                        for (int dx = -1; dx <= 1; ++dx) {
                            int nx = lx + dx;
                            if (nx < 0 || nx >= donor_patch.pw)
                                continue;
                            size_t ni = size_t(ny) * size_t(donor_patch.pw) + size_t(nx);
                            if (!donor_patch.valid[ni])
                                continue;
                            sum += luma[ni];
                            ++cnt;
                        }
                    }
                    float mean = cnt > 0 ? (sum / float(cnt)) : luma[pi];
                    float d = clamp((luma[pi] - mean) * 6.0f, -0.6f, 0.6f);
                    donor_patch.detail[pi] = d;
                    donor_patch.fallback.push_back(d);
                }
            }
        }
    }

    for (int iu = 0; iu < Nu; ++iu) {
        for (int iv = 0; iv < Nv; ++iv) {
            const auto &a = grid[size_t(iu) * size_t(Nv + 1) + size_t(iv)];
            const auto &b = grid[size_t(iu + 1) * size_t(Nv + 1) + size_t(iv)];
            const auto &c = grid[size_t(iu) * size_t(Nv + 1) + size_t(iv + 1)];
            double cross = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
            if (cross < -1e-6)
                ++folded;
        }
    }
    meta.folded_cells = folded;

    // 4x4 supersampled Z-buffered rasterization of the curved ribbon strictly inside write_mask.
    // Accumulate premultiplied linear color & coverage per pixel (single final surface color!).
    struct SubAccum {
        float r = 0, g = 0, b = 0;
        float cov = 0;
        float max_z = -1e9f;
    };
    int bx0 = w, by0 = h, bx1 = -1, by1 = -1;
    for (const auto &v : grid) {
        bx0 = min(bx0, max(0, int(floor(v.x)) - 1));
        by0 = min(by0, max(0, int(floor(v.y)) - 1));
        bx1 = max(bx1, min(w - 1, int(ceil(v.x)) + 1));
        by1 = max(by1, min(h - 1, int(ceil(v.y)) + 1));
    }
    if (bx1 < bx0 || by1 < by0)
        return;

    int bw = bx1 - bx0 + 1, bh = by1 - by0 + 1;
    // 2x2 subpixel grid (4 samples/pixel) with exact depth buffer per subsample.
    constexpr int S = 2;
    struct SubSample {
        float z = -1e9f;
        float u = 0, v = 0;
        float nx = 0, ny = 0, nz = 1;
        bool hit = false;
    };
    vector<SubSample> sbuf(size_t(bw * S) * size_t(bh * S));

    auto raster_tri = [&](const RibbonVertex &v0, const RibbonVertex &v1, const RibbonVertex &v2) {
        int tx0 = max(bx0, int(floor(min({v0.x, v1.x, v2.x}))));
        int ty0 = max(by0, int(floor(min({v0.y, v1.y, v2.y}))));
        int tx1 = min(bx1, int(ceil(max({v0.x, v1.x, v2.x}))));
        int ty1 = min(by1, int(ceil(max({v0.y, v1.y, v2.y}))));
        for (int py = ty0; py <= ty1; ++py) {
            for (int px = tx0; px <= tx1; ++px) {
                if (!write_mask[size_t(py) * size_t(w) + size_t(px)])
                    continue;
                for (int sy = 0; sy < S; ++sy) {
                    for (int sx = 0; sx < S; ++sx) {
                        double spx = px + (sx + 0.5) / double(S);
                        double spy = py + (sy + 0.5) / double(S);
                        double w0 = 0, w1 = 0, w2 = 0;
                        if (!barycentric(spx, spy, v0.x, v0.y, v1.x, v1.y, v2.x, v2.y, w0, w1, w2))
                            continue;
                        float z = float(w0 * v0.z + w1 * v1.z + w2 * v2.z);
                        size_t si =
                            size_t((py - by0) * S + sy) * size_t(bw * S) + size_t((px - bx0) * S + sx);
                        if (!sbuf[si].hit || z > sbuf[si].z) {
                            sbuf[si].hit = true;
                            sbuf[si].z = z;
                            sbuf[si].u = float(w0 * v0.u + w1 * v1.u + w2 * v2.u);
                            sbuf[si].v = float(w0 * v0.v + w1 * v1.v + w2 * v2.v);
                            sbuf[si].nx = float(w0 * v0.nx + w1 * v1.nx + w2 * v2.nx);
                            sbuf[si].ny = float(w0 * v0.ny + w1 * v1.ny + w2 * v2.ny);
                            sbuf[si].nz = float(w0 * v0.nz + w1 * v1.nz + w2 * v2.nz);
                        }
                    }
                }
            }
        }
    };

    for (int iu = 0; iu < Nu; ++iu) {
        for (int iv = 0; iv < Nv; ++iv) {
            const auto &v00 = grid[size_t(iu) * size_t(Nv + 1) + size_t(iv)];
            const auto &v10 = grid[size_t(iu + 1) * size_t(Nv + 1) + size_t(iv)];
            const auto &v01 = grid[size_t(iu) * size_t(Nv + 1) + size_t(iv + 1)];
            const auto &v11 = grid[size_t(iu + 1) * size_t(Nv + 1) + size_t(iv + 1)];
            raster_tri(v00, v10, v11);
            raster_tri(v00, v11, v01);
        }
    }

    // Shade visible subsamples and composite once over target pixel in linear light.
    meta.contact_actual.clear();
    for (int py = by0; py <= by1; ++py) {
        for (int px = bx0; px <= bx1; ++px) {
            size_t idx = size_t(py) * size_t(w) + size_t(px);
            if (!write_mask[idx])
                continue;
            float cr = 0, cg = 0, cb = 0;
            int hits = 0;
            for (int sy = 0; sy < S; ++sy) {
                for (int sx = 0; sx < S; ++sx) {
                    size_t si =
                        size_t((py - by0) * S + sy) * size_t(bw * S) + size_t((px - bx0) * S + sx);
                    const auto &ss = sbuf[si];
                    if (!ss.hit)
                        continue;
                    double spx = px + (sx + 0.5) / double(S);
                    double spy = py + (sy + 0.5) / double(S);
                    Pixel col = evaluate_material(params, ss.u, ss.v, ss.nx, ss.ny, ss.nz,
                                                  light_dir, spx, spy, variant);
                    cr += col.r;
                    cg += col.g;
                    cb += col.b;
                    ++hits;
                }
            }
            if (hits == 0)
                continue;
            float cov = float(hits) / float(S * S);
            meta.surface_coverage[idx] = cov;

            Pixel fg{cr / float(hits), cg / float(hits), cb / float(hits), 1.0f};
            if (donor_patch.active()) {
                float d = donor_patch.sample(px, py, params.seed + variant * 131u);
                fg.r = clamp(fg.r * (1.0f + d), 0.0f, 1.0f);
                fg.g = clamp(fg.g * (1.0f + d), 0.0f, 1.0f);
                fg.b = clamp(fg.b * (1.0f + d), 0.0f, 1.0f);
            }
            Pixel bg = target.pixel(px, py);
            Pixel blended{fg.r * cov + bg.r * (1.0f - cov), fg.g * cov + bg.g * (1.0f - cov),
                          fg.b * cov + bg.b * (1.0f - cov), bg.a};
            target.data[idx] = quantize_for_raster(blended, target, base.data[idx][3], true);
            ++meta.written_pixels;
        }
    }

    // Record the rendered tip-edge contact contour vertices that lie inside authorized write_mask.
    if (!params.contact_curve.empty()) {
        for (int iv = 0; iv <= Nv; ++iv) {
            const auto &tv = grid[size_t(Nu) * size_t(Nv + 1) + size_t(iv)];
            int px = clamp(int(floor(tv.x)), 0, w - 1);
            int py = clamp(int(floor(tv.y)), 0, h - 1);
            if (write_mask[size_t(py) * size_t(w) + size_t(px)])
                meta.contact_actual.push_back({tv.x, tv.y});
        }
    }
}

void apply_surface_integrate(const Raster &base, Raster &target, const vector<uint8_t> &write_mask,
                             const vector<uint8_t> &protect_mask,
                             const vector<uint8_t> &blocked_read, const SurfaceParams &params,
                             unsigned variant, SynthesizeMeta &meta) {
    meta.applied_integrate = true;
    int w = base.w, h = base.h;
    if (meta.surface_coverage.size() != size_t(w) * size_t(h))
        return;

    int x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (int y = 0; y < h; ++y)
        for (int x = 0; x < w; ++x)
            if (write_mask[size_t(y) * size_t(w) + size_t(x)]) {
                x0 = min(x0, x);
                y0 = min(y0, y);
                x1 = max(x1, x);
                y1 = max(y1, y);
            }
    if (x1 < x0)
        return;

    // 1. Directional contact shadow + nose highlight interruption on receiving surface around
    //    synthesized object (strictly inside write_mask and outside protect_mask).
    double sx_off = -meta.estimated_light[0] * 3.5;
    double sy_off = -meta.estimated_light[1] * 3.5;
    for (int y = y0; y <= y1; ++y) {
        for (int x = x0; x <= x1; ++x) {
            size_t idx = size_t(y) * size_t(w) + size_t(x);
            if (!write_mask[idx] || (!protect_mask.empty() && protect_mask[idx]))
                continue;
            if (meta.surface_coverage[idx] >= 0.99f)
                continue;
            // Sample shifted coverage along reverse light vector to cast directional contact shadow.
            float shadow_acc = 0.0f;
            int taps = 0;
            for (double step : {0.4, 0.8, 1.2, 1.7}) {
                int qx = int(lround(x - sx_off * step));
                int qy = int(lround(y - sy_off * step));
                if (qx >= 0 && qx < w && qy >= 0 && qy < h) {
                    shadow_acc += meta.surface_coverage[size_t(qy) * size_t(w) + size_t(qx)];
                    ++taps;
                }
            }
            float occ = taps > 0 ? shadow_acc / float(taps) : 0.0f;
            if (occ > 0.02f) {
                float factor = 1.0f - float(params.shadow_strength) * 0.55f * occ *
                                          (1.0f - meta.surface_coverage[idx]);
                Pixel p = target.pixel(x, y);
                // Also attenuate sharp specular highlights right next to contact line.
                if (!params.contact_curve.empty() &&
                    point_to_curve_dist(params.contact_curve, x + 0.5, y + 0.5) < 4.5) {
                    factor *= 0.85f;
                }
                p.r *= factor;
                p.g *= factor;
                p.b *= factor;
                target.data[idx] = quantize_for_raster(p, target, base.data[idx][3], true);
            }
        }
    }

    // 2. Foreground occlusion (upper lip rim / fur strands overlapping the emerging root).
    if (params.foreground_curve.size() >= 2) {
        // The tip lies on the emerging side of a lip/foreground boundary.
        // Normalize its winding once so reversing a traced line cannot hide the surface.
        meta.foreground_boundary = params.foreground_curve;
        double tip_side = 0.0;
        point_to_curve_dist(meta.foreground_boundary, meta.tip_anchor[0], meta.tip_anchor[1],
                            nullptr, &tip_side);
        meta.foreground_reversed = tip_side < 0;
        if (meta.foreground_reversed)
            reverse(meta.foreground_boundary.begin(), meta.foreground_boundary.end());
        for (int y = y0; y <= y1; ++y) {
            for (int x = x0; x <= x1; ++x) {
                size_t idx = size_t(y) * size_t(w) + size_t(x);
                if (!write_mask[idx] || meta.surface_coverage[idx] <= 0.0f)
                    continue;
                if (!blocked_read.empty() && blocked_read[idx])
                    continue;
                Point near{};
                double side = 0.0;
                double d = point_to_curve_dist(meta.foreground_boundary, x + 0.5, y + 0.5, &near,
                                               &side);
                // Soft fur-strand modulation along the foreground rim so edge is never scissor-cut!
                float fur_jitter = (value_noise_2d(x * 0.85, y * 0.85, params.seed + 701u) - 0.5f) *
                                   2.2f;
                if (side < 0.0) {
                    // On foreground side of occlusion curve: restore original foreground lip/fur
                    // smoothly with subtle cast shadow near edge.
                    float fg_w = clamp(float((d + 1.2 + fur_jitter) / 2.8), 0.0f, 1.0f);
                    meta.surface_coverage[idx] *= 1.0f - fg_w;
                    Pixel orig = base.pixel(x, y);
                    Pixel cur = target.pixel(x, y);
                    Pixel out{orig.r * fg_w + cur.r * (1.0f - fg_w),
                              orig.g * fg_w + cur.g * (1.0f - fg_w),
                              orig.b * fg_w + cur.b * (1.0f - fg_w), orig.a};
                    target.data[idx] = quantize_for_raster(out, target, base.data[idx][3], true);
                } else if (d < 4.5) {
                    // Emerging root right under foreground lip receives natural lip ambient occlusion.
                    float ao = 0.62f + 0.38f * float(clamp(d / 4.5, 0.0, 1.0));
                    Pixel cur = target.pixel(x, y);
                    cur.r *= ao;
                    cur.g *= ao;
                    cur.b *= ao;
                    target.data[idx] = quantize_for_raster(cur, target, base.data[idx][3], true);
                }
            }
        }
    }

    // 3. Camera PSF blur matching & film grain matching strictly on synthesized pixels so
    //    synthesized surfaces never look abnormally sharper or cleaner than the host photo.
    if (params.match_camera)
        camera::apply_psf_grain(target, base, write_mask, protect_mask, blocked_read,
                                meta.surface_coverage, {x0, y0, x1 - x0 + 1, y1 - y0 + 1},
                                meta.estimated_psf_sigma, meta.estimated_noise_sigma,
                                params.seed + variant * 131u);
}

} // namespace pw::direct
