#include "delivery/delivery.hpp"
#include "texture.hpp"
#include "workspace/progress.hpp"
#include <map>
namespace pw::repair {
using namespace std;
using studio::Pixel;
namespace {
array<float, 4> kernel(float t) {
    return {-.5f * t * (1 - t) * (1 - t), 1 + t * t * (1.5f * t - 2.5f),
            .5f * t * (1 + t * (4 - 3 * t)), -.5f * t * t * (1 - t)};
}
struct Center {
    double x, y, dx, dy;
};
struct Trace {
    const vector<Point> &points;
    vector<double> lengths{0};
    explicit Trace(const Guide &guide) : points(guide.points) {
        for (size_t k = 1; k < points.size(); ++k)
            lengths.push_back(lengths.back() + hypot(points[k][0] - points[k - 1][0],
                                                     points[k][1] - points[k - 1][1]));
    }
    Center at(double arc) const {
        size_t next =
            min(points.size() - 1,
                size_t(upper_bound(lengths.begin(), lengths.end(), arc) - lengths.begin()));
        next = max(size_t(1), next);
        auto a = points[next - 1], b = points[next];
        double length = lengths[next] - lengths[next - 1];
        double x = (b[0] - a[0]) / length, y = (b[1] - a[1]) / length;
        return {a[0] + x * (arc - lengths[next - 1]), a[1] + y * (arc - lengths[next - 1]), x, y};
    }
};
struct Position {
    int base = -1;
    uint16_t fraction = 0;
};
// Quantize once, before checking the exact support used during synthesis.
Position project(const Texture &t, const Center &a, double normal, uint32_t label) {
    auto x = lround((a.x - .5 - normal * a.dy) * 64), y = lround((a.y - .5 + normal * a.dx) * 64);
    if (x < 0 || y < 0 || x >= 64 * t.plan.w || y >= 64 * t.plan.h)
        return {};
    int i = int(y / 64) * t.plan.w + int(x / 64);
    if (t.region[i] != label || t.radius[i] < 2)
        return {};
    return {i, uint16_t((x % 64) * 16 + (y % 64) * 1024)};
}
struct Section {
    double width = 1, contrast = 0, period = 0;
    int count = 0;
    J report() const {
        return {{"sigmaPx", width}, {"contrast", contrast}, {"samples", count}, {"period", period}};
    }
};
// Fit a signed stripe profile on each known end. The second moment drives
// perspective scaling, while the guide itself supplies the subpixel phase.
Section measure(const Texture &t, const Trace &trace, bool end) {
    array<double, 17> line{};
    int count = 0;
    double span = trace.lengths.back();
    for (int k = 0; k < 12; ++k) {
        double arc = min(span * .35, k + .5);
        auto center = trace.at(end ? span - arc : arc);
        int i = clamp(int(center.y), 0, t.plan.h - 1) * t.plan.w +
                clamp(int(center.x), 0, t.plan.w - 1);
        array<double, 17> values{};
        bool valid = true;
        for (int d = -8; d <= 8; ++d) {
            auto q = project(t, center, d, t.region[i]);
            if (q.base < 0) {
                valid = false;
                break;
            }
            values[d + 8] = studio::luminance(sample(t.colors, t.plan.w, q.base, q.fraction));
        }
        if (!valid)
            continue;
        for (size_t m = 0; m < line.size(); ++m)
            line[m] += values[m];
        ++count;
    }
    if (!count)
        return {};
    for (auto &v : line)
        v /= count;
    double base = (line[1] + line[2] + line[14] + line[15]) * .25;
    double contrast = line[8] - base;
    double sum = 0, moment = 0;
    for (int d = -5; d <= 5; ++d) {
        double strength =
            max(0., (line[8 + d] - base) * (contrast > 0 ? 1 : -1) - abs(contrast) * .02);
        sum += strength;
        moment += strength * d * d;
    }
    double width = sum > .01 && abs(contrast) > .015 ? clamp(sqrt(moment / sum), .6, 3.) : 1;
    int period = 0;
    double best = .08;
    for (int shift = 2; shift <= 8; ++shift) {
        double err = 0, power = 0;
        for (int j = 0; j < 17 - shift; ++j) {
            err += abs(line[j] - line[j + shift]);
            power += abs(line[j] - base) + abs(line[j + shift] - base);
        }
        if (power > .15 && err / power < best) {
            best = err / power;
            period = shift;
        }
    }
    return {width, contrast, double(period), count};
}
} // namespace
Pixel sample(const vector<Pixel> &colors, int w, int source, uint16_t fraction) {
    if (!fraction)
        return colors[source];
    auto horizontal = kernel(((fraction >> 4) & 63) / 64.f),
         vertical = kernel((fraction >> 10) / 64.f);
    Pixel sum{};
    for (int y = -1; y <= 2; ++y)
        for (int x = -1; x <= 2; ++x)
            sum = sum + colors[source + y * w + x] * (horizontal[x + 1] * vertical[y + 1]);
    sum.a = clamp(sum.a, 1 / 65535.f, 1.f);
    return sum;
}
J Texture::propagate(vector<uint16_t> &fractions) {
    J report = J::array();
    if (phase.empty())
        return report;
    fractions.resize(colors.size());
    for (size_t k = 0; k < op.guides.size(); ++k) {
        const auto &guide = op.guides[k];
        if (guide.type != "structure")
            continue;
        Trace trace(guide);
        double length = trace.lengths.back();
        auto start = measure(*this, trace, false),
             end = guide.extend ? start : measure(*this, trace, true);
        double period = guide.period > 0             ? guide.period
                        : start.period == end.period ? start.period
                                                     : 0;
        bool tapered = !guide.extend && period == 0 && start.contrast * end.contrast > .001;
        size_t written = 0, subpixel = 0, unsupported = 0;
        vector<pair<Center, double>> anchors;
        for (int j = 0; j < 16 && j + .5 < length * .4; ++j) {
            anchors.emplace_back(trace.at(j + .5), start.width);
            if (!guide.extend)
                anchors.emplace_back(trace.at(length - j - .5), end.width);
            else if (j + 16.5 < length)
                anchors.emplace_back(trace.at(j + 16.5), start.width);
        }
        // Fit coherent tangent offsets in short overlapping strips. Keeping
        // this parameter shared by adjacent pixels prevents one noisy row
        // from being stretched along the entire extrapolated curve.
        const int strip = variant == 1 ? 9 : variant == 2 ? 17 : 13;
        // The anchor marks the tangent, not the edge of the donor material.
        // Continue backwards into legal texture while checking each footprint.
        const int lead = period > 0 ? min(64, int(ceil(period * 3))) : 0;
        map<int, vector<int>> groups;
        map<int, pair<double, double>> chosen;
        double entry = length;
        if (guide.extend) {
            for (int i : order)
                if (phase[i].line == int(k)) {
                    int block = int(phase[i].arc) / strip;
                    groups[block].push_back(i);
                }
            // Estimate the signed groove profile immediately before the hole.
            // Compare a proposed strip against that measured profile, not just
            // against the unconstrained texture that it will replace.
            array<float, 33> profile{};
            array<int, 33> support{};
            if (!groups.empty() && period > 0) {
                const auto &first = groups.begin()->second;
                for (int i : first)
                    entry = min(entry, double(phase[i].arc));
                auto label = region[first.front()];
                for (int d = -16; d <= 16; ++d) {
                    for (double u = entry; u >= max(0., entry - 32); u -= 1.) {
                        auto q = project(*this, trace.at(u), d * .5, label);
                        if (q.base < 0)
                            continue;
                        profile[d + 16] += studio::luminance(
                            sample(colors, plan.w, q.base, q.fraction));
                        if (++support[d + 16] == 14)
                            break;
                    }
                    profile[d + 16] /= max(1, support[d + 16]);
                }
            }
            vector<int> hits(128 + lead);
            for (auto &[block, pixels] : groups) {
                double best = numeric_limits<double>::max();
                // Respect the original signed contour near the entrance.
                // Use more distant material only after the first full period.
                bool boundary = block * strip <= entry + period;
                for (int candidate = boundary ? 0 : -lead; candidate < 96; ++candidate) {
                    uint32_t seed = scramble(op.seed ^ scramble(variant) ^
                                             scramble(k * 177 + block) ^ scramble(candidate));
                    double step = .94 + .12 * (double(seed % 1024) / 1023);
                    double offset = candidate - step * block * strip;
                    double score = 0;
                    for (size_t j = 0; j < pixels.size(); j += 3) {
                        int i = pixels[j];
                        auto a = phase[i];
                        double u = offset + step * a.arc;
                        auto q = (u >= -lead && u <= length)
                                     ? project(*this, trace.at(u), a.distance, region[i])
                                     : Position{};
                        if (q.base < 0) {
                            score += .18;
                            continue;
                        }
                        auto value = sample(colors, plan.w, q.base, q.fraction);
                        double visual = min(.2f, error(value, colors[from[i]]));
                        score += .15 * visual + .001 * min(6, uses[q.base]);
                        int bin = clamp(int(lround(a.distance * 2)) + 16, 0, 32);
                        if (support[bin] >= 4) {
                            double residual = studio::luminance(value) - profile[bin];
                            score += 1.5 * min(.12, residual * residual);
                        }
                        if (a.arc - block * strip < 2 && chosen.contains(block - 1)) {
                            auto [prev, speed] = chosen.at(block - 1);
                            double pu = prev + speed * a.arc;
                            auto before = (pu >= -lead && pu <= length)
                                              ? project(*this, trace.at(pu), a.distance, region[i])
                                              : Position{};
                            if (before.base >= 0)
                                score += min(.4f, error(value, sample(colors, plan.w, before.base,
                                                                      before.fraction)));
                        }
                    }
                    score /= max(size_t(1), (pixels.size() + 2) / 3);
                    for (int j = 0; j < strip; ++j)
                        if (lead + candidate + j < int(hits.size()))
                            score += (boundary ? .0005 : .001) * hits[lead + candidate + j];
                    if (score < best) {
                        best = score;
                        chosen[block] = {offset, step};
                    }
                }
                auto [offset, step] = chosen.at(block);
                int startIndex = lead + int(lround(offset + step * block * strip));
                for (int j = 0; j < strip; ++j)
                    if (startIndex + j >= 0 && startIndex + j < int(hits.size()))
                        ++hits[startIndex + j];
            }
        }
        size_t done = 0;
        for (int i : order) {
            if (!(done++ % 4096))
                workspace::progress("structure", done, order.size());
            const auto a = phase[i];
            if (a.line != int(k))
                continue;
            double t = clamp(a.arc / length, 0., 1.);
            double width = lerp(start.width, end.width, t);
            if (abs(a.distance) > (period > 0 ? 8 : clamp(width * 3.25, 3., 8.)))
                continue;
            double best = numeric_limits<double>::max();
            Position selected;
            auto baseColor = colors[from[i]];
            if (guide.extend) {
                auto [offset, step] = chosen.at(int(a.arc) / strip);
                double u = offset + step * a.arc;
                if (u >= -lead && u <= length)
                    selected = project(*this, trace.at(u), a.distance, region[i]);
            }
            bool patch = selected.base >= 0;
            // Try local rotations along both anchor tangents. Every sample,
            // including the two normal gradient probes, must be supported.
            for (size_t j = 0; !patch && j < anchors.size(); ++j) {
                auto &[center, sourceWidth] = anchors[j];
                double scale = tapered ? clamp(sourceWidth / width, .5, 2.) : 1.;
                double d = a.distance * scale;
                auto q = project(*this, center, d, region[i]);
                if (q.base < 0)
                    continue;
                auto c = sample(colors, plan.w, q.base, q.fraction);
                double rank = .04 * error(baseColor, c) +
                              (guide.extend ? 0 : abs(t - double(j % 2)) * .002) +
                              min(8, uses[q.base]) * .00005;
                for (int sign : {-1, 1}) {
                    auto r = project(*this, center, d + scale * sign, region[i]);
                    if (r.base < 0) {
                        rank += .005;
                        continue;
                    }
                    auto side = sample(colors, plan.w, r.base, r.fraction);
                    double contrast = abs(studio::luminance(side) - studio::luminance(c));
                    rank += max(0., contrast - .8) * .05;
                }
                if (rank < best) {
                    selected = q;
                    best = rank;
                }
            }
            if (selected.base < 0) {
                ++unsupported;
                if (abs(a.distance) < 1)
                    throw delivery::Refusal(
                        "NO_VALID_DONOR",
                        "extend the structure into material with full interpolation support",
                        i % plan.w, i / plan.w);
                continue;
            }
            --uses[from[i]];
            from[i] = selected.base;
            ++uses[from[i]];
            fractions[i] = selected.fraction;
            subpixel += selected.fraction != 0;
            ++written;
        }
        report.push_back({{"guide", k},
                          {"start", start.report()},
                          {"end", guide.extend ? J(nullptr) : end.report()},
                          {"extrapolated", guide.extend},
                          {"strips", chosen.size()},
                          {"period", period},
                          {"perspective", tapered},
                          {"written", written},
                          {"subpixel", subpixel},
                          {"unsupportedOuter", unsupported}});
    }
    return report;
}
} // namespace pw::repair
