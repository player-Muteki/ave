#include "warp.hpp"
#include <stdexcept>

namespace pw::studio {
using namespace std;
namespace {
struct Line {
    double x = 0, y = 0, k = 0;
};
struct Peak {
    double offset, score;
};
struct Profile {
    double t;
    vector<Peak> peaks;
};
double sq(double x) { return x * x; }
// Search in image coordinates, with (0.5,0.5) the first sample center.
// Use associated channel codes for contrast detection so transparent RGB
// never contributes an edge. No color is resampled into the output here.
Pixel read(const Raster &src, int x, int y) {
    auto p = src.at(x, y);
    float a = p[3] / 65535.f;
    return {a * p[0] / 65535.f, a * p[1] / 65535.f, a * p[2] / 65535.f, a};
}
optional<Pixel> sample(const Raster &src, double x, double y) {
    x -= .5;
    y -= .5;
    if (x < 0 || y < 0 || x >= src.w - 1 || y >= src.h - 1)
        return {};
    int i = int(x), j = int(y);
    float dx = float(x - i), dy = float(y - j);
    return mix(mix(read(src, i, j), read(src, i + 1, j), dx),
               mix(read(src, i, j + 1), read(src, i + 1, j + 1), dx), dy);
}
vector<Peak> peaks(const Raster &src, double x, double y, double nx, double ny, int radius) {
    const int n = 2 * radius;
    array<double, 259> g{};
    for (int i = -n - 1; i <= n + 1; ++i) {
        double d = .5 * i;
        auto a = sample(src, x + nx * (d - .75), y + ny * (d - .75));
        auto b = sample(src, x + nx * (d + .75), y + ny * (d + .75));
        if (a && b)
            g[i + n + 1] = sqrt(.2126 * sq(a->r - b->r) + .7152 * sq(a->g - b->g) +
                                .0722 * sq(a->b - b->b) + sq(a->a - b->a));
    }
    vector<Peak> out;
    for (int i = -n; i <= n; ++i) {
        double l = g[i + n], m = g[i + n + 1], r = g[i + n + 2];
        if (m < .022 || m <= l || m < r)
            continue;
        double offset = .5 * i + .25 * (r - l) / (2 * m - l - r);
        // Saturate support so one occluding object cannot dominate a
        // long, low contrast bevel just by having a brighter outline.
        double score = min(1., sqrt(m / .16)) * (1 - .23 * sq(offset / radius));
        out.push_back({offset, score});
    }
    sort(out.begin(), out.end(), [](Peak a, Peak b) { return a.score > b.score; });
    if (out.size() > 4)
        out.resize(4);
    return out;
}
optional<Line> fit(const Raster &src, Point p, Point q, int radius, EdgeFit &result) {
    double dx = q[0] - p[0], dy = q[1] - p[1], length = hypot(dx, dy);
    if (length < 12)
        return {};
    double nx = -dy / length, ny = dx / length;
    double mx = .5 * (q[0] + p[0]), my = .5 * (q[1] + p[1]);
    result.samples = clamp(int(length * .8), 16, 256);
    vector<Profile> profiles;
    for (int j = 0; j < result.samples; ++j) {
        double t = ((j + .5) / result.samples - .5) * .91;
        auto candidates = peaks(src, mx + t * dx, my + t * dy, nx, ny, radius);
        if (!candidates.empty())
            profiles.push_back({t, std::move(candidates)});
    }
    if (profiles.size() * 2 < size_t(result.samples))
        return {};
    // Vote for a line in the coordinate system of the rough edge. Search
    // both intercept and slope, then refine subpixel positions robustly.
    double best = 0, slope = 0, offset = 0;
    for (int j = -4 * radius; j <= 4 * radius; ++j) {
        double m = .5 * j;
        array<double, 260> votes{};
        for (auto &line : profiles)
            for (auto peak : line.peaks) {
                double bin = (peak.offset - m * line.t + radius) * 2 + 1;
                if (bin < 0 || bin >= 4 * radius + 2)
                    continue;
                int index = int(bin);
                double part = bin - index;
                votes[index] += (1 - part) * peak.score;
                votes[index + 1] += part * peak.score;
            }
        for (int i = 1; i <= 4 * radius + 1; ++i) {
            double value = votes[i] + .65 * (votes[i - 1] + votes[i + 1]);
            if (value > best) {
                slope = m;
                offset = .5 * (i - 1) - radius;
                best = value;
            }
        }
    }
    for (int pass = 0; pass < 6; ++pass) {
        double sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0, err = 0;
        int left = 0, right = 0, inliers = 0;
        double cutoff = pass < 2 ? 2. : 1.25;
        for (auto &line : profiles) {
            double t = line.t, target = offset + slope * t;
            double w = 0, y = 0;
            for (auto peak : line.peaks) {
                double d = abs(peak.offset - target) / cutoff;
                if (d >= 1)
                    continue;
                double u = peak.score * sq(1 - d * d);
                if (u > w) {
                    w = u;
                    y = peak.offset;
                }
            }
            if (w < .04)
                continue;
            ++inliers;
            left += t < -.15;
            right += t > .15;
            sw += w;
            sx += w * t;
            sy += w * y;
            sxx += w * t * t;
            sxy += w * t * y;
            err += sq(y - target);
        }
        result.inliers = inliers;
        result.rms = inliers ? sqrt(err / inliers) : 0;
        double denom = sw * sxx - sx * sx;
        if (denom < 1e-9 || inliers * 2 < result.samples || min(left, right) * 12 < result.samples)
            return {};
        slope = (sxy * sw - sx * sy) / denom;
        offset = (sy - slope * sx) / sw;
    }
    if (result.rms > .7 || abs(offset) + .5 * abs(slope) > radius + 1.)
        return {};
    double a = nx - slope * dx / sq(length), b = ny - slope * dy / sq(length);
    return Line{a, b, a * mx + b * my + offset};
}
} // namespace
Location locate(const Raster &src, const Quad &guide, int radius) {
    if (radius < 2 || radius > 64)
        throw invalid_argument("locate radius must be in [2,64]");
    Location result;
    array<optional<Line>, 4> lines;
    for (int i = 0; i < 4; ++i)
        lines[i] = fit(src, guide[i], guide[(i + 1) % 4], radius, result.edges[i]);
    Quad quad;
    for (int i = 0; i < 4; ++i) {
        const auto &a = lines[(i + 3) % 4], &b = lines[i];
        if (!a || !b)
            return result;
        double det = a->x * b->y - a->y * b->x;
        if (abs(det) < 1e-4)
            return result;
        auto &p = quad[i];
        p = {(a->k * b->y - a->y * b->k) / det, (a->x * b->k - a->k * b->x) / det};
        if (hypot(p[0] - guide[i][0], p[1] - guide[i][1]) > 2 * radius || p[0] < 0 ||
            p[0] > src.w || p[1] < 0 || p[1] > src.h)
            return result;
    }
    try {
        validate(guide, quad);
    } catch (const invalid_argument &) {
        return result;
    }
    result.quad = quad;
    return result;
}
} // namespace pw::studio
