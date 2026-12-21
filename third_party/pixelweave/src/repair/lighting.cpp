#include "lighting.hpp"
#include "delivery/delivery.hpp"
#include "workspace/progress.hpp"
#include "workspace/workflow.hpp"
#include <limits>

namespace pw::repair {
using namespace std;
using studio::Pixel;
namespace {
struct Location {
    double d = 0, t = 0;
};
struct Segment {
    Point start;
    double x, y, length, arc;
};
struct Curve {
    vector<Segment> segments;
    double length = 0, sign = 1;
    explicit Curve(const Guide &g) {
        for (size_t k = 1; k < g.points.size(); ++k) {
            auto a = g.points[k - 1], b = g.points[k];
            double dx = b[0] - a[0], dy = b[1] - a[1], s = hypot(dx, dy);
            studio::require(s > 1e-6, "shadow segment too short");
            segments.push_back({a, dx / s, dy / s, s, length});
            length += s;
        }
        auto d = locate(g.lit[0], g.lit[1]).d;
        if (abs(d) < .25)
            throw delivery::Refusal("GUIDE_CONFLICT", "move litPoint away from the shadow line",
                                    int(g.lit[0]), int(g.lit[1]));
        sign = d < 0 ? -1 : 1;
    }
    Location locate(double x, double y) const {
        double best = numeric_limits<double>::max();
        Location result;
        for (const auto &s : segments) {
            double u = x - s.start[0], v = y - s.start[1];
            double along = u * s.x + v * s.y, normal = s.x * v - s.y * u;
            double t = clamp(along, 0., s.length), beyond = along - t;
            if ((&s == &segments.front() && along < 0) ||
                (&s == &segments.back() && along > s.length))
                beyond = 0;
            double dist = normal * normal + beyond * beyond;
            if (dist < best) {
                best = dist;
                result = {copysign(sqrt(dist), normal) * sign, (s.arc + t) / length};
            }
        }
        return result;
    }
};
double median(vector<double> values) {
    auto mid = values.begin() + values.size() / 2;
    nth_element(values.begin(), mid, values.end());
    return *mid;
}
// Logistic parameterization in native pixels. The width is exactly the
// distance between the 10% and 90% levels of the ramp.
double ramp(double distance, double width) {
    if (width < .0001)
        return distance > 0 ? 1 : distance < 0 ? 0 : .5;
    return 1 / (1 + exp(clamp(-4.394449154672439 * distance / width, -50., 50.)));
}
struct Profile {
    array<double, 3> ratio{};
    double width = 0, offset = 0, error = 0;
    size_t samples = 0;
    J report() const {
        return {{"ratio", ratio},
                {"penumbraPx", width},
                {"offsetPx", offset},
                {"meanAbsoluteResidual", error},
                {"samples", samples}};
    }
};
Profile fit(const Plan &p, const Guide &g, const Curve &curve, bool end,
            const vector<Pixel> &colors, const vector<uint8_t> &eligible,
            const vector<uint32_t> &material) {
    if (g.manual)
        return {g.ratio, g.penumbra};
    auto point = end ? g.points.back() : g.points.front();
    int w = p.w, h = p.h;
    int u = min(int(point[0]), w - 1), v = min(int(point[1]), h - 1);
    auto fail = [&](const char *why) { throw workspace::Review("SHADOW_UNRELIABLE", why, u, v); };
    struct Sample {
        double d;
        RGB color;
    };
    vector<Sample> band;
    array<vector<double>, 3> dark, lit;
    for (int y = max(0, v - 24); y <= min(h - 1, v + 24); ++y)
        for (int x = max(0, u - 24); x <= min(w - 1, u + 24); ++x) {
            int i = y * w + x;
            if (!eligible[i] || material[i] != material[v * w + u])
                continue;
            auto c = colors[i];
            if (c.a < .98f)
                continue;
            RGB rgb{c.r / c.a, c.g / c.a, c.b / c.a};
            if (*min_element(rgb.begin(), rgb.end()) < .003f ||
                *max_element(rgb.begin(), rgb.end()) > .985f)
                continue;
            auto [d, t] = curve.locate(x + .5, y + .5);
            if (abs(d) > 14 || (end ? 1 - t : t) * curve.length > min(16., curve.length * .4))
                continue;
            if (abs(d) >= 9) {
                for (size_t k = 0; k < 3; ++k)
                    (d < 0 ? dark : lit)[k].push_back(rgb[k]);
            } else
                band.push_back({d, rgb});
        }
    if (min(dark[0].size(), lit[0].size()) < 8 || band.size() < 24)
        fail("mark both shadow ends on usable, unclipped material or supply manual values");
    Profile profile;
    profile.samples = band.size() + dark[0].size() + lit[0].size();
    array<double, 3> low{}, high{};
    double contrast = 0;
    for (int k = 0; k < 3; ++k) {
        low[k] = median(dark[k]);
        high[k] = median(lit[k]);
        double r = low[k] / high[k];
        if (r < .01 || r > 1.04)
            fail("inconsistent shadow polarity, check litPoint and material");
        profile.ratio[k] = min(r, 1.);
        contrast += high[k] - low[k];
    }
    if (contrast < .045)
        fail("insufficient linear contrast at this shadow endpoint");
    vector<pair<double, double>> observation;
    size_t central = 0;
    for (auto &s : band) {
        double value = 0;
        for (int k = 0; k < 3; ++k)
            value += s.color[k] - low[k];
        observation.emplace_back(s.d, value / contrast);
        central += abs(s.d) < 2;
    }
    if (central < 6)
        fail("missing penumbra samples near the endpoint");
    double best = numeric_limits<double>::max();
    auto test = [&](double offset, double width) {
        if (width < 0 || width > 12 || abs(offset) > 4)
            return;
        double error = 0;
        for (auto [d, observed] : observation)
            error += min(.5, abs(observed - ramp(d - offset, width)));
        error = error / observation.size() + 1e-9 * abs(offset);
        if (error < best) {
            best = error;
            profile.width = width;
            profile.offset = offset;
            profile.error = error;
        }
    };
    for (int o = -8; o <= 8; ++o)
        for (int r = 0; r <= 24; ++r)
            test(.5 * o, .5 * r);
    auto initial = profile;
    for (int o = -5; o <= 5; ++o)
        for (int r = -5; r <= 5; ++r)
            test(initial.offset + .1 * o, initial.width + .1 * r);
    if (profile.error > .17 || abs(profile.offset) >= 4 || profile.width >= 12)
        fail("irregular or ambiguous shadow profile, refine the guide or use manual values");
    return profile;
}
} // namespace
Pixel Lighting::restore(int i, Pixel value) const {
    if (!gain.empty()) {
        value.r = value.r * gain[i][0] + value.a * bias[i][0];
        value.g = value.g * gain[i][1] + value.a * bias[i][1];
        value.b = value.b * gain[i][2] + value.a * bias[i][2];
    }
    if (!shadow.empty()) {
        value.r *= shadow[i][0];
        value.g *= shadow[i][1];
        value.b *= shadow[i][2];
    }
    return value;
}
Lighting normalize(const Plan &p, const Operation &op, const vector<uint32_t> &material,
                   const vector<uint8_t> &eligible, vector<Pixel> &colors) {
    Lighting field;
    field.record = {
        {"illumination", op.illumination}, {"match", op.match}, {"shadows", J::array()}};
    // All fits use the original, masked evidence. A previously fitted ramp
    // cannot create synthetic evidence for another guide.
    for (const auto &g : op.guides) {
        if (g.type != "shadow")
            continue;
        auto labelAt = [&](Point a) {
            return material[min(p.h - 1, int(a[1])) * p.w + min(p.w - 1, int(a[0]))];
        };
        if (labelAt(g.points.front()) != labelAt(g.points.back()))
            throw delivery::Refusal("GUIDE_CONFLICT",
                                    "split a shadow line at the material boundary",
                                    int(g.points.back()[0]), int(g.points.back()[1]));
        Curve curve(g);
        auto a = fit(p, g, curve, false, colors, eligible, material);
        auto b = fit(p, g, curve, true, colors, eligible, material);
        for (int k = 0; k < 3; ++k)
            if (abs(a.ratio[k] - b.ratio[k]) > .16)
                throw workspace::Review("SHADOW_UNRELIABLE",
                                        "endpoint ratios disagree, check the two anchors",
                                        int(g.points.back()[0]), int(g.points.back()[1]));
        field.record["shadows"].push_back({{"mode", g.manual ? "manual" : "auto"},
                                           {"start", a.report()},
                                           {"end", b.report()},
                                           {"litSign", curve.sign}});
        if (field.shadow.empty())
            field.shadow.resize(colors.size(), {1, 1, 1});
        field.penumbra.resize(colors.size());
        auto [u, v] = g.points.front();
        auto label = material[min(p.h - 1, int(v)) * p.w + min(p.w - 1, int(u))];
        size_t affected = 0;
        for (int y = 0; y < p.h; ++y) {
            if (!(y % 64))
                workspace::progress("shadow", y, p.h);
            for (int x = 0; x < p.w; ++x) {
                int i = y * p.w + x;
                if (material[i] != label || (!eligible[i] && !weight(p, op, i)))
                    continue;
                auto [d, t] = curve.locate(x + .5, y + .5);
                double width = lerp(a.width, b.width, t), offset = lerp(a.offset, b.offset, t);
                if (!eligible[i] && abs(d - offset) < max(width, 1.))
                    ++affected;
                if (eligible[i] && abs(d - offset) < max(5., 1.5 * width + 2))
                    field.penumbra[i] = 1;
                double light = ramp(d - offset, width);
                for (int k = 0; k < 3; ++k)
                    field.shadow[i][k] *= float(lerp(lerp(a.ratio[k], b.ratio[k], t), 1., light));
            }
        }
        if (!affected)
            throw delivery::Refusal("GUIDE_CONFLICT", "shadow does not cross this repair material",
                                    int(u), int(v));
    }
    if (!field.shadow.empty())
        for (size_t i = 0; i < colors.size(); ++i) {
            auto &s = field.shadow[i];
            if (*min_element(s.begin(), s.end()) < .005f)
                throw workspace::Review("SHADOW_UNRELIABLE",
                                        "combined shadow is too dark to normalize", int(i % p.w),
                                        int(i / p.w));
            if (!eligible[i])
                continue;
            auto &c = colors[i];
            c.r /= s[0];
            c.g /= s[1];
            c.b /= s[2];
        }
    if (op.match != "none" || op.illumination == "local")
        spatial_match(p, op, material, eligible, colors, field);
    return field;
}
} // namespace pw::repair
