#include "mesh_warp.hpp"
#include <algorithm>
#include <cmath>
#include <limits>

namespace pw::direct::warp {
using namespace std;
using studio::Pixel;
using studio::Raster;
using studio::Sample;

namespace {

constexpr double kEps = 1e-9;

[[noreturn]] void refuse(int code, const string &tag, const string &message,
                         array<double, 2> at = {0.0, 0.0}) {
    throw WarpError(code, tag, message, at);
}

double cross2(double ax, double ay, double bx, double by) { return ax * by - ay * bx; }

double signed_area(array<double, 2> a, array<double, 2> b, array<double, 2> c) {
    return 0.5 * cross2(b[0] - a[0], b[1] - a[1], c[0] - a[0], c[1] - a[1]);
}

void check_cells(Mesh &mesh) {
    mesh.cell_gain.assign(size_t(mesh.cols - 1) * size_t(mesh.rows - 1), 1.0f);
    for (int j = 0; j + 1 < mesh.rows; ++j) {
        for (int i = 0; i + 1 < mesh.cols; ++i) {
            const auto &d00 = mesh.dst[size_t(j) * size_t(mesh.cols) + size_t(i)];
            const auto &d10 = mesh.dst[size_t(j) * size_t(mesh.cols) + size_t(i + 1)];
            const auto &d01 = mesh.dst[size_t(j + 1) * size_t(mesh.cols) + size_t(i)];
            const auto &d11 = mesh.dst[size_t(j + 1) * size_t(mesh.cols) + size_t(i + 1)];
            double a1 = signed_area(d00, d10, d11);
            double a2 = signed_area(d00, d11, d01);
            if (a1 <= kEps || a2 <= kEps)
                refuse(4, "WARP_FOLD_INVERTED",
                       "target mesh cell is flipped or degenerate (non-positive Jacobian)",
                       {0.25 * (d00[0] + d10[0] + d01[0] + d11[0]),
                        0.25 * (d00[1] + d10[1] + d01[1] + d11[1])});
        }
    }
}

array<double, 2> unit(array<double, 2> v) {
    double n = hypot(v[0], v[1]);
    return n < kEps ? array<double, 2>{0.0, 0.0} : array<double, 2>{v[0] / n, v[1] / n};
}

// Catmull-Rom point on the centreline spline; `u` is in control-point index space.
array<double, 2> spline_point(const vector<array<double, 2>> &points, double u) {
    const int n = int(points.size());
    if (n == 1)
        return points[0];
    u = clamp(u, 0.0, double(n - 1));
    int i = min(n - 2, int(floor(u)));
    double t = u - double(i);
    auto at = [&](int idx) { return points[size_t(clamp(idx, 0, n - 1))]; };
    auto p0 = at(i - 1), p1 = at(i), p2 = at(i + 1), p3 = at(i + 2);
    double t2 = t * t, t3 = t2 * t;
    array<double, 2> out{};
    for (int c = 0; c < 2; ++c)
        out[size_t(c)] = 0.5 * (2.0 * p1[size_t(c)] + (-p0[size_t(c)] + p2[size_t(c)]) * t +
                                (2.0 * p0[size_t(c)] - 5.0 * p1[size_t(c)] + 4.0 * p2[size_t(c)] -
                                 p3[size_t(c)]) *
                                    t2 +
                                (-p0[size_t(c)] + 3.0 * p1[size_t(c)] - 3.0 * p2[size_t(c)] +
                                 p3[size_t(c)]) *
                                    t3);
    return out;
}

vector<array<double, 2>> resample(const vector<array<double, 2>> &points, int count) {
    vector<array<double, 2>> out;
    out.reserve(size_t(count));
    for (int k = 0; k < count; ++k) {
        double u = double(k) * double(points.size() - 1) / double(count - 1);
        out.push_back(spline_point(points, u));
    }
    return out;
}

vector<double> resample_widths(const vector<double> &widths, int count) {
    vector<double> out;
    out.reserve(size_t(count));
    if (widths.size() == 1) {
        out.assign(size_t(count), widths.front());
        return out;
    }
    for (int k = 0; k < count; ++k) {
        double pos = double(k) * double(widths.size() - 1) / double(count - 1);
        size_t i = size_t(floor(pos));
        double t = pos - double(i);
        if (i + 1 >= widths.size()) {
            out.push_back(widths.back());
            continue;
        }
        out.push_back(widths[i] * (1.0 - t) + widths[i + 1] * t);
    }
    return out;
}

void ribbon_side(const vector<array<double, 2>> &center, const vector<double> &widths,
                 vector<array<double, 2>> &out, int cols, int rows) {
    out.resize(size_t(cols) * size_t(rows));
    for (int i = 0; i < cols; ++i) {
        array<double, 2> prev = center[size_t(max(0, i - 1))];
        array<double, 2> next = center[size_t(min(cols - 1, i + 1))];
        auto tangent = unit({next[0] - prev[0], next[1] - prev[1]});
        array<double, 2> normal{-tangent[1], tangent[0]};
        double half = widths[size_t(i)] * 0.5;
        for (int j = 0; j < rows; ++j) {
            double t = rows == 1 ? 0.0 : double(j) / double(rows - 1) * 2.0 - 1.0;
            out[size_t(j) * size_t(cols) + size_t(i)] = {
                center[size_t(i)][0] + normal[0] * half * t,
                center[size_t(i)][1] + normal[1] * half * t};
        }
    }
}

inline double catmull_rom(double t) {
    double at = fabs(t);
    if (at < 1.0)
        return 1.5 * at * at * at - 2.5 * at * at + 1.0;
    if (at < 2.0)
        return -0.5 * at * at * at + 2.5 * at * at - 4.0 * at + 2.0;
    return 0.0;
}

struct Tap {
    bool ok = false;
    double premul[3] = {0.0, 0.0, 0.0};
    double a = 0.0;
};

// Catmull-Rom bicubic tap over premultiplied linear RGBA; every one of the 16 source pixels is
// checked against `blocked_read` before it is read.
Tap bicubic(const Raster &src, double sx, double sy, const vector<uint8_t> &blocked_read,
            const vector<uint8_t> &sensitive, int canvas_w, int canvas_h) {
    Tap tap;
    int x0 = int(floor(sx)), y0 = int(floor(sy));
    double fx = sx - double(x0), fy = sy - double(y0);
    if (x0 - 1 < 0 || y0 - 1 < 0 || x0 + 2 >= canvas_w || y0 + 2 >= canvas_h)
        return tap;
    for (int j = -1; j <= 2; ++j) {
        for (int i = -1; i <= 2; ++i) {
            int nx = x0 + i, ny = y0 + j;
            size_t idx = size_t(ny) * size_t(canvas_w) + size_t(nx);
            if (!blocked_read.empty() && blocked_read[idx])
                refuse(3, "FORBIDDEN_SAMPLE",
                       "mesh_warp bicubic tap entered a blocked_read pixel",
                       {double(nx), double(ny)});
            if (!sensitive.empty() && sensitive[idx])
                refuse(3, "FORBIDDEN_SAMPLE",
                       "mesh_warp bicubic tap entered the sensitive region",
                       {double(nx), double(ny)});
        }
    }
    for (int j = -1; j <= 2; ++j) {
        for (int i = -1; i <= 2; ++i) {
            double wgt = catmull_rom(double(i) - fx) * catmull_rom(double(j) - fy);
            if (wgt == 0.0)
                continue;
            Pixel px = src.pixel(x0 + i, y0 + j); // already premultiplied linear
            tap.premul[0] += wgt * double(px.r);
            tap.premul[1] += wgt * double(px.g);
            tap.premul[2] += wgt * double(px.b);
            tap.a += wgt * double(px.a);
        }
    }
    tap.a = clamp(tap.a, 0.0, 1.0);
    for (double &v : tap.premul)
        v = clamp(v, 0.0, tap.a);
    tap.ok = true;
    return tap;
}

inline Sample quantize(Pixel p, const Raster &ref, uint16_t alpha, bool keep_alpha) {
    Sample s = studio::encode(p, ref.linear);
    if (ref.depth == 8) {
        for (int k = 0; k < 4; ++k)
            s[k] = uint16_t(((unsigned(s[k]) + 128u) / 257u) * 257u);
    }
    if (keep_alpha)
        s[3] = alpha;
    return s;
}

// Fast 2-pass Chamfer inward distance transform over an ROI-local binary mask (`rw x rh`).
// Returns 0 outside `mask` and smooth Euclidean-like pixel distance inside `mask` (1 at edge).
vector<float> inward_distance(const vector<uint8_t> &mask, int rw, int rh) {
    constexpr float kInf = 1e6f;
    constexpr float kDiag = 1.41421356f;
    vector<float> dist(size_t(rw) * size_t(rh), 0.0f);
    for (int y = 0; y < rh; ++y) {
        for (int x = 0; x < rw; ++x) {
            size_t i = size_t(y) * size_t(rw) + size_t(x);
            if (!mask[i]) {
                dist[i] = 0.0f;
                continue;
            }
            if (x == 0 || y == 0 || x == rw - 1 || y == rh - 1) {
                dist[i] = 1.0f;
            } else {
                dist[i] = kInf;
            }
        }
    }
    // Forward pass
    for (int y = 0; y < rh; ++y) {
        for (int x = 0; x < rw; ++x) {
            size_t i = size_t(y) * size_t(rw) + size_t(x);
            if (!mask[i])
                continue;
            float d = dist[i];
            if (x > 0)
                d = min(d, dist[i - 1] + 1.0f);
            if (y > 0)
                d = min(d, dist[i - size_t(rw)] + 1.0f);
            if (x > 0 && y > 0)
                d = min(d, dist[i - size_t(rw) - 1] + kDiag);
            if (x + 1 < rw && y > 0)
                d = min(d, dist[i - size_t(rw) + 1] + kDiag);
            dist[i] = d;
        }
    }
    // Backward pass
    for (int y = rh - 1; y >= 0; --y) {
        for (int x = rw - 1; x >= 0; --x) {
            size_t i = size_t(y) * size_t(rw) + size_t(x);
            if (!mask[i])
                continue;
            float d = dist[i];
            if (x + 1 < rw)
                d = min(d, dist[i + 1] + 1.0f);
            if (y + 1 < rh)
                d = min(d, dist[i + size_t(rw)] + 1.0f);
            if (x + 1 < rw && y + 1 < rh)
                d = min(d, dist[i + size_t(rw) + 1] + kDiag);
            if (x > 0 && y + 1 < rh)
                d = min(d, dist[i + size_t(rw) - 1] + kDiag);
            dist[i] = d;
        }
    }
    return dist;
}

} // namespace

WarpMetrics measure_mesh(const Mesh &mesh) {
    WarpMetrics out;
    if (mesh.cols < 2 || mesh.rows < 2 ||
        mesh.src.size() != size_t(mesh.cols) * size_t(mesh.rows) ||
        mesh.dst.size() != mesh.src.size())
        return out;
    auto eval_tri = [&](array<double, 2> s0, array<double, 2> s1, array<double, 2> s2,
                        array<double, 2> d0, array<double, 2> d1, array<double, 2> d2) {
        double su0 = s1[0] - s0[0], sv0 = s2[0] - s0[0];
        double su1 = s1[1] - s0[1], sv1 = s2[1] - s0[1];
        double sdet = su0 * sv1 - sv0 * su1;
        if (fabs(sdet) < 1e-6)
            return;
        double du0 = d1[0] - d0[0], dv0 = d2[0] - d0[0];
        double du1 = d1[1] - d0[1], dv1 = d2[1] - d0[1];
        // J = D * S^{-1}
        double inv = 1.0 / sdet;
        double a = (du0 * sv1 - dv0 * su1) * inv;
        double b = (-du0 * sv0 + dv0 * su0) * inv;
        double c = (du1 * sv1 - dv1 * su1) * inv;
        double d = (-du1 * sv0 + dv1 * su0) * inv;
        double det = a * d - b * c;
        double tr = a * a + b * b + c * c + d * d;
        double disc = sqrt(max(0.0, tr * tr - 4.0 * det * det));
        double s1v = sqrt(max(0.0, 0.5 * (tr + disc)));
        double s2v = sqrt(max(0.0, 0.5 * (tr - disc)));
        double stretch = max(s1v, s2v > 1e-6 ? 1.0 / s2v : 1e6);
        if (!out.valid) {
            out.valid = true;
            out.max_stretch = stretch;
            out.min_ratio = s2v;
            out.min_jacobian = det;
            out.at_x = int(lround((d0[0] + d1[0] + d2[0]) / 3.0));
            out.at_y = int(lround((d0[1] + d1[1] + d2[1]) / 3.0));
        } else {
            if (stretch > out.max_stretch) {
                out.max_stretch = stretch;
                out.at_x = int(lround((d0[0] + d1[0] + d2[0]) / 3.0));
                out.at_y = int(lround((d0[1] + d1[1] + d2[1]) / 3.0));
            }
            out.min_ratio = min(out.min_ratio, s2v);
            out.min_jacobian = min(out.min_jacobian, det);
        }
        ++out.cells;
    };
    for (int j = 0; j + 1 < mesh.rows; ++j) {
        for (int i = 0; i + 1 < mesh.cols; ++i) {
            size_t i00 = size_t(j) * size_t(mesh.cols) + size_t(i);
            size_t i10 = i00 + 1;
            size_t i01 = i00 + size_t(mesh.cols);
            size_t i11 = i01 + 1;
            eval_tri(mesh.src[i00], mesh.src[i10], mesh.src[i11],
                     mesh.dst[i00], mesh.dst[i10], mesh.dst[i11]);
            eval_tri(mesh.src[i00], mesh.src[i11], mesh.src[i01],
                     mesh.dst[i00], mesh.dst[i11], mesh.dst[i01]);
        }
    }
    return out;
}

Mesh build_grid(const GridGuide &guide) {
    if (guide.cols < 2 || guide.rows < 2 || guide.cols > 64 || guide.rows > 64)
        refuse(2, "INVALID_INPUT", "mesh_warp grid requires cols and rows in 2..64");
    const size_t need = size_t(guide.cols) * size_t(guide.rows);
    if (guide.src.size() != need || guide.dst.size() != need)
        refuse(2, "INVALID_INPUT",
               "mesh_warp grid requires exactly cols*rows (" + to_string(need) +
                   ") srcPoints and dstPoints");
    Mesh mesh;
    mesh.cols = guide.cols;
    mesh.rows = guide.rows;
    mesh.src = guide.src;
    mesh.dst = guide.dst;
    check_cells(mesh);
    if (guide.foreshorten_shade > 0.0) {
        for (int j = 0; j + 1 < mesh.rows; ++j)
            for (int i = 0; i + 1 < mesh.cols; ++i) {
                size_t c = size_t(j) * size_t(mesh.cols - 1) + size_t(i);
                auto s00 = mesh.src[size_t(j) * size_t(mesh.cols) + size_t(i)];
                auto s10 = mesh.src[size_t(j) * size_t(mesh.cols) + size_t(i + 1)];
                auto s01 = mesh.src[size_t(j + 1) * size_t(mesh.cols) + size_t(i)];
                auto s11 = mesh.src[size_t(j + 1) * size_t(mesh.cols) + size_t(i + 1)];
                double src_area = fabs(signed_area(s00, s10, s11)) + fabs(signed_area(s00, s11, s01));
                auto d00 = mesh.dst[size_t(j) * size_t(mesh.cols) + size_t(i)];
                auto d10 = mesh.dst[size_t(j) * size_t(mesh.cols) + size_t(i + 1)];
                auto d01 = mesh.dst[size_t(j + 1) * size_t(mesh.cols) + size_t(i)];
                auto d11 = mesh.dst[size_t(j + 1) * size_t(mesh.cols) + size_t(i + 1)];
                double dst_area = fabs(signed_area(d00, d10, d11)) + fabs(signed_area(d00, d11, d01));
                double ratio = src_area > kEps ? dst_area / src_area : 1.0;
                double compression = clamp(1.0 - ratio, 0.0, 1.0);
                mesh.cell_gain[c] = float(1.0 - clamp(guide.foreshorten_shade, 0.0, 1.0) * compression);
            }
    }
    return mesh;
}

Mesh build_ribbon(const RibbonGuide &guide) {
    if (guide.src_center.size() < 2 || guide.dst_center.size() < 2)
        refuse(2, "INVALID_INPUT", "mesh_warp ribbon requires at least two centreline points");
    if (guide.nu < 2 || guide.nu > 256 || guide.nv < 2 || guide.nv > 64)
        refuse(2, "INVALID_INPUT", "mesh_warp ribbon requires nu 2..256 and nv 2..64");
    Mesh mesh;
    mesh.cols = guide.nu;
    mesh.rows = guide.nv;
    auto src_center = resample(guide.src_center, guide.nu);
    auto dst_center = resample(guide.dst_center, guide.nu);
    vector<double> src_widths = guide.src_widths.empty()
                                    ? vector<double>(guide.src_center.size(), 8.0)
                                    : guide.src_widths;
    vector<double> dst_widths = guide.dst_widths.empty()
                                    ? vector<double>(guide.dst_center.size(), 8.0)
                                    : guide.dst_widths;
    ribbon_side(src_center, resample_widths(src_widths, guide.nu), mesh.src, guide.nu, guide.nv);
    ribbon_side(dst_center, resample_widths(dst_widths, guide.nu), mesh.dst, guide.nu, guide.nv);
    check_cells(mesh);
    if (guide.foreshorten_shade > 0.0) {
        const double shade = clamp(guide.foreshorten_shade, 0.0, 1.0);
        for (int i = 0; i + 1 < guide.nu; ++i) {
            double ds = hypot(src_center[size_t(i + 1)][0] - src_center[size_t(i)][0],
                              src_center[size_t(i + 1)][1] - src_center[size_t(i)][1]);
            double dd = hypot(dst_center[size_t(i + 1)][0] - dst_center[size_t(i)][0],
                              dst_center[size_t(i + 1)][1] - dst_center[size_t(i)][1]);
            double ratio = ds > kEps ? dd / ds : 1.0;
            float col_gain = float(1.0 - shade * clamp(1.0 - ratio, 0.0, 1.0));
            for (int j = 0; j + 1 < guide.nv; ++j)
                mesh.cell_gain[size_t(j) * size_t(mesh.cols - 1) + size_t(i)] = col_gain;
        }
    }
    return mesh;
}

namespace {
// Compactly-supported C2 Wendland radial basis function on [0, 1].
inline double wendland_c2(double r) {
    if (r >= 1.0)
        return 0.0;
    double t = 1.0 - r;
    double t2 = t * t;
    return t2 * t2 * (4.0 * r + 1.0);
}
// C2 quintic smoothstep on [0, 1].
inline double quintic(double t) {
    t = clamp(t, 0.0, 1.0);
    return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
}
} // namespace

Mesh build_handles(const HandleGuide &guide) {
    if (guide.bounds.w < 2 || guide.bounds.h < 2)
        refuse(2, "INVALID_INPUT", "mesh_warp handles requires valid bounds (w >= 2, h >= 2)");
    if (guide.handles.empty())
        refuse(2, "INVALID_INPUT", "mesh_warp handles requires at least one handle");
    const int cols = clamp(guide.cols, 4, 96);
    const int rows = clamp(guide.rows, 4, 96);
    const double bx = double(guide.bounds.x);
    const double by = double(guide.bounds.y);
    const double bw = double(guide.bounds.w);
    const double bh = double(guide.bounds.h);
    const double default_pin_r = max(8.0, 0.12 * hypot(bw, bh));
    const double border = clamp(0.15 * min(bw, bh), 2.0, 24.0);

    for (const auto &h : guide.handles) {
        if (!isfinite(h.at[0]) || !isfinite(h.at[1]) || !isfinite(h.delta[0]) ||
            !isfinite(h.delta[1]) || !isfinite(h.radius) || h.radius <= 1.0 ||
            (h.strength.has_value() && !isfinite(*h.strength)))
            refuse(2, "INVALID_INPUT", "mesh_warp handle has invalid coordinates or radius <= 1");
        if (h.mode != "push" && h.mode != "expand")
            refuse(2, "INVALID_INPUT", "mesh_warp handle mode must be push or expand");
    }

    Mesh mesh;
    mesh.cols = cols;
    mesh.rows = rows;
    mesh.src.resize(size_t(cols) * size_t(rows));
    mesh.dst.resize(size_t(cols) * size_t(rows));

    for (int j = 0; j < rows; ++j) {
        const double v = double(j) / double(rows - 1);
        const double y = by + v * bh;
        for (int i = 0; i < cols; ++i) {
            const double u = double(i) / double(cols - 1);
            const double x = bx + u * bw;
            const size_t idx = size_t(j) * size_t(cols) + size_t(i);
            mesh.src[idx] = {x, y};

            // C2 quintic boundary attenuation: exact 0 on outermost ring, smooth taper over border.
            if (i == 0 || j == 0 || i == cols - 1 || j == rows - 1) {
                mesh.dst[idx] = {x, y};
                continue;
            }
            const double b_att = quintic((x - bx) / border) *
                                 quintic(((bx + bw) - x) / border) *
                                 quintic((y - by) / border) *
                                 quintic(((by + bh) - y) / border);

            // Smooth pin attenuation: exact 0 at every pin center, C2-smooth to 1 at pin radius.
            double pin_att = b_att;
            for (const auto &pin : guide.pins) {
                double pr = pin.radius > 0.0 ? pin.radius : default_pin_r;
                double d = hypot(x - pin.at[0], y - pin.at[1]);
                if (d < pr)
                    pin_att *= (1.0 - wendland_c2(d / pr));
            }

            double dx = 0.0, dy = 0.0;
            if (pin_att > 1e-9) {
                for (const auto &h : guide.handles) {
                    double vx = x - h.at[0];
                    double vy = y - h.at[1];
                    double d = hypot(vx, vy);
                    if (d >= h.radius)
                        continue;
                    double r = d / h.radius;
                    double w = wendland_c2(r);
                    if (h.mode == "push") {
                        dx += h.delta[0] * w;
                        dy += h.delta[1] * w;
                    } else {
                        // Symmetric signed radial expand/pinch with strictly C2 profile r * wendland_c2(r):
                        // (v / d) * r * w(r) = (v / radius) * w(r), smooth across d == 0 and d == radius.
                        const double mag =
                            h.strength.has_value()
                                ? *h.strength
                                : ((fabs(h.delta[0]) >= fabs(h.delta[1])) ? h.delta[0] : h.delta[1]);
                        dx += (vx / h.radius) * mag * w;
                        dy += (vy / h.radius) * mag * w;
                    }
                }
                dx *= pin_att;
                dy *= pin_att;
            }
            mesh.dst[idx] = {x + dx, y + dy};
        }
    }
    check_cells(mesh);
    if (guide.foreshorten_shade > 0.0) {
        const double k = clamp(guide.foreshorten_shade, 0.0, 1.0);
        for (int j = 0; j + 1 < rows; ++j) {
            for (int i = 0; i + 1 < cols; ++i) {
                size_t i00 = size_t(j) * size_t(cols) + size_t(i);
                size_t i10 = i00 + 1, i01 = i00 + size_t(cols), i11 = i01 + 1;
                double sa = fabs(signed_area(mesh.src[i00], mesh.src[i10], mesh.src[i11])) +
                            fabs(signed_area(mesh.src[i00], mesh.src[i11], mesh.src[i01]));
                double da = fabs(signed_area(mesh.dst[i00], mesh.dst[i10], mesh.dst[i11])) +
                            fabs(signed_area(mesh.dst[i00], mesh.dst[i11], mesh.dst[i01]));
                double ratio = (sa > kEps) ? da / sa : 1.0;
                double compression = clamp(1.0 - ratio, 0.0, 1.0);
                mesh.cell_gain[size_t(j) * size_t(cols - 1) + size_t(i)] =
                    float(1.0 - k * compression);
            }
        }
    }
    return mesh;
}

void apply_mesh(const Mesh &mesh, const Raster &source, Raster &cur,
                const vector<uint8_t> &write_mask, const vector<uint8_t> &protect_mask,
                const vector<uint8_t> &blocked_read, studio::Rect region,
                const ApplyOptions &options, vector<float> *written) {
    const int w = cur.w, h = cur.h;
    studio::Rect clip = region.intersect(cur.bounds());
    if (clip.w <= 0 || clip.h <= 0)
        return;

    // Strictly ROI-local buffers (`clip.w * clip.h`) so 4K canvases do not allocate 300+ MiB.
    const size_t clip_n = size_t(clip.w) * size_t(clip.h);
    vector<Pixel> sampled(clip_n, Pixel{});
    vector<float> cell_gains(clip_n, 1.0f);
    vector<float> sampled_alpha(clip_n, 0.0f);
    vector<uint8_t> staged_mask(clip_n, 0);

    double sampled_luma_sum = 0.0;
    size_t sampled_luma_cnt = 0;

    for (int j = 0; j + 1 < mesh.rows; ++j) {
        for (int i = 0; i + 1 < mesh.cols; ++i) {
            const auto &d00 = mesh.dst[size_t(j) * size_t(mesh.cols) + size_t(i)];
            const auto &d10 = mesh.dst[size_t(j) * size_t(mesh.cols) + size_t(i + 1)];
            const auto &d01 = mesh.dst[size_t(j + 1) * size_t(mesh.cols) + size_t(i)];
            const auto &d11 = mesh.dst[size_t(j + 1) * size_t(mesh.cols) + size_t(i + 1)];
            const auto &s00 = mesh.src[size_t(j) * size_t(mesh.cols) + size_t(i)];
            const auto &s10 = mesh.src[size_t(j) * size_t(mesh.cols) + size_t(i + 1)];
            const auto &s01 = mesh.src[size_t(j + 1) * size_t(mesh.cols) + size_t(i)];
            const auto &s11 = mesh.src[size_t(j + 1) * size_t(mesh.cols) + size_t(i + 1)];
            float cgain = mesh.cell_gain.empty()
                              ? 1.0f
                              : mesh.cell_gain[size_t(j) * size_t(mesh.cols - 1) + size_t(i)];
            double bx0 = min(min(d00[0], d10[0]), min(d01[0], d11[0]));
            double bx1 = max(max(d00[0], d10[0]), max(d01[0], d11[0]));
            double by0 = min(min(d00[1], d10[1]), min(d01[1], d11[1]));
            double by1 = max(max(d00[1], d10[1]), max(d01[1], d11[1]));
            int x0 = max(clip.x, int(floor(bx0)) - 1);
            int x1 = min(clip.x + clip.w - 1, int(ceil(bx1)) + 1);
            int y0 = max(clip.y, int(floor(by0)) - 1);
            int y1 = min(clip.y + clip.h - 1, int(ceil(by1)) + 1);
            if (x1 < x0 || y1 < y0)
                continue;
            for (int y = y0; y <= y1; ++y) {
                for (int x = x0; x <= x1; ++x) {
                    const size_t li = size_t(y - clip.y) * size_t(clip.w) + size_t(x - clip.x);
                    if (staged_mask[li])
                        continue;
                    const size_t idx = size_t(y) * size_t(w) + size_t(x);
                    if (!write_mask.empty() && !write_mask[idx])
                        continue;
                    if (!protect_mask.empty() && protect_mask[idx])
                        continue;
                    double px = double(x) + 0.5, py = double(y) + 0.5;
                    bool inside = false;
                    double sx = 0.0, sy = 0.0;
                    for (int t = 0; t < 2 && !inside; ++t) {
                        const auto &ta = d00;
                        const auto &tb = t == 0 ? d10 : d11;
                        const auto &tc = t == 0 ? d11 : d01;
                        double area = signed_area(ta, tb, tc);
                        if (area <= kEps)
                            continue;
                        double w0 = signed_area({px, py}, tb, tc) / area;
                        double w1 = signed_area(ta, {px, py}, tc) / area;
                        double w2 = signed_area(ta, tb, {px, py}) / area;
                        if (w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6)
                            continue;
                        const auto &sa = s00;
                        const auto &sb = t == 0 ? s10 : s11;
                        const auto &sc = t == 0 ? s11 : s01;
                        sx = w0 * sa[0] + w1 * sb[0] + w2 * sc[0];
                        sy = w0 * sa[1] + w1 * sb[1] + w2 * sc[1];
                        inside = true;
                    }
                    if (!inside)
                        continue;
                    Tap tap = bicubic(source, sx - 0.5, sy - 0.5, blocked_read, {}, source.w, source.h);
                    if (!tap.ok || tap.a <= 1e-4)
                        continue;
                    Pixel p{float(tap.premul[0]), float(tap.premul[1]), float(tap.premul[2]),
                            float(tap.a)};
                    sampled[li] = p;
                    cell_gains[li] = cgain;
                    sampled_alpha[li] = float(tap.a);
                    staged_mask[li] = 1;
                    if (tap.a > 0.99) {
                        sampled_luma_sum += double(studio::luminance(p));
                        ++sampled_luma_cnt;
                    }
                }
            }
        }
    }

    // Match sampled mesh luma against the destination outer surround ring (pixels outside
    // staged_mask within a 12px border), avoiding dark-background bias from source bbox corners.
    double gain = 1.0;
    if (options.match_lighting && sampled_luma_cnt > 0 && !mesh.dst.empty()) {
        double min_x = mesh.dst[0][0], max_x = mesh.dst[0][0];
        double min_y = mesh.dst[0][1], max_y = mesh.dst[0][1];
        for (const auto &p : mesh.dst) {
            min_x = min(min_x, p[0]);
            max_x = max(max_x, p[0]);
            min_y = min(min_y, p[1]);
            max_y = max(max_y, p[1]);
        }
        const int pad = 12;
        const int rx0 = max(0, int(floor(min_x)) - pad);
        const int ry0 = max(0, int(floor(min_y)) - pad);
        const int rx1 = min(w - 1, int(ceil(max_x)) + pad);
        const int ry1 = min(h - 1, int(ceil(max_y)) + pad);
        double ring_sum = 0.0;
        size_t ring_cnt = 0;
        for (int y = ry0; y <= ry1; ++y) {
            for (int x = rx0; x <= rx1; ++x) {
                if (x >= clip.x && x < clip.x + clip.w && y >= clip.y && y < clip.y + clip.h) {
                    if (staged_mask[size_t(y - clip.y) * size_t(clip.w) + size_t(x - clip.x)])
                        continue;
                }
                const size_t idx = size_t(y) * size_t(w) + size_t(x);
                if (!blocked_read.empty() && blocked_read[idx])
                    continue;
                if (cur.data[idx][3] != 65535)
                    continue;
                ring_sum += double(studio::luminance(cur.pixel(x, y)));
                ++ring_cnt;
            }
        }
        double srg = sampled_luma_sum / double(sampled_luma_cnt);
        double tgt = ring_cnt ? ring_sum / double(ring_cnt) : 0.0;
        if (srg > 1e-4 && tgt > 1e-4)
            gain = clamp(tgt / srg, 0.5, 2.0);
    }

    // Smooth inward feather ramp strictly inside `staged_mask` (0 at edge -> 1 inside over
    // `feather_px` pixels), avoiding the 50% step discontinuity of blurring across an unmasked rim.
    vector<float> local_cov(clip_n, 0.0f);
    vector<float> dist;
    if (options.feather_px > 0.05)
        dist = inward_distance(staged_mask, clip.w, clip.h);

    for (int y = 0; y < clip.h; ++y) {
        const int cy = clip.y + y;
        for (int x = 0; x < clip.w; ++x) {
            const size_t li = size_t(y) * size_t(clip.w) + size_t(x);
            if (!staged_mask[li])
                continue;
            float ramp = 1.0f;
            if (!dist.empty()) {
                double t = clamp((double(dist[li]) - 0.5) / options.feather_px, 0.0, 1.0);
                ramp = float(t * t * (3.0 - 2.0 * t));
            }
            float wgt = clamp(sampled_alpha[li] * ramp, 0.0f, 1.0f);
            local_cov[li] = wgt;
            if (wgt <= 0.0005f)
                continue;
            const int cx = clip.x + x;
            const size_t idx = size_t(cy) * size_t(w) + size_t(cx);
            Pixel base = cur.pixel(cx, cy);
            Pixel sp = sampled[li];
            double shade = double(cell_gains[li]) * gain;
            Pixel shaped{float(clamp(double(sp.r) * shade, 0.0, double(sp.a))),
                         float(clamp(double(sp.g) * shade, 0.0, double(sp.a))),
                         float(clamp(double(sp.b) * shade, 0.0, double(sp.a))), sp.a};
            // Scale shaped premultiplied colour by feather ramp and composite over base.
            Pixel premul{shaped.r * ramp, shaped.g * ramp, shaped.b * ramp, wgt};
            Pixel out{(1.0f - wgt) * base.r + premul.r, (1.0f - wgt) * base.g + premul.g,
                      (1.0f - wgt) * base.b + premul.b,
                      options.lock_alpha ? base.a : wgt + base.a * (1.0f - wgt)};
            uint16_t keep = cur.data[idx][3];
            cur.data[idx] = quantize(out, cur, keep, options.lock_alpha);
        }
    }

    if (written) {
        written->assign(size_t(w) * size_t(h), 0.0f);
        for (int y = 0; y < clip.h; ++y)
            for (int x = 0; x < clip.w; ++x)
                (*written)[size_t(clip.y + y) * size_t(w) + size_t(clip.x + x)] =
                    local_cov[size_t(y) * size_t(clip.w) + size_t(x)];
    }
}

} // namespace pw::direct::warp
