#include "weave.hpp"
#include <algorithm>
#include <cmath>
#include <stdexcept>

namespace pw {
namespace {
using namespace std;
using RGB = array<double, 3>;
struct Box {
    int x, y, w, h;
};
double dot(const RGB &a, const RGB &b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
Color pack(RGB rgb) {
    Color c = 0xff;
    for (auto v : rgb)
        c = (c << 8) | clamp(lround(v), 0L, 255L);
    return c;
}
struct Fit {
    RGB mean{}, slope{};
    double dx = 0, dy = 0, center = 0, error = 0;
    bool radial = false;
    Color sample(double t) const {
        RGB v = mean;
        for (int i = 0; i < 3; ++i)
            v[i] += slope[i] * (t - center);
        return pack(v);
    }
};
// Fit a single direction shared by RGB. The largest eigenvector of
// the whitened 2x2 covariance maximizes explained color variance.
Fit fit(const Image &im, Box b) {
    double n = double(b.w) * b.h;
    double sx = (double(b.w) * b.w - 1) / 12, sy = (double(b.h) * b.h - 1) / 12;
    double sr = 0, energy = 0;
    RGB avg{}, ax{}, ay{}, ar{};
    for (int y = 0; y < b.h; ++y)
        for (int x = 0; x < b.w; ++x) {
            auto c = im.at(b.x + x, b.y + y);
            double u = x + .5 - b.w * .5, v = y + .5 - b.h * .5;
            double r = sqrt(u * u + v * v);
            sr += r;
            for (int i = 0; i < 3; ++i) {
                double q = (c >> (16 - 8 * i)) & 255;
                avg[i] += q;
                ax[i] += u * q;
                ay[i] += v * q;
                ar[i] += r * q;
                energy += q * q;
            }
        }
    sr /= n;
    double vr = sx + sy - sr * sr;
    for (int i = 0; i < 3; ++i) {
        avg[i] /= n;
        ax[i] = sx > 0 ? ax[i] / (n * sqrt(sx)) : 0;
        ay[i] = sy > 0 ? ay[i] / (n * sqrt(sy)) : 0;
        ar[i] = vr > 1e-8 ? (ar[i] / n - sr * avg[i]) / sqrt(vr) : 0;
    }
    double angle = .5 * atan2(2 * dot(ax, ay), dot(ax, ax) - dot(ay, ay));
    Fit f;
    f.mean = avg;
    f.dx = sx > 0 ? cos(angle) / sqrt(sx) : 0;
    f.dy = sy > 0 ? sin(angle) / sqrt(sy) : 0;
    for (int i = 0; i < 3; ++i)
        f.slope[i] = ax[i] * cos(angle) + ay[i] * sin(angle);
    double gain = dot(f.slope, f.slope);
    if (dot(ar, ar) > gain && vr > 1e-8) {
        f.radial = true;
        f.center = sr;
        gain = dot(ar, ar);
        for (int i = 0; i < 3; ++i)
            f.slope[i] = ar[i] / sqrt(vr);
    }
    f.error = sqrt(max(0., energy / n - dot(avg, avg) - gain) / 3);
    return f;
}
struct Builder {
    const Image &im;
    int tolerance, tile;
    string defs, body;
    int id = 0;
    void emit(Box b, const Fit &f) {
        double cx = b.x + b.w * .5, cy = b.y + b.h * .5;
        double t = f.radial ? hypot(b.w, b.h) * .5 : (abs(f.dx) * b.w + abs(f.dy) * b.h) * .5;
        Color a = f.sample(f.radial ? 0 : -t), z = f.sample(t);
        string paint = color(a);
        if (a != z) {
            string tag = f.radial ? "radialGradient" : "linearGradient";
            string name = "g" + to_string(id++);
            defs += "<" + tag + " id=\"" + name + "\"";
            if (f.radial) {
                if (b.w == b.h)
                    defs += " r=\".70711\"";
                else
                    defs += " gradientUnits=\"userSpaceOnUse\" cx=\"" + number(cx) + "\" cy=\"" +
                            number(cy) + "\" r=\"" + number(t) + "\"";
            } else {
                // In normalized object coordinates the projection direction
                // scales with the two independent dimensions of the box.
                double u = f.dx * b.w, v = f.dy * b.h;
                double scale = t / (u * u + v * v);
                double x = scale * u, y = scale * v;
                auto pos = [&](double x0) {
                    return number(tolerance ? round(x0 * 1000) / 1000 : x0);
                };
                defs += " x1=\"" + pos(.5 - x) + "\" y1=\"" + pos(.5 - y) + "\" x2=\"" +
                        pos(.5 + x) + "\" y2=\"" + pos(.5 + y) + "\"";
            }
            defs += "><stop offset=\"0\" stop-color=\"" + paint +
                    "\"/><stop offset=\"1\" stop-color=\"" + color(z) + "\"/></" + tag + ">";
            paint = "url(#" + name + ")";
        }
        body += "<path fill=\"" + paint + "\" d=\"M" + to_string(b.x) + " " + to_string(b.y) + "h" +
                to_string(b.w) + "v" + to_string(b.h) + "H" + to_string(b.x) + "z\"/>";
    }
    void split(Box b) {
        auto f = fit(im, b);
        if (f.error <= max(.01, tolerance * .55)) {
            emit(b, f);
            return;
        }
        // Leave high-entropy tiles empty. Their exact strokes cost less
        // than an additional gradient followed by near-total correction.
        if (b.w <= tile && b.h <= tile) {
            if (tolerance && f.error < tolerance * 1.4)
                emit(b, f);
            return;
        }
        bool wide = b.w > tile, tall = b.h > tile;
        int w = wide ? b.w / 2 : b.w, h = tall ? b.h / 2 : b.h;
        split({b.x, b.y, w, h});
        if (wide)
            split({b.x + w, b.y, b.w - w, h});
        if (tall)
            split({b.x, b.y + h, w, b.h - h});
        if (wide && tall)
            split({b.x + w, b.y + h, b.w - w, b.h - h});
    }
};
// Project each channel's least-squares representative onto the interval
// shared by all samples in its cell. The midpoint always belongs to it.
void quantize_residual(Image &im, int tolerance) {
    struct Cell {
        array<int, 3> lo{}, hi{255, 255, 255};
        array<uint64_t, 3> sum{};
        int n = 0;
        Color value = 0xff000000;
    };
    int step = 2 * tolerance + 1;
    int side = 255 / step + 1;
    auto index = [&](Color c) {
        return ((int((c >> 16) & 255) / step) * side + int((c >> 8) & 255) / step) * side +
               int(c & 255) / step;
    };
    vector<int> slot(side * side * side, -1);
    vector<Cell> bins;
    bins.reserve(min<size_t>(slot.size(), 4096));
    for (auto c : im.pixels) {
        if (!c)
            continue;
        auto &id = slot[index(c)];
        if (id < 0) {
            id = int(bins.size());
            bins.emplace_back();
        }
        auto &bin = bins[id];
        ++bin.n;
        for (int k = 0; k < 3; ++k) {
            int v = (c >> (8 * k)) & 255;
            bin.lo[k] = max(bin.lo[k], v - tolerance);
            bin.hi[k] = min(bin.hi[k], v + tolerance);
            bin.sum[k] += v;
        }
    }
    for (auto &b : bins) {
        if (!b.n)
            continue;
        for (int k = 0; k < 3; ++k) {
            auto mean = int((b.sum[k] + b.n / 2) / b.n);
            b.value |= Color(clamp(mean, b.lo[k], b.hi[k])) << (8 * k);
        }
    }
    for (auto &c : im.pixels)
        if (c)
            c = bins[slot[index(c)]].value;
}
} // namespace
std::string gradients(const Image &im, int tolerance, int tile) {
    if (tile < 2 || tolerance < 0 || tolerance > 255)
        throw std::invalid_argument("invalid gradient parameters");
    for (auto c : im.pixels)
        if ((c >> 24) != 255)
            throw std::invalid_argument("gradient mode requires an opaque PNG");
    Builder b{im, tolerance, tile, {}, {}};
    b.split({0, 0, im.w, im.h});
    if (b.body.empty() && !tolerance)
        return {};
    std::string base;
    Image residual = im;
    if (!b.body.empty()) {
        base = "<defs>" + b.defs + "</defs><g shape-rendering=\"crispEdges\">" + b.body + "</g>";
        auto raster = render(header(im) + base + "</svg>", im.w, im.h);
        // Reserve one level for small cross-renderer interpolation differences.
        const int fit_bound = std::max(0, tolerance - 1);
        for (size_t i = 0; i < raster.size(); ++i)
            if ((raster[i] >> 24) == 255 && difference(im.pixels[i], raster[i]) <= fit_bound)
                residual.pixels[i] = 0;
    }
    if (tolerance)
        quantize_residual(residual, tolerance);
    return base + paths(residual, Layout::adaptive);
}
} // namespace pw
