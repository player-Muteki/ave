#include "job.hpp"
#include "parallel.hpp"
#include "trimap.hpp"
#include <stdexcept>

namespace pw::studio {
using namespace std;
namespace {
// Each cell preserves the cross moments E[aI] and E[a²]. Simply blurring
// the image and matte separately discards precisely the variance that
// distinguishes many translucent foreground strands from one flat color.
struct Moments {
    Pixel mean, cross;
    void add(Moments q) {
        mean = mean + q.mean;
        cross = cross + q.cross;
    }
    Moments normalized(float n) const { return {mean * (1 / n), cross * (1 / n)}; }
};
struct Colors {
    Pixel fg, bg;
};
Pixel bounded(Pixel p) { return {unit(p.r), unit(p.g), unit(p.b), 0}; }
// Ridge-regularized least squares over I = aF + (1-a)B. Penalize departures
// from the coarser estimate when the local variance is too small to identify
// both colors. The 2x2 normal matrix is identical for all three channels.
Colors fit(Moments moments, Colors prior, float ridge) {
    auto m = moments.mean, c = moments.cross;
    float ff = c.a + ridge, fb = m.a - c.a, bb = 1 - 2 * m.a + c.a + ridge;
    float inv = 1 / (ff * bb - fb * fb);
    Pixel f = c + prior.fg * ridge, b = m + c * -1 + prior.bg * ridge;
    return {bounded((f * bb + b * -fb) * inv), bounded((b * ff + f * -fb) * inv)};
}
struct Field {
    int w, h;
    vector<Colors> data;
    Colors upsample(int x, int y) const {
        int i = x / 2, j = y / 2;
        int u = clamp(i + (x % 2 ? 1 : -1), 0, w - 1), v = clamp(j + (y % 2 ? 1 : -1), 0, h - 1);
        auto row = [&](int r) {
            auto a = data[r * w + i], b = data[r * w + u];
            return Colors{mix(a.fg, b.fg, .25f), mix(a.bg, b.bg, .25f)};
        };
        auto a = row(j), b = row(v);
        return {mix(a.fg, b.fg, .25f), mix(a.bg, b.bg, .25f)};
    }
};
template <class Get> vector<Moments> reduce(int w, int h, unsigned jobs, Get get) {
    int nw = (w + 1) / 2, nh = (h + 1) / 2;
    vector<Moments> cells(nw * nh);
    parallel_for(nh, jobs, [&](int y) {
        for (int x = 0; x < nw; ++x) {
            Moments m{};
            for (int j = 2 * y; j < min(2 * y + 2, h); ++j)
                for (int i = 2 * x; i < min(2 * x + 2, w); ++i)
                    m.add(get(j * w + i));
            cells[y * nw + x] = m.normalized(float(min(w - 2 * x, 2) * min(h - 2 * y, 2)));
        }
    });
    return cells;
}
Field estimate(int w, int h, const vector<Moments> &m, unsigned jobs) {
    if (w == 1 && h == 1)
        return {1, 1, {fit(m[0], {m[0].mean, m[0].mean}, .00001f)}};
    unsigned workers = w * h >= 65536 ? jobs : 1;
    auto prior = estimate((w + 1) / 2, (h + 1) / 2,
                          reduce(w, h, workers, [&](int i) { return m[i]; }), workers);
    Field f{w, h, vector<Colors>(w * h)};
    parallel_for(h, workers, [&](int y) {
        for (int x = 0; x < w; ++x) {
            Moments sum{};
            float count = 0;
            for (int v = max(0, y - 1); v <= min(h - 1, y + 1); ++v)
                for (int u = max(0, x - 1); u <= min(w - 1, x + 1); ++u) {
                    sum.add(m[v * w + u]);
                    ++count;
                }
            f.data[y * w + x] = fit(sum.normalized(count), prior.upsample(x, y), .1f);
        }
    });
    return f;
}
void recover(vector<Pixel> &image, int w, int h, unsigned jobs) {
    auto field = estimate((w + 1) / 2, (h + 1) / 2,
                          reduce(w, h, jobs,
                                 [&](int i) {
                                     auto p = image[i];
                                     return Moments{p, p * p.a};
                                 }),
                          jobs);
    parallel_for(h, jobs, [&](int y) {
        for (int x = 0; x < w; ++x) {
            auto &p = image[y * w + x];
            float a = p.a, b = 1 - a;
            if (!a) {
                p = {};
                continue;
            }
            if (!b)
                continue;
            auto [fg, bg] = field.upsample(x, y);
            // Shift the estimated pair by the same residual to preserve
            // their contrast. Both aF and (1-a)B must remain in gamut.
            auto channel = [&](float observed, float f, float back) {
                float premult = a * (observed + b * (f - back));
                // At white, cancellation in 1 - (1 - a) can put the
                // lower bound one ULP above a.
                float hi = min(a, observed);
                return clamp(premult, clamp(observed - b, 0.f, hi), hi);
            };
            p = {channel(p.r, fg.r, bg.r), channel(p.g, fg.g, bg.g), channel(p.b, fg.b, bg.b), a};
        }
    });
}
} // namespace
vector<Pixel> foreground(const Raster &photo, const Extraction &extract, unsigned jobs,
                         ExtractionStats &stats) {
    if (!extract.alpha)
        return {};
    auto &plate = extract.background;
    vector<float> alpha(photo.data.size());
    for (size_t i = 0; i < alpha.size(); ++i)
        alpha[i] = coverage(extract.alpha->data[i]);
    if (extract.trimap) {
        vector<float> prior;
        if (extract.prior) {
            prior.resize(alpha.size());
            for (size_t i = 0; i < prior.size(); ++i)
                prior[i] = coverage(extract.prior->data[i]);
        }
        solve_alpha(photo, alpha, jobs, stats.solver, prior, extract.prior_weight);
    }
    vector<Pixel> pixels(photo.data.size());
    vector<ExtractionStats> rows(photo.h);
    stats.used = true;
    auto tolerance = photo.depth == 8 || extract.alpha->depth == 8 || (plate && plate->depth == 8)
                         ? .01f
                         : .00005f;
    parallel_for(photo.h, jobs, [&](int y) {
        for (int x = 0; x < photo.w; ++x) {
            auto a = alpha[y * photo.w + x];
            bool partial = a > 0 && a < 1;
            rows[y].partial += partial;
            auto p = photo.pixel(x, y);
            if (!plate && p.a == 1) {
                pixels[y * photo.w + x] = {p.r, p.g, p.b, a};
                continue;
            }
            auto b = plate ? plate->pixel(x, y) : Pixel{};
            if (p.a != 1 || b.a != 1)
                throw invalid_argument("extraction expects opaque photo and background");
            // I = aF + (1-a)B. Keep aF premultiplied all the way through
            // resampling, even for coverage of a single 16-bit code value.
            float conflict = 0;
            auto channel = [&](float v, float bg) {
                float f = v - (1 - a) * bg;
                auto limited = clamp(f, 0.f, a);
                conflict = max(conflict, abs(f - limited));
                return limited;
            };
            pixels[y * photo.w + x] = {channel(p.r, b.r), channel(p.g, b.g), channel(p.b, b.b), a};
            if (partial) {
                rows[y].conflicts += conflict > tolerance;
                rows[y].peak = max(rows[y].peak, conflict);
            }
        }
    });
    if (!plate)
        recover(pixels, photo.w, photo.h, jobs);
    for (auto &row : rows) {
        stats.partial += row.partial;
        stats.conflicts += row.conflicts;
        stats.peak = max(stats.peak, row.peak);
    }
    return pixels;
}
} // namespace pw::studio
