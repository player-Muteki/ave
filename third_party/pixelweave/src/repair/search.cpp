#include "blend.hpp"
#include "delivery/delivery.hpp"
#include "texture.hpp"
#include "workspace/progress.hpp"
#include <map>
#include <numeric>

namespace pw::repair {
using namespace std;
using delivery::Refusal;
using studio::Pixel;
namespace {
struct Pool {
    int radius = -1;
    vector<int> centers;
};
struct Search {
    const Raster &base;
    const Plan &p;
    const Operation &op;
    const unsigned variant;
    const int w, h, n;
    vector<uint32_t> region;
    vector<uint8_t> eligible, radius;
    vector<int> from, order, uses;
    vector<Pixel> colors;
    vector<Phase> phase;
    vector<uint8_t> rarity;
    map<uint32_t, Pool> pools;
    uint64_t tested = 0;
    Search(const Raster &source, const Plan &job, const Operation &operation, unsigned choice)
        : base(source), p(job), op(operation), variant(choice), w(p.w), h(p.h), n(w * h),
          region(materials(job, operation)), eligible(n), radius(n), from(n, -1), uses(n),
          colors(n) {}

    template <class F> void neighbors(int i, F fn) const {
        int x = i % w;
        if (x > 0)
            fn(i - 1);
        if (i >= w)
            fn(i - w);
        if (x + 1 < w)
            fn(i + 1);
        if (i + w < n)
            fn(i + w);
    }
    Lighting prepare() {
        vector<uint8_t> pending(n);
        for (int i = 0; i < n; ++i) {
            if (donor(p, op, base, i)) {
                eligible[i] = 1;
                colors[i] = base.pixel(i % w, i / w);
            }
            if (weight(p, op, i) > 0) {
                pending[i] = 1;
                pools.try_emplace(region[i]);
            }
        }
        auto light = normalize(p, op, region, eligible, colors);
        if (!light.penumbra.empty()) {
            for (int i = 0; i < n; ++i)
                if (light.penumbra[i])
                    eligible[i] = 0;
            light.record["excludedPenumbra"] =
                count(light.penumbra.begin(), light.penumbra.end(), 1);
        }
        // Erode on each material independently. The largest complete square is
        // used even at the boundary. No invalid sample is fetched for scoring.
        const int desired = op.preview     ? 2
                            : variant == 1 ? 3
                            : variant == 2 ? 8
                            : variant == 3 ? 3
                                           : 5;
        for (int r = 1; r <= desired; ++r) {
            for (int y = r; y < h - r; ++y)
                for (int x = r; x < w - r; ++x) {
                    int i = y * w + x;
                    if (!eligible[i] || radius[i] < r - 1)
                        continue;
                    bool good = true;
                    for (int j : {i - w - 1, i - w + 1, i + w - 1, i + w + 1})
                        if (!eligible[j] || radius[j] < r - 1 || region[j] != region[i])
                            good = false;
                    // At radius one the four corners alone omit edge midpoints.
                    if (r == 1)
                        neighbors(i, [&](int j) {
                            if (!eligible[j] || region[j] != region[i])
                                good = false;
                        });
                    if (good)
                        radius[i] = uint8_t(r);
                }
        }
        for (int i = 0; i < n; ++i) {
            auto it = pools.find(region[i]);
            if (it == pools.end())
                continue;
            if (eligible[i]) {
                auto &pool = it->second;
                if (radius[i] > pool.radius) {
                    pool.radius = radius[i];
                    pool.centers.clear();
                }
                if (radius[i] == pool.radius)
                    pool.centers.push_back(i);
            }
            if (!pending[i])
                continue;
            bool edge = false;
            neighbors(i, [&](int j) { edge |= !pending[j] && region[i] == region[j]; });
            if (edge)
                order.push_back(i);
        }
        auto flood = [&](size_t start) {
            for (size_t k = start; k < order.size(); ++k)
                neighbors(order[k], [&](int j) {
                    if (pending[j] && region[j] == region[order[k]]) {
                        pending[j] = 0;
                        order.push_back(j);
                    }
                });
        };
        for (auto i : order)
            pending[i] = 0;
        flood(0);
        for (int i = 0; i < n; ++i)
            if (pending[i]) {
                pending[i] = 0;
                order.push_back(i);
                flood(order.size() - 1);
            }
        for (int i : order)
            if (pools.at(region[i]).centers.empty())
                throw Refusal("NO_VALID_DONOR",
                              "mark more usable material on this side of the boundary", i % w,
                              i / w);
        return light;
    }
    void structures() {
        for (size_t k = 0; k < op.guides.size(); ++k) {
            auto &g = op.guides[k];
            if (g.type != "structure")
                continue;
            if (phase.empty())
                phase.resize(n);
            double first = 1e9, last = -1e9;
            double arc = 0;
            for (size_t j = 1; j < g.points.size(); ++j) {
                auto a = g.points[j - 1], b = g.points[j];
                double dx = b[0] - a[0], dy = b[1] - a[1], length = hypot(dx, dy);
                studio::require(length > 1e-6, "structure segment too short");
                for (int y = max(0, int(min(a[1], b[1])) - 10);
                     y < min(h, int(max(a[1], b[1])) + 11); ++y)
                    for (int x = max(0, int(min(a[0], b[0])) - 10);
                         x < min(w, int(max(a[0], b[0])) + 11); ++x) {
                        double u = x + .5 - a[0], v = y + .5 - a[1], t = (u * dx + v * dy) / length;
                        double beyond = t - clamp(t, 0., length);
                        if (abs(beyond) > 8)
                            continue;
                        double normal = (dx * v - dy * u) / length;
                        float d = float(copysign(hypot(normal, beyond), normal));
                        if (abs(d) > 8)
                            continue;
                        int i = y * w + x;
                        if (eligible[i] && abs(d) <= 1.5) {
                            first = min(first, arc + clamp(t, 0., length));
                            last = max(last, arc + clamp(t, 0., length));
                        }
                        if (abs(d) < abs(phase[i].distance))
                            phase[i] = {d, float(arc + clamp(t, 0., length)), int(k)};
                    }
                arc += length;
            }
            if (g.extend && (first > 8 || last - first < 6))
                throw Refusal("GUIDE_CONFLICT",
                              "mark at least 6 known pixels at the start of the structure",
                              int(g.points.front()[0]), int(g.points.front()[1]));
            if (!g.extend && (first > min(8., arc * .4) || arc - last > min(8., arc * .4)))
                throw Refusal("GUIDE_CONFLICT", "structure needs legal samples at both endpoints",
                              int(g.points.front()[0]), int(g.points.front()[1]));
        }
    }
    void choose(int i, int pass) {
        const auto &pool = pools.at(region[i]);
        int r = pool.radius, x = i % w, y = i / w;
        uint32_t seed = scramble(op.seed ^ scramble(i) ^ scramble(variant * 17 + pass));
        auto random = [&](int bound) {
            seed = scramble(seed + 0x9e3779b9u);
            return int(seed % unsigned(bound));
        };
        struct Context {
            int offset;
            Pixel value;
        };
        array<Context, 288> contexts;
        int count = 0;
        for (int dy = max(-y, -r); dy <= min(h - 1 - y, r); ++dy)
            for (int dx = max(-x, -r); dx <= min(w - 1 - x, r); ++dx) {
                if (r > 5 && max(abs(dx), abs(dy)) > 3 && ((dx % 2) || (dy % 2)))
                    continue;
                int d = dy * w + dx, j = i + d;
                if (i == j || region[j] != region[i] || (!eligible[j] && from[j] < 0))
                    continue;
                contexts[count++] = {d, colors[from[j] < 0 ? j : from[j]]};
            }
        if (from[i] >= 0)
            --uses[from[i]];
        int best = -1;
        int64_t cost = numeric_limits<int64_t>::max();
        auto test = [&](int sx, int sy) {
            if (sx < 0 || sy < 0 || sx >= w || sy >= h)
                return;
            int s = sy * w + sx;
            if (!eligible[s] || radius[s] < r || region[s] != region[i] || s == best)
                return;
            ++tested;
            double score = 0;
            for (int t = 0; t < count; ++t)
                score += error(contexts[t].value, colors[s + contexts[t].offset]);
            score /= max(1, count);
            // Bias coherent displacement without making a distinctive source
            // mark the cheapest answer everywhere in a large hole.
            int agree = 0;
            neighbors(i, [&](int j) { agree += from[j] >= 0 && from[j] - j == s - i; });
            score -= agree * (variant == 1 ? .00006 : .00025);
            score += uses[s] * (variant == 1 ? .003 : .0004);
            score += rarity[s] * (variant == 1 ? .00008 : .000025) * (1 + min(uses[s], 12));
            if (uses[s] >= 2 && rarity[s] > 40)
                score += (uses[s] - 1) * .0006;
            double dx = sx - x, dy = sy - y;
            score += (dx * dx + dy * dy) * (.002 / (double(w) * w + double(h) * h));
            if (!phase.empty() && phase[i].line >= 0) {
                auto a = phase[i], b = phase[s];
                auto &g = op.guides[a.line];
                if (b.line < 0)
                    score += .03;
                else {
                    double d = a.distance - b.distance;
                    if (g.period > 0)
                        d = remainder(d, g.period);
                    score += min(.09, .008 * d * d);
                }
            }
            auto rank = llround(score * 1e9);
            if (rank < cost || (rank == cost && s < best)) {
                cost = rank;
                best = s;
            }
        };
        if (from[i] >= 0)
            test(from[i] % w, from[i] / w);
        neighbors(i, [&](int j) {
            if (from[j] >= 0 && region[j] == region[i])
                test(from[j] % w + x - j % w, from[j] / w + y - j / w);
        });
        if (!phase.empty() && phase[i].line >= 0) {
            const auto &g = op.guides[phase[i].line];
            for (auto endpoint : {g.points.front(), g.points.back()}) {
                for (int dy = -3; dy <= 3; ++dy)
                    for (int dx = -3; dx <= 3; ++dx)
                        test(int(endpoint[0]) + dx, int(endpoint[1]) + dy);
            }
        }
        for (int j = 0; j < (pass ? 3 : op.preview ? 5 : 12); ++j) {
            int s = pool.centers[random(int(pool.centers.size()))];
            test(s % w, s / w);
        }
        for (int distance = max(w, h) / 2; distance; distance /= 2) {
            // Specify RNG consumption order across compilers.
            int dx = random(2 * distance + 1) - distance;
            int dy = random(2 * distance + 1) - distance;
            test(best % w + dx, best / w + dy);
        }
        if (best < 0)
            throw Refusal("NO_VALID_DONOR", "no legal support", x, y);
        from[i] = best;
        ++uses[best];
    }
    void run(Output &out, vector<float> *reference_light) {
        auto light = prepare();
        // The diagnostic reference uses only eligible exterior material and
        // the declared shadow field, independent of synthesized pixel values.
        if (reference_light) {
            if (reference_light->empty())
                reference_light->resize(n);
            for (int i = 0; i < n; ++i) {
                if (!pools.contains(region[i]) || (!eligible[i] && !weight(p, op, i)))
                    continue;
                float factor = 1;
                if (!light.shadow.empty()) {
                    auto rgb = light.shadow[i];
                    factor = .2126f * rgb[0] + .7152f * rgb[1] + .0722f * rgb[2];
                }
                (*reference_light)[i] = factor;
            }
        }
        structures();
        Texture texture{p, op, variant, region, eligible, radius, colors, order, phase, from, uses};
        auto scales = texture.pyramid();
        rarity.resize(n);
        for (int i = 0; i < n; ++i)
            if (radius[i]) {
                auto local = (colors[i - 1] + colors[i + 1] + colors[i - w] + colors[i + w]) * .25f;
                float peak = error(colors[i], local);
                rarity[i] = uint8_t(clamp((peak - .002f) * 1600.f, 0.f, 255.f));
            }
        int passes = op.preview ? 1 : 3;
        for (int pass = 0; pass < passes; ++pass) {
            if (pass)
                reverse(order.begin(), order.end());
            size_t done = pass * order.size();
            for (int i : order) {
                if (!(done % 512))
                    workspace::progress("search", done, passes * order.size());
                ++done;
                choose(i, pass);
            }
        }
        auto cuts = texture.seams();
        vector<uint16_t> fractions;
        auto structuresReport = texture.propagate(fractions);
        J blending;
        Blend compositor{p,    op,     region,    eligible, radius,    order,
                         from, colors, fractions, light,    out.raster};
        auto samples = compositor.compose(blending);
        size_t k = 0;
        Raster sources{w, h, 16, false, vector<studio::Sample>(n)};
        size_t repeated = 0;
        size_t distinct_donors = 0;
        int max_donor_reuse = 0;
        for (int u : uses) {
            if (u > 0) {
                ++distinct_donors;
                max_donor_reuse = max(max_donor_reuse, u);
            }
        }
        for (auto i : order) {
            int s = from[i];
            repeated += uses[s] > 1;
            auto support = uint16_t(radius[s] | (fractions.empty() ? 0 : fractions[i]));
            sources.data[i] = {uint16_t(s % w + 1), uint16_t(s / w + 1), support, 65535};
            auto original = out.raster.data[i];
            auto value = studio::encode(samples[k++], base.linear);
            if (base.depth == 8)
                for (auto &channel : value)
                    channel = uint16_t(((unsigned(channel) + 128) / 257) * 257);
            if (p.gate.lock_alpha)
                value[3] = original[3];
            out.raster.data[i] = value;
        }
        out.sources.push_back(std::move(sources));
        out.statistics.push_back(
            {{"requested", count_if(op.mask->data.begin(), op.mask->data.end(),
                                    [](auto s) { return studio::coverage(s) > 0; })},
             {"written", order.size()},
             {"reused", repeated},
             {"distinctDonors", distinct_donors},
             {"maxDonorReuse", max_donor_reuse},
             {"trials", tested},
             {"passes", passes},
             {"scales", scales},
             {"seams", cuts},
             {"structures", structuresReport},
             {"variant", variant},
             {"lighting", light.record},
             {"blend", blending},
             {"seed", op.seed}});
    }
};
} // namespace
Output solve(const Raster &base, const Plan &plan, unsigned variant,
             vector<float> *reference_light) {
    studio::require(variant < plan.variants, "unknown repair candidate");
    // A private request has a single entrance to the sampling pipeline.
    // Replace S before any feature, neighborhood, blend or alpha is read.
    Raster isolated;
    if (!plan.sensitive.empty()) {
        isolated = base;
        for (size_t i = 0; i < plan.sensitive.size(); ++i)
            if (plan.sensitive[i])
                isolated.data[i] = plan.solid.value_or(studio::Sample{0, 0, 0, 65535});
    }
    const auto &input = plan.sensitive.empty() ? base : isolated;
    Output out{input, {}};
    for (const auto &op : plan.operations)
        Search(input, plan, op, op.variants == 1 ? 0 : variant).run(out, reference_light);
    if (plan.solid)
        out.statistics.push_back(
            {{"method", "solid"},
             {"written", count(plan.sensitive.begin(), plan.sensitive.end(), 1)}});
    for (size_t i = 0; i < plan.sensitive.size(); ++i)
        if (plan.sensitive[i] && out.raster.data[i][3] != 65535)
            throw Refusal("PRIVACY_UNPROVEN", "replacement is not opaque", i % plan.w, i / plan.w);
    return out;
}

// Reconstruct the complete read footprint directly, without using the search
// erosion table. Check every covered target and every recorded block sample.
void verify_sources(const Raster &base, const Plan &p, const vector<Raster> &sources) {
    studio::require(sources.size() == p.operations.size(), "missing source maps");
    for (size_t k = 0; k < sources.size(); ++k) {
        const auto &op = p.operations[k];
        auto regions = materials(p, op);
        const auto &map = sources[k];
        studio::require(map.w == p.w && map.h == p.h && map.depth == 16, "bad source map");
        for (int i = 0; i < p.w * p.h; ++i) {
            auto [u, v, rad, a] = map.data[i];
            auto reject = [&] {
                throw Refusal("SOURCE_VIOLATION", "incomplete or forbidden support", i % p.w,
                              i / p.w);
            };
            if (!weight(p, op, i)) {
                if (u || v || rad || a)
                    reject();
                continue;
            }
            int x = int(u) - 1, y = int(v) - 1;
            bool subpixel = rad > 15;
            rad &= 15;
            if (a != 65535 || (subpixel && rad < 2) || rad > 8 || x < rad || y < rad ||
                x + rad >= p.w || y + rad >= p.h)
                reject();
            for (int dy = -int(rad); dy <= rad; ++dy)
                for (int dx = -int(rad); dx <= rad; ++dx) {
                    int j = (y + dy) * p.w + x + dx;
                    if (!donor(p, op, base, j) || regions[i] != regions[j])
                        reject();
                }
        }
    }
}
} // namespace pw::repair
