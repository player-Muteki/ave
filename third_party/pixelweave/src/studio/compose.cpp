#include "job.hpp"
#include "parallel.hpp"
#include "warp.hpp"
#include <thread>

namespace pw::studio {
using namespace std;
namespace {
constexpr int side = 64;
using Tile = array<Pixel, side * side>;
float matte(Sample s) {
    // A matte is coverage data, not display-referred light.
    return (.2126f * s[0] + .7152f * s[1] + .0722f * s[2]) * (s[3] / (65535.f * 65535.f));
}
struct SoftMask {
    Rect box{};
    vector<float> alpha;
    float at(int x, int y) const {
        return alpha.empty() ? 1 : alpha[(y - box.y) * box.w + x - box.x];
    }
};
// Separable Gaussian over a halo. The writable gate is enforced again after
// filtering. Optional bilateral refinement uses the unmodified guide image.
SoftMask prepare(const Raster &base, const Operation &op, Rect area, unsigned jobs) {
    if (!op.matte)
        return {};
    int radius = int(ceil(3 * op.feather)), halo = radius + op.refine;
    Rect box = Rect{area.x - halo, area.y - halo, area.w + 2 * halo, area.h + 2 * halo}.intersect(
        base.bounds());
    int w = box.w, h = box.h;
    SoftMask m{box, vector<float>(w * h)};
    auto &a = m.alpha;
    parallel_for(h, jobs, [&](int y) {
        for (int x = 0; x < w; ++x) {
            int u = x + box.x, v = y + box.y;
            a[y * w + x] = unit(matte(op.matte->at(u, v)));
        }
    });
    if (!radius && !op.refine)
        return m;
    vector<float> temp(a.size());
    if (radius) {
        vector<float> kernel(2 * radius + 1);
        double sum = 0;
        for (int i = -radius; i <= radius; ++i)
            sum += kernel[i + radius] = float(exp(-.5 * i * i / (op.feather * op.feather)));
        for (auto &k : kernel)
            k /= float(sum);
        parallel_for(h, jobs, [&](int y) {
            for (int x = 0; x < w; ++x) {
                float s = 0;
                for (int k = -radius; k <= radius; ++k)
                    s += kernel[k + radius] * a[y * w + clamp(x + k, 0, w - 1)];
                temp[y * w + x] = s;
            }
        });
        parallel_for(h, jobs, [&](int y) {
            fill_n(a.data() + y * w, w, 0.f);
            for (int k = -radius; k <= radius; ++k) {
                const float *line = temp.data() + clamp(y + k, 0, h - 1) * w;
                for (int x = 0; x < w; ++x)
                    a[y * w + x] += kernel[k + radius] * line[x];
            }
        });
    }
    int r = op.refine;
    if (r) {
        parallel_for(h, jobs, [&](int y) {
            for (int x = 0; x < w; ++x) {
                auto center = base.pixel(x + box.x, y + box.y);
                double weight = 0, s = 0;
                for (int v = max(0, y - r); v <= min(h - 1, y + r); ++v)
                    for (int u = max(0, x - r); u <= min(w - 1, x + r); ++u) {
                        auto p = base.pixel(u + box.x, v + box.y);
                        auto sq = [](double n) { return n * n; };
                        double d = sq(p.r - center.r) + sq(p.g - center.g) + sq(p.b - center.b) +
                                   sq(p.a - center.a);
                        double k = exp(-100 * d - 2 * (sq(u - x) + sq(v - y)) / (r * r));
                        weight += k;
                        s += k * a[v * w + u];
                    }
                temp[y * w + x] = float(s / weight);
            }
        });
        a.swap(temp);
    }
    return m;
}
// Three robust reweighting passes on unchanged context. The fit is deliberately
// bounded: a badly aligned input should not dictate an extreme color transform.
Calibration calibrate(const Raster &base, const Sampler &sample) {
    Calibration fit;
    auto &context = sample.op.context;
    if (!context)
        return fit;
    struct Pair {
        array<float, 3> x, y;
        float w;
    };
    vector<Pair> pairs;
    int step = max(1, int(sqrt(base.data.size() / 65536.)));
    for (int y = 0; y < base.h; y += step)
        for (int x = 0; x < base.w; x += step) {
            float w = matte(context->at(x, y));
            if (w <= 0)
                continue;
            auto a = sample(x, y), b = base.pixel(x, y);
            if (a.a < .9999f || b.a < .9999f)
                continue;
            pairs.push_back({{a.r, a.g, a.b}, {b.r, b.g, b.b}, w});
        }
    fit.samples = int(pairs.size());
    if (fit.samples < 16)
        throw invalid_argument("need at least 16 opaque context samples");
    for (int pass = 0; pass < 4; ++pass)
        for (int k = 0; k < 3; ++k) {
            double sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
            for (auto &p : pairs) {
                double x = p.x[k], y = p.y[k];
                double error = abs(x * fit.slope[k] + fit.offset[k] - y);
                double w = p.w * (pass ? .015 / max(.015, error) : 1.);
                sw += w;
                sx += w * x;
                sy += w * y;
                sxx += w * x * x;
                sxy += w * x * y;
            }
            double variance = sxx - sx * sx / sw;
            double gain =
                variance > 1e-5 * sw ? clamp((sxy - sx * sy / sw) / variance, .5, 2.) : 1.;
            fit.slope[k] = float(gain);
            fit.offset[k] = float(clamp((sy - gain * sx) / sw, -.125, .125));
        }
    return fit;
}
float smooth(float t) {
    t = unit(t);
    return t * t * (3 - 2 * t);
}
float weight(const Operation &op, Rect area, const Raster &base, int x, int y) {
    float alpha = op.opacity;
    if (op.feather > 0) {
        // No half-strength seam at hard rectangular clips. Leave canvas edges alone.
        int distance = 65536;
        if (area.x > 0)
            distance = min(distance, x - area.x);
        if (area.y > 0)
            distance = min(distance, y - area.y);
        if (area.x + area.w < base.w)
            distance = min(distance, area.x + area.w - 1 - x);
        if (area.y + area.h < base.h)
            distance = min(distance, area.y + area.h - 1 - y);
        alpha *= smooth((distance + .5f) / (2 * op.feather));
    }
    if (op.depth) {
        auto v = op.depth->at(x, y);
        float dz = v[0] / 65535.f - op.plane;
        alpha *= v[3] / 65535.f * (op.softness ? smooth(.5f + dz / op.softness) : float(dz >= 0));
    }
    return alpha;
}
float illumination(const Operation &op, int x, int y) {
    float f = 1;
    if (op.normals) {
        auto n = op.normals->at(x, y);
        float dot = 0, length = 0;
        for (int k = 0; k < 3; ++k) {
            float a = n[k] / 32767.5f - 1;
            dot += op.direction[k] * a;
            length += a * a;
        }
        if (length > 1e-6f) {
            float diffuse = unit(dot / sqrt(length));
            f = lerp(1.f, op.ambient + (1 - op.ambient) * diffuse, n[3] / 65535.f);
        }
    }
    if (op.lighting)
        f *= matte(op.lighting->at(x, y));
    return f;
}
Pixel composite(const Operation &op, Pixel old, Pixel src, float t, float light, float visible,
                int x, int y) {
    if (op.surface) {
        // Model the existing surface as white paper plus reflected light.
        // Printing ink attenuates the diffuse component only. Express the
        // change as a delta so a white print returns every original sample.
        auto &paper = *op.surface;
        Pixel glass = paper.glare ? paper.glare->pixel(x, y) : Pixel{};
        float gap = visible - old.a;
        auto ink = [&](float d, float s, float reflection, int k) {
            float diffuse = max(0.f, d - old.a * reflection);
            return d + t * (s * gap + (s - src.a) * (1 - paper.black[k]) * diffuse);
        };
        return {ink(old.r, src.r, glass.r, 0), ink(old.g, src.g, glass.g, 1),
                ink(old.b, src.b, glass.b, 2), old.a + t * src.a * gap};
    }
    if (op.kind == Operation::replace)
        return mix(old, src * visible, t);
    if (op.kind == Operation::over)
        return src * (visible * t) + old * (1 - src.a * t);
    if (op.kind == Operation::shadow) {
        return mix(old, {op.color[0] * old.a, op.color[1] * old.a, op.color[2] * old.a, old.a}, t);
    }
    auto channel = [&](float value, int k) {
        float lit = value * light * op.gain[k];
        if (op.contrast == 1)
            return lerp(value, lit, t);
        float pivot = .18f * old.a;
        return value + t * ((lit - pivot) * op.contrast + pivot - value);
    };
    return {channel(old.r, 0), channel(old.g, 1), channel(old.b, 2), old.a};
}
} // namespace
bool Gate::allows(int x, int y) const {
    return region.has(x, y) && (!mask || matte(mask->at(x, y)) > 0) &&
           (!protect || matte(protect->at(x, y)) == 0) &&
           (!holdout.alpha ||
            coverage(holdout.alpha->at(x, y)) < (holdout.trimap ? foreground_seed : 1.f));
}
Result compose(const Raster &base, const Gate &gate, const vector<Operation> &ops, unsigned jobs) {
    int nx = (base.w + side - 1) / side, ny = (base.h + side - 1) / side;
    vector<unique_ptr<Tile>> tiles(nx * ny);
    Result out{base, 0, 0, {}, {}, {}};
    // Separate the held foreground exactly once. Work on the remaining
    // premultiplied light so stacked edits never re-apply coverage to hair.
    auto fg = foreground(base, gate.holdout, jobs, out.holdout);
    auto background = [&](int x, int y) {
        Pixel p = base.pixel(x, y);
        return fg.empty() ? p : p + fg[y * base.w + x] * -1;
    };
    for (auto &op : ops) {
        out.fits.emplace_back();
        out.extractions.emplace_back();
        Rect area = gate.region.intersect(op.region);
        if (!area.w || !area.h || !op.opacity)
            continue;
        // Narrow only the work area. Feathering still refers to the original
        // authorized rectangle, and replace needs transparent samples outside.
        Rect work = op.kind == Operation::over ? area.intersect(support(op)) : area;
        if ((!work.w || !work.h) && !op.context && !op.extract.alpha)
            continue;
        Sampler sample(op, jobs, out.extractions.back());
        auto &fit = out.fits.back();
        fit = calibrate(base, sample);
        if (!work.w || !work.h)
            continue;
        auto mask = prepare(base, op, work, jobs);
        float light = exp2(op.ev);
        int col = work.x / side, row = work.y / side;
        int cols = (work.x + work.w + side - 1) / side - col;
        int rows = (work.y + work.h + side - 1) / side - row;
        parallel_for(cols * rows, jobs, [&](int slot) {
            int index = (row + slot / cols) * nx + col + slot % cols;
            int left = index % nx * side, top = index / nx * side;
            Rect box = work.intersect({left, top, side, side});
            if (!box.w || !box.h)
                return;
            auto &tile = tiles[index];
            for (int y = box.y; y < box.y + box.h; ++y)
                for (int x = box.x; x < box.x + box.w; ++x) {
                    if (!gate.allows(x, y))
                        continue;
                    float amount = unit(mask.at(x, y) * weight(op, area, base, x, y));
                    if (!amount)
                        continue;
                    Pixel src = op.layer ? sample(x, y) : Pixel{};
                    if (fit.samples) {
                        src.r = src.r * fit.slope[0] + src.a * fit.offset[0];
                        src.g = src.g * fit.slope[1] + src.a * fit.offset[1];
                        src.b = src.b * fit.slope[2] + src.a * fit.offset[2];
                    }
                    if (op.kind == Operation::over && !src.a)
                        continue;
                    if (!tile) {
                        tile = make_unique<Tile>();
                        for (int j = 0; j < min(side, base.h - top); ++j)
                            for (int i = 0; i < min(side, base.w - left); ++i)
                                (*tile)[j * side + i] = background(left + i, top + j);
                    }
                    auto &p = (*tile)[(y - top) * side + x - left];
                    p = composite(op, p, src, amount, light * illumination(op, x, y),
                                  fg.empty() ? 1.f : 1.f - fg[y * base.w + x].a, x, y);
                    if (!isfinite(p.r) || !isfinite(p.g) || !isfinite(p.b))
                        throw invalid_argument("non-finite linear color; reduce exposure or gain");
                }
        });
    }
    out.image.depth = 16;
    for (auto &t : tiles)
        if (t)
            ++out.tiles;
    out.bytes = out.tiles * sizeof(Tile);
    parallel_for(nx * ny, jobs, [&](int index) {
        if (!tiles[index])
            return;
        int left = index % nx * side, top = index / nx * side;
        for (int j = 0; j < min(side, base.h - top); ++j)
            for (int i = 0; i < min(side, base.w - left); ++i) {
                auto p = (*tiles[index])[j * side + i];
                int x = left + i, y = top + j;
                auto old = background(x, y);
                if (p.r == old.r && p.g == old.g && p.b == old.b && p.a == old.a)
                    continue;
                if (!fg.empty())
                    p = p + fg[y * base.w + x];
                out.image.data[y * base.w + x] = encode(p, base.linear);
            }
    });
    return out;
}
} // namespace pw::studio
