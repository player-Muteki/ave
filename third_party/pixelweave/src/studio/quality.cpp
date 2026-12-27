#include "job.hpp"
#include "parallel.hpp"
#include <stdexcept>

namespace pw::studio {
using namespace std;
namespace {
Pixel delta(Pixel a, Pixel b) { return {a.r - b.r, a.g - b.g, a.b - b.b, a.a - b.a}; }
float norm(Pixel d) { return max({abs(d.r), abs(d.g), abs(d.b), abs(d.a)}); }
void compatible(const Raster &a, const Raster &b) {
    if (a.w != b.w || a.h != b.h || a.linear != b.linear)
        throw invalid_argument("frame dimensions or transfer function mismatch");
}
} // namespace

Audit verify(const Raster &base, const Raster &result, const Gate &gate) {
    compatible(base, result);
    Audit audit;
    int l = base.w, t = base.h, r = -1, b = -1;
    double sum = 0;
    for (int y = 0; y < base.h; ++y)
        for (int x = 0; x < base.w; ++x) {
            auto a = base.at(x, y), z = result.at(x, y);
            bool allowed = gate.allows(x, y);
            audit.permitted += allowed;
            if (a == z)
                continue;
            ++audit.changed;
            audit.alpha += a[3] != z[3];
            l = min(l, x);
            t = min(t, y);
            r = max(r, x);
            b = max(b, y);
            int peak = 0;
            for (int k = 0; k < 4; ++k) {
                int d = int(a[k]) - z[k];
                peak = max(peak, abs(d));
                sum += double(d) * d;
            }
            audit.peak = max(audit.peak, peak);
            if (!allowed) {
                ++audit.outside;
                audit.protected_peak = max(audit.protected_peak, peak);
            } else {
                // Only measure the added discontinuity, not contrast already in the source.
                for (auto [u, v] :
                     {pair{x - 1, y}, pair{x + 1, y}, pair{x, y - 1}, pair{x, y + 1}}) {
                    if (!base.bounds().has(u, v) || gate.allows(u, v))
                        continue;
                    auto d = delta(result.pixel(x, y), base.pixel(x, y));
                    auto other = delta(result.pixel(u, v), base.pixel(u, v));
                    double step = norm(delta(d, other));
                    audit.seam_mean += step;
                    if (step > audit.seam_peak) {
                        audit.seam_peak = step;
                        audit.seam_x = x;
                        audit.seam_y = y;
                    }
                    ++audit.seams;
                }
            }
        }
    if (audit.seams)
        audit.seam_mean /= audit.seams;
    audit.rmse = sqrt(sum / (4. * base.data.size()));
    if (r >= 0)
        audit.bbox = {l, t, r - l + 1, b - t + 1};
    return audit;
}

Raster observe(const Raster &base, const Raster *candidate, const Observation &opt, bool diff) {
    if (candidate)
        compatible(base, *candidate);
    auto box = opt.crop;
    double scale = min(double(opt.zoom), double(opt.max_side) / max(box.w, box.h));
    int w = max(1, int(lround(box.w * scale))), h = max(1, int(lround(box.h * scale)));
    Raster image{w, h, 8, false, vector<Sample>(w * h)};
    double sx = double(box.w) / w, sy = double(box.h) / h;
    parallel_for(h, opt.jobs, [&](int y) {
        for (int x = 0; x < w; ++x) {
            double left = x * sx, top = y * sy, right = (x + 1) * sx, bottom = (y + 1) * sy;
            Pixel value{};
            float peak = 0;
            // Area average in premultiplied linear light. Difference views use max pooling
            // so a single bad sample survives downscaling.
            for (int j = int(top); j < min(box.h, int(ceil(bottom))); ++j)
                for (int i = int(left); i < min(box.w, int(ceil(right))); ++i) {
                    int u = box.x + i, v = box.y + j;
                    if (diff) {
                        auto s = base.at(u, v), c = candidate->at(u, v);
                        for (int k = 0; k < 4; ++k)
                            peak = max(peak, abs(int(s[k]) - c[k]) / 65535.f);
                    } else {
                        double weight = (min(right, i + 1.) - max(left, double(i))) *
                                        (min(bottom, j + 1.) - max(top, double(j)));
                        value = value + (candidate ? candidate : &base)->pixel(u, v) *
                                            float(weight / (sx * sy));
                    }
                }
            if (diff) {
                float heat = unit(peak * opt.gain);
                value = {heat, .08f * heat, heat * heat * .28f, 1};
            } else if (opt.grid) {
                int u = box.x + int(left), v = box.y + int(top);
                if ((u % opt.grid == 0 && (x == 0 || int((x - 1) * sx) != int(left))) ||
                    (v % opt.grid == 0 && (y == 0 || int((y - 1) * sy) != int(top))))
                    value = mix(value, {.02f, .85f, 1, 1}, .55f);
            }
            image.data[y * w + x] = encode(value, false);
        }
    });
    return image;
}
MotionFrame::MotionFrame(const Raster &a, const Raster &b, int64_t time)
    : w(a.w), h(a.h), pts(time), residual(w * h), guide(w * h) {
    compatible(a, b);
    for (int y = 0; y < h; ++y)
        for (int x = 0; x < w; ++x) {
            auto p = a.pixel(x, y);
            int i = y * w + x;
            residual[i] = delta(b.pixel(x, y), p);
            guide[i] = luminance(p);
        }
}
namespace {
struct Match {
    int offset = 0;
    float error = 1;
};
Match match(const MotionFrame &center, const MotionFrame &other, Rect box) {
    Match best;
    auto search = [&](int dx, int dy) {
        if (box.x + dx < 0 || box.y + dy < 0 || box.x + box.w + dx > center.w ||
            box.y + box.h + dy > center.h)
            return;
        float sum = 0;
        int count = 0;
        int off = dy * center.w + dx;
        for (int y = box.y; y < box.y + box.h; y += 3)
            for (int x = box.x; x < box.x + box.w; x += 3) {
                int i = y * center.w + x;
                sum += abs(center.guide[i] - other.guide[i + off]);
                ++count;
            }
        float err = sum / count;
        if (err < best.error)
            best = {off, err};
    };
    search(0, 0);
    if (best.error < .001f)
        return best;
    for (int dy = -6; dy <= 6; ++dy)
        for (int dx = -6; dx <= 6; ++dx)
            search(dx, dy);
    return best;
}
} // namespace
Flicker temporal(const MotionFrame &prev, const MotionFrame &mid, const MotionFrame &next,
                 float threshold) {
    Flicker out;
    double f = double(mid.pts - prev.pts) / (next.pts - prev.pts);
    for (int y = 0; y < mid.h; y += 16)
        for (int x = 0; x < mid.w; x += 16) {
            Rect box{x, y, min(16, mid.w - x), min(16, mid.h - y)};
            auto a = match(mid, prev, box), b = match(mid, next, box);
            if (a.error > .08f || b.error > .08f)
                continue;
            double sum = 0;
            for (int v = y; v < y + box.h; ++v)
                for (int u = x; u < x + box.w; ++u) {
                    int i = v * mid.w + u;
                    Pixel l = prev.residual[i + a.offset], r = next.residual[i + b.offset],
                          p = mid.residual[i];
                    // A one-frame excursion reverses direction. A sustained step does not.
                    float reversal =
                        max(0.f, (norm(delta(p, l)) + norm(delta(p, r)) - norm(delta(l, r))) * .5f);
                    double d = min(reversal, norm(delta(p, mix(l, r, float(f)))));
                    sum += d * d;
                }
            double score = sqrt(sum / (box.w * box.h));
            ++out.tested;
            out.mean += score;
            out.flagged += score > threshold;
            if (score > out.peak) {
                out.peak = score;
                out.worst = box;
            }
        }
    if (out.tested)
        out.mean /= out.tested;
    return out;
}
} // namespace pw::studio
