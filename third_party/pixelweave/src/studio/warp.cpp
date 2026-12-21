#include "warp.hpp"
#include "parallel.hpp"
#include <numbers>
#include <stdexcept>

namespace pw::studio {
using namespace std;
namespace {
struct Vertex {
    double x, y;
};
struct Line {
    double x, y, k;
    double at(Vertex p) const { return p.x * x + p.y * y + k; }
    Line minus(Line q, double i) const { return {x - i * q.x, y - i * q.y, k - i * q.k}; }
    Line opposite() const { return {-x, -y, -k}; }
};
// Work in the local unit square of one destination pixel. Clipping that
// square against a projected source cell measures area in the right space,
// even under perspective. Never interpolate straight colors through alpha.
struct Polygon {
    Vertex points[12];
    int n = 0;
    void add(Vertex p) {
        if (n >= 12)
            throw runtime_error("unstable footprint clipping");
        points[n++] = p;
    }
    Polygon clip(Line line) const {
        Polygon result;
        if (!n)
            return result;
        Vertex a = points[n - 1];
        double u = line.at(a);
        for (int i = 0; i < n; ++i) {
            Vertex b = points[i];
            double v = line.at(b);
            if ((u < 0 && v > 0) || (u > 0 && v < 0)) {
                double t = u / (u - v);
                result.add({a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t});
            }
            if (v >= 0)
                result.add(b);
            u = v;
            a = b;
        }
        return result;
    }
    double area() const {
        if (n < 3)
            return 0;
        Vertex a = points[n - 1];
        double z = 0;
        for (int i = 0; i < n; ++i) {
            Vertex b = points[i];
            z += a.x * b.y - a.y * b.x;
            a = b;
        }
        return .5 * abs(z);
    }
    // A linear fractional coordinate takes its extrema at vertices when
    // its denominator is positive everywhere in this convex polygon.
    pair<int, int> span(Line coord, Line q, int length) const {
        double lo = length, hi = 0;
        for (int i = 0; i < n; ++i) {
            double d = q.at(points[i]);
            if (d <= 0)
                throw invalid_argument("singular projection");
            double s = coord.at(points[i]) / d;
            lo = min(lo, s);
            hi = max(hi, s);
        }
        return {int(floor(max(0., lo))), int(ceil(min(double(length), hi)))};
    }
};
struct Sum {
    double r, g, b, a;
    template <class P> void add(P p, double w) {
        r += p.r * w;
        g += p.g * w;
        b += p.b * w;
        a += p.a * w;
    }
    Pixel result() const { return {float(r), float(g), float(b), float(a)}; }
};
// When a very thin image is projected across thousands of pixels, the
// same row can intersect all of them. Between two vertices of a clipped
// row, the line U-iQ=0 cuts two fixed edges of the destination square.
// Its intercepts have denominators Ux-iQx or Uy-iQy. Hence the swept
// area is a quadratic divided by D(i), the product of these two terms.
// Differencing consecutive areas gives another quadratic, this time over
// D(i)D(i+1). Store its three color moments in local block coordinates.
struct Strips {
    static constexpr int block = 32;
    struct Moments {
        Sum zero, first, second;
    };
    int stride;
    Point u, q;
    unique_ptr<Moments[]> sums;
    Strips(int width, int height, Point du, Point dq)
        : stride(width / block), u(du), q(dq),
          sums(make_unique_for_overwrite<Moments[]>(stride * height)) {
        for (int k = 0; k < 2; ++k) {
            double scale = max(abs(u[k]), abs(u[k] - width * q[k]));
            if (scale == 0)
                u[k] = 1; // the axis is parallel to every cut
            else {
                u[k] /= scale;
                q[k] /= scale;
            }
        }
    }
    double denominator(int i) const { return (u[0] - i * q[0]) * (u[1] - i * q[1]); }
    // Do not form ill-conditioned moments in a block containing a pole.
    bool regular(int lo, int hi) const {
        for (int k = 0; k < 2; ++k) {
            double a = u[k] - lo * q[k], b = u[k] - hi * q[k];
            if (a * b <= 0 || min(abs(a), abs(b)) < .025 * max(abs(a), abs(b)))
                return false;
        }
        return true;
    }
    template <class Get> void prepare(int j, Get get) {
        for (int b = 0; b < stride; ++b) {
            if (!regular(b * block, (b + 1) * block))
                continue;
            Moments m{};
            for (int k = 0; k < block; ++k) {
                int i = b * block + k;
                auto p = get(i);
                double t = double(k) / block, w = 1 / (denominator(i) * denominator(i + 1));
                m.zero.add(p, w);
                m.first.add(p, w * t);
                m.second.add(p, w * t * t);
            }
            sums[j * stride + b] = m;
        }
    }
    static bool across(const Polygon &row, Line line) {
        int n = 0;
        for (int i = 0; i < row.n; ++i) {
            Vertex a = row.points[i], b = row.points[(i + 1) % row.n];
            if ((line.at(a) < 0) == (line.at(b) < 0))
                continue;
            if (!((a.x == b.x && (a.x == 0 || a.x == 1)) || (a.y == b.y && (a.y == 0 || a.y == 1))))
                return false;
            ++n;
        }
        return n == 2;
    }
    template <class Clip, class Exact>
    void integrate(Sum &sum, int j, int lo, int hi, Clip clip, Exact exact) const {
        int first = (lo + block - 1) / block, last = hi / block;
        if (first >= last) {
            exact(lo, hi);
            return;
        }
        int x = first * block, y = last * block;
        // Subdivide around a vanishing line, including one on an unused axis.
        if (!regular(x, y)) {
            if (last - first == 1) {
                exact(lo, hi);
                return;
            }
            int mid = (first + last) / 2 * block;
            integrate(sum, j, lo, mid, clip, exact);
            integrate(sum, j, mid, hi, clip, exact);
            return;
        }
        exact(lo, x);
        exact(y, hi);
        // t=(i-x)/(y-x). D(t)=d0+d1*t+d2*t^2. The swept area is
        // (a*t+b*t^2)/D(t), fixed by the midpoint and endpoint areas.
        int mid = (x + y) / 2;
        double d0 = denominator(x), dm = denominator(mid), dy = denominator(y);
        double d2 = 2 * (dy + d0 - 2 * dm), d1 = dy - d0 - d2;
        double end = clip(x, y).area() * dy;
        double a = 4 * clip(x, mid).area() * dm - end, b = end - a;
        double delta = 1. / (y - x), step = block * delta;
        double c2 = (b * d1 - a * d2) * delta;
        double c1 = 2 * b * d0 * delta + c2 * delta;
        double c0 = (a + b * delta) * d0 * delta;
        for (int k = first; k < last; ++k) {
            double t = (k - first) * step;
            auto &m = sums[j * stride + k];
            sum.add(m.zero, c0 + t * (c1 + t * c2));
            sum.add(m.first, step * (c1 + 2 * t * c2));
            sum.add(m.second, step * step * c2);
        }
    }
};
} // namespace

// For large reductions store one integral per short run, along the more
// compressed source axis. Even if the entire layer lands on a single output
// pixel the expensive conversion to linear light can use all workers.
struct Reduction {
    static constexpr int block = 16;
    bool vertical;
    int width, height, stride;
    double g, h, jacobian;
    unique_ptr<Sum[]> blocks;
    optional<Strips> strips;

    Pixel get(const Sampler &s, int i, int j) const {
        return vertical ? s.texel(j, i) : s.texel(i, j);
    }
    // The forward homography has denominator 1+g*u+h*v. Split a projected
    // rectangle along a diagonal. Each triangle scales by the determinant
    // divided by the three homogeneous denominators at its vertices.
    double area(int i, int j, int count) const {
        double lo = 1 + g * i + h * j, dx = g * count, hi = lo + dx + h;
        return jacobian * count * .5 * (lo + hi) / (lo * (lo + dx) * (lo + h) * hi);
    }
    Reduction(const Sampler &s, unsigned jobs, bool flip, Point denominator, double jac,
              bool stretched = false, Point u = {}, Point q = {})
        : vertical(flip), width(flip ? s.op.layer->h : s.op.layer->w),
          height(flip ? s.op.layer->w : s.op.layer->h), stride(width / block), g(denominator[flip]),
          h(denominator[!flip]), jacobian(jac),
          blocks(make_unique_for_overwrite<Sum[]>(stride * height)) {
        if (stretched)
            strips.emplace(width, height, u, q);
        parallel_for(height, jobs, [&](int j) {
            if (strips)
                strips->prepare(j, [&](int i) { return get(s, i, j); });
            for (int b = 0; b < stride; ++b) {
                Sum sum{};
                for (int i = b * block; i < (b + 1) * block; ++i)
                    sum.add(get(s, i, j), g == 0 ? 1. : area(i, j, 1));
                blocks[j * stride + b] = sum;
            }
        });
    }

    // Work between consecutive vertices of the clipped row. The two edges
    // crossing such an interval cannot change there.
    void row_sum(Sum &sum, const Sampler &s, const Polygon &row, Line u, Line q, int j, int left,
                 int right) const {
        auto clip = [&](int i, int end) {
            return row.clip(u.minus(q, i)).clip(u.minus(q, end).opposite());
        };
        auto pixels = [&](int lo, int hi) {
            for (int i = lo; i < hi; ++i)
                sum.add(get(s, i, j), clip(i, i + 1).area());
        };
        auto interval = [&](int lo, int hi) {
            int first = (lo + block - 1) / block, last = hi / block;
            if (first >= last) {
                pixels(lo, hi);
                return;
            }
            double full = area(lo, j, hi - lo);
            double clipped = clip(lo, hi).area();
            if (abs(clipped - full) > 1e-10 * full) {
                if (strips && strips->across(row, u.minus(q, (lo + hi) * .5)))
                    strips->integrate(sum, j, lo, hi, clip, pixels);
                else
                    pixels(lo, hi);
                return;
            }
            // All source cells lie inside the pixel. Blocks with varying
            // perspective weights already include their projected areas.
            double factor = g == 0 ? full / (hi - lo) : 1.;
            auto edge = [&](int i) { sum.add(get(s, i, j), g == 0 ? factor : area(i, j, 1)); };
            for (int i = lo; i < first * block; ++i)
                edge(i);
            for (int b = first; b < last; ++b)
                sum.add(blocks[j * stride + b], factor);
            for (int i = last * block; i < hi; ++i)
                edge(i);
        };
        if (right - left < block) {
            pixels(left, right);
            return;
        }
        array<int, 12> cuts;
        int n = 0;
        for (int i = 0; i < row.n; ++i) {
            auto p = row.points[i];
            int cut = int(clamp(u.at(p) / q.at(p), double(left), double(right)));
            if (cut < right) {
                int k = n++;
                while (k && cut < cuts[k - 1]) {
                    cuts[k] = cuts[k - 1];
                    --k;
                }
                cuts[k] = cut;
            }
        }
        for (int k = 0; k < n; ++k) {
            int end = cuts[k];
            if (end >= left) {
                interval(left, end);
                pixels(end, end + 1);
                left = end + 1;
            }
        }
        interval(left, right);
    }
};
namespace {
Pixel integrate(const Sampler &sampler, Line u, Line v, Line q, const Reduction *reduction) {
    const auto &im = *sampler.op.layer;
    Polygon pixel{{{0, 0}, {1, 0}, {1, 1}, {0, 1}}, 4};
    // Clip against the four edges before dividing by q. These half-spaces
    // restrict us to the visible side even if a pixel crosses the horizon.
    for (auto edge : {u, v, u.minus(q, im.w).opposite(), v.minus(q, im.h).opposite()}) {
        if (edge.k + min(0., edge.x) + min(0., edge.y) >= 0)
            continue;
        if (edge.k + max(0., edge.x) + max(0., edge.y) <= 0)
            return {};
        pixel = pixel.clip(edge);
        if (pixel.n < 3)
            return {};
    }
    if (reduction && reduction->vertical)
        swap(u, v);
    int width = reduction ? reduction->width : im.w;
    int height = reduction ? reduction->height : im.h;
    auto [top, bottom] = pixel.span(v, q, height);
    Sum sum{};
    for (int j = top; j < bottom; ++j) {
        auto row = pixel.clip(v.minus(q, j)).clip(v.minus(q, j + 1).opposite());
        auto [left, right] = row.span(u, q, width);
        if (reduction) {
            if (left < right)
                reduction->row_sum(sum, sampler, row, u, q, j, left, right);
            continue;
        }
        for (int i = left; i < right; ++i) {
            auto cell = row.clip(u.minus(q, i)).clip(u.minus(q, i + 1).opposite());
            double w = cell.area();
            if (w)
                sum.add(sampler.texel(i, j), w);
        }
    }
    return sum.result();
}
Point sub(Point p, Point q) { return {p[0] - q[0], p[1] - q[1]}; }
double cross(Point a, Point b) { return a[0] * b[1] - a[1] * b[0]; }
} // namespace

void validate(const Quad &from, const Quad &to) {
    auto edge = [](const Quad &q, int i) { return sub(q[(i + 1) % 4], q[i % 4]); };
    double sign = copysign(1., cross(edge(from, 0), edge(from, 1)));
    double limit = 1e-12;
    for (int i = 0; i < 4; ++i)
        for (auto a : {edge(from, i), edge(to, i)})
            limit = max(limit, 1e-12 * (a[0] * a[0] + a[1] * a[1]));
    // Each corner's signed turn is quadratic in time. Endpoints alone
    // cannot detect a fold between two legal keys (including a 180° flip).
    for (int i = 0; i < 4; ++i) {
        auto u = edge(from, i), v = edge(from, i + 1), w = edge(to, i), z = edge(to, i + 1);
        auto du = sub(w, u), dv = sub(z, v);
        double a = sign * cross(du, dv), b = sign * (cross(du, v) + cross(u, dv));
        double c = sign * cross(u, v), last = sign * cross(w, z);
        double lowest = min(c, last);
        if (a > 0 && b < 0 && -b < 2 * a) {
            double t = -b / (2 * a);
            lowest = min(lowest, (a * t + b) * t + c);
        }
        if (lowest <= limit)
            throw invalid_argument("quad must stay convex and nondegenerate between keys");
    }
}

Rect support(const Operation &o) {
    Quad points;
    if (o.quad) {
        points = *o.quad;
    } else {
        double halo = o.scale >= 1 && o.sampling == Operation::automatic ? .5 : 0;
        double angle = o.angle * numbers::pi / 180;
        double c = cos(angle) * o.scale, s = sin(angle) * o.scale;
        for (int i = 0; i < 4; ++i) {
            double u = i & 1 ? o.layer->w + halo : -halo, v = i & 2 ? o.layer->h + halo : -halo;
            points[i] = {o.x + c * u - s * v, o.y + s * u + c * v};
        }
    }
    double x = points[0][0], y = points[0][1], r = x, b = y;
    for (auto p : points) {
        x = min(x, p[0]);
        y = min(y, p[1]);
        r = max(r, p[0]);
        b = max(b, p[1]);
    }
    int l = int(floor(x)), t = int(floor(y));
    return {l, t, int(ceil(r)) - l, int(ceil(b)) - t};
}

Sampler::~Sampler() = default;
Sampler::Sampler(const Operation &o, unsigned jobs, ExtractionStats &stats)
    : op(o),
      cutout(o.extract.alpha ? foreground(*o.layer, o.extract, jobs, stats) : vector<Pixel>{}),
      c(cos(o.angle * numbers::pi / 180) / o.scale), s(sin(o.angle * numbers::pi / 180) / o.scale) {
    if (!o.layer)
        return;
    int w = o.layer->w, h = o.layer->h;
    if (!o.quad) {
        if (o.scale <= 1. / 64 && max(w, h) >= 64)
            reduction = make_unique<Reduction>(*this, jobs, w < 64, Point{}, o.scale * o.scale);
        return;
    }
    // Use the two edges from corner 0 as a local basis. Corner 2 fixes
    // the two remaining projective coefficients. The denominator at
    // corner 0 is 1, and convexity keeps it positive over the image.
    const auto &p = *o.quad;
    Point a = sub(p[1], p[0]), b = sub(p[3], p[0]), d = sub(p[2], p[0]);
    double det = cross(a, b);
    double opposite = cross(sub(p[2], p[1]), sub(p[3], p[1]));
    double m = opposite / cross(d, b), n = opposite / cross(a, d);
    Point x{b[1] / det, -b[0] / det}, y{-a[1] / det, a[0] / det};
    for (int k = 0; k < 2; ++k) {
        du[k] = m * x[k] * o.layer->w;
        dv[k] = n * y[k] * o.layer->h;
        dq[k] = (m - 1) * x[k] + (n - 1) * y[k];
    }
    // Include an oblique squeeze: a long diagonal edge can still have
    // many source columns per pixel in its normal direction.
    auto density = [&](int count, Point dir, double q0, double q1) {
        if (count < 64)
            return 0.;
        auto extent = [](Point v) { return abs(v[0]) + abs(v[1]); };
        Point far{dir[0] - count * dq[0], dir[1] - count * dq[1]};
        return max(q0 * extent(dir), q1 * extent(far));
    };
    double far = 1 / m + 1 / n - 1;
    double dx = density(w, du, max(1., 1 / n), max(1 / m, far));
    double dy = density(h, dv, max(1., 1 / m), max(1 / n, far));
    if (max(dx, dy) >= 64) {
        Point den{(1 / m - 1) / w, (1 / n - 1) / h};
        auto length = [](Point v) { return hypot(v[0], v[1]); };
        double sx = max(length(a), length(sub(p[2], p[3]))) / w;
        double sy = max(length(b), length(sub(p[2], p[1]))) / h;
        bool flip = dy >= 64 && (dx < 64 || (sx > 4 && sx > sy));
        reduction = make_unique<Reduction>(*this, jobs, flip, den, abs(det) / (m * n * w * h),
                                           (flip ? sx : sy) > 4, flip ? dv : du, dq);
    }
}
Pixel Sampler::operator()(int x, int y) const {
    auto &im = *op.layer;
    if (op.quad) {
        auto &p = (*op.quad)[0];
        double dx = x - p[0], dy = y - p[1];
        auto line = [&](Point d, double k) { return Line{d[0], d[1], d[0] * dx + d[1] * dy + k}; };
        return integrate(*this, line(du, 0), line(dv, 0), line(dq, 1), reduction.get());
    }
    double u = x + .5 - op.x, v = y + .5 - op.y;
    bool area_filter = op.scale < 1 || op.sampling == Operation::area;
    if (area_filter && op.angle == 0 && !reduction) {
        // Exact area integration for axis-aligned reductions; integrate
        // transparent black outside the original image's extent.
        double l = (x - op.x) / op.scale, t = (y - op.y) / op.scale;
        double r = l + 1 / op.scale, bottom = t + 1 / op.scale;
        if (l >= im.w || t >= im.h || r <= 0 || bottom <= 0)
            return {};
        array<double, 4> sum{};
        for (int j = max(0, int(floor(t))); j < min(im.h, int(ceil(bottom))); ++j)
            for (int i = max(0, int(floor(l))); i < min(im.w, int(ceil(r))); ++i) {
                auto p = texel(i, j);
                double w = (min(i + 1., r) - max(double(i), l)) *
                           (min(j + 1., bottom) - max(double(j), t));
                sum[0] += w * p.r;
                sum[1] += w * p.g;
                sum[2] += w * p.b;
                sum[3] += w * p.a;
            }
        double area = op.scale * op.scale;
        return {float(sum[0] * area), float(sum[1] * area), float(sum[2] * area),
                float(sum[3] * area)};
    }
    if (area_filter) {
        double dx = x - op.x, dy = y - op.y;
        return integrate(*this, {c, s, c * dx + s * dy}, {-s, c, -s * dx + c * dy}, {0, 0, 1},
                         reduction.get());
    }
    double a = u * c + v * s - .5, b = -u * s + v * c - .5;
    if (a <= -1 || b <= -1 || a >= im.w || b >= im.h)
        return {};
    int ix = int(floor(a)), iy = int(floor(b));
    auto get = [&](int i, int j) { return im.bounds().has(i, j) ? texel(i, j) : Pixel{}; };
    float tx = float(a - ix), ty = float(b - iy);
    if (tx == 0 && ty == 0)
        return get(ix, iy);
    return mix(mix(get(ix, iy), get(ix + 1, iy), tx), mix(get(ix, iy + 1), get(ix + 1, iy + 1), tx),
               ty);
}
} // namespace pw::studio
