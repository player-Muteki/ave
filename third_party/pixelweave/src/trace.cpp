#include "outline.hpp"
#include <algorithm>
#include <cmath>
#include <numeric>
#include <stdexcept>

namespace pw {
namespace {
using namespace std;
struct Bin {
    uint64_t count = 0;
    array<uint64_t, 3> sum{};
};
struct Cluster {
    vector<int> ids;
    double score = 0;
    int axis = 0;
    void evaluate(const vector<Bin> &bins) {
        double n = 0;
        array<double, 3> s{}, q{};
        for (auto i : ids) {
            auto &b = bins[i];
            n += b.count;
            for (int j = 0; j < 3; ++j) {
                s[j] += b.sum[j];
                q[j] += double(b.sum[j]) * b.sum[j] / b.count;
            }
        }
        score = 0;
        if (ids.size() < 2)
            return;
        for (int j = 0; j < 3; ++j) {
            double var = q[j] - s[j] * s[j] / n;
            if (var > score) {
                axis = j;
                score = var;
            }
        }
    }
};
int index_of(Color c) { return ((c >> 9) & 0x7c00) | ((c >> 6) & 0x3e0) | ((c >> 3) & 31); }
Palette quantize(const Image &im, int limit) {
    vector<Bin> bins(32768);
    for (Color c : im.pixels) {
        if ((c >> 24) != 255)
            throw invalid_argument("trace mode requires an opaque PNG");
        auto &b = bins[index_of(c)];
        ++b.count;
        for (int j = 0; j < 3; ++j)
            b.sum[j] += (c >> (8 * j)) & 255;
    }
    vector<Cluster> groups(1);
    for (int i = 0; i < 32768; ++i)
        if (bins[i].count)
            groups[0].ids.push_back(i);
    groups[0].evaluate(bins);
    const int occupied = int(groups[0].ids.size());
    // Retain a few slots for poorly represented colors, but never sacrifice
    // an exact palette when each occupied bin already has its own slot.
    int reserve = occupied > limit ? min(8, limit / 8) : 0;
    while (int(groups.size()) < limit - reserve) {
        auto &g = *max_element(groups.begin(), groups.end(),
                               [](auto &a, auto &b) { return a.score < b.score; });
        if (!g.score)
            break;
        auto &ids = g.ids;
        sort(ids.begin(), ids.end(), [&](int a, int b) {
            auto left = bins[a].sum[g.axis] * bins[b].count;
            auto right = bins[b].sum[g.axis] * bins[a].count;
            return left == right ? a < b : left < right;
        });
        uint64_t total = 0, acc = 0;
        for (int i : ids)
            total += bins[i].count;
        size_t cut = 0;
        do {
            acc += bins[ids[cut++]].count;
        } while (cut + 1 < ids.size() && acc * 2 < total);
        Cluster next;
        next.ids.assign(ids.begin() + cut, ids.end());
        ids.resize(cut);
        g.evaluate(bins);
        next.evaluate(bins);
        groups.push_back(std::move(next));
    }
    Palette p;
    vector<int> map(32768);
    for (auto &g : groups) {
        Bin b;
        for (auto i : g.ids) {
            map[i] = int(p.colors.size());
            b.count += bins[i].count;
            for (int j = 0; j < 3; ++j)
                b.sum[j] += bins[i].sum[j];
        }
        Color c = 0xff000000;
        for (int j = 0; j < 3; ++j)
            c |= Color((b.sum[j] + b.count / 2) / b.count) << (8 * j);
        p.colors.push_back(c);
    }
    auto distance = [](const Bin &bin, Color c, double chroma) {
        double sum = 0, sq = 0;
        for (int j = 0; j < 3; ++j) {
            double d = double(bin.sum[j]) / bin.count - ((c >> (8 * j)) & 255);
            sum += d;
            sq += d * d;
        }
        // Remove the projection onto the neutral (1,1,1) axis to measure hue differences.
        return sq + chroma * (sq - sum * sum / 3);
    };
    // Weighted farthest-point seeds rescue small, distinct color regions
    // without allocating the entire palette to low-frequency outliers.
    vector<double> nearest(bins.size(), 1e9);
    size_t first = 0;
    for (int seed = 0; seed < reserve; ++seed) {
        double top = -1;
        int winner = 0;
        for (int i = 0; i < 32768; ++i) {
            auto &b = bins[i];
            if (!b.count)
                continue;
            for (size_t k = first; k < p.colors.size(); ++k) {
                double dist = distance(b, p.colors[k], 10);
                nearest[i] = min(nearest[i], dist);
            }
            double score = nearest[i] * log1p(b.count);
            if (score > top) {
                top = score;
                winner = i;
            }
        }
        first = p.colors.size();
        auto &b = bins[winner];
        Color c = 0xff000000;
        for (int j = 0; j < 3; ++j)
            c |= Color((b.sum[j] + b.count / 2) / b.count) << (8 * j);
        p.colors.push_back(c);
    }
    // Lloyd refinement on occupied bins. Give rare hues enough influence
    // to retain details such as irises against a nearly neutral backdrop.
    for (int iteration = 0; iteration < 8; ++iteration) {
        vector<Bin> centers(p.colors.size());
        for (int i = 0; i < 32768; ++i) {
            auto &b = bins[i];
            if (!b.count)
                continue;
            double best = 1e9;
            for (int k = 0; k < int(p.colors.size()); ++k) {
                double dist = distance(b, p.colors[k], 2);
                if (dist < best) {
                    best = dist;
                    map[i] = k;
                }
            }
            auto &dst = centers[map[i]];
            auto weight = uint64_t(ceil(sqrt(double(b.count))));
            dst.count += weight;
            for (int j = 0; j < 3; ++j)
                dst.sum[j] += (b.sum[j] * weight + b.count / 2) / b.count;
        }
        for (size_t k = 0; k < centers.size(); ++k) {
            auto &b = centers[k];
            if (!b.count)
                continue;
            Color c = 0xff000000;
            for (int j = 0; j < 3; ++j)
                c |= Color((b.sum[j] + b.count / 2) / b.count) << (8 * j);
            p.colors[k] = c;
        }
    }
    for (auto c : im.pixels)
        p.labels.push_back(map[index_of(c)]);
    return p;
}
Image bilateral(const Image &im) {
    Image result = im;
    for (int y = 0; y < im.h; ++y)
        for (int x = 0; x < im.w; ++x) {
            Color center = im.at(x, y);
            int sum[3]{}, weight = 0;
            for (int j = max(0, y - 2); j <= min(im.h - 1, y + 2); ++j)
                for (int i = max(0, x - 2); i <= min(im.w - 1, x + 2); ++i) {
                    Color c = im.at(i, j);
                    int d = difference(c, center);
                    int w = max(0, 42 - d) * (10 - (x - i) * (x - i) - (y - j) * (y - j));
                    weight += w;
                    for (int k = 0; k < 3; ++k)
                        sum[k] += w * ((c >> (8 * k)) & 255);
                }
            Color c = center & 0xff000000;
            for (int k = 0; k < 3; ++k)
                c |= Color((sum[k] + weight / 2) / weight) << (8 * k);
            result.pixels[y * im.w + x] = c;
        }
    return result;
}
// Alternating sweeps minimize a local color + boundary-length cost.
void regularize(Palette &p, const Image &im) {
    for (int sweep = 0; sweep < 4; ++sweep)
        for (int t = 0; t < int(p.labels.size()); ++t) {
            int i = sweep % 2 ? int(p.labels.size()) - 1 - t : t;
            int x = i % im.w, y = i / im.w;
            int labels[5] = {p.labels[i]};
            int n = 1;
            if (x)
                labels[n++] = p.labels[i - 1];
            if (x + 1 < im.w)
                labels[n++] = p.labels[i + 1];
            if (y)
                labels[n++] = p.labels[i - im.w];
            if (y + 1 < im.h)
                labels[n++] = p.labels[i + im.w];
            int best = 1000000;
            for (int a = 0; a < n; ++a) {
                if (a && labels[a] == labels[0])
                    continue;
                int cost = 0;
                for (int b = 1; b < n; ++b)
                    if (labels[b] != labels[a])
                        cost += 360;
                for (int k : {0, 8, 16}) {
                    int delta =
                        int((p.colors[labels[a]] >> k) & 255) - int((im.pixels[i] >> k) & 255);
                    cost += delta * delta;
                }
                if (cost < best) {
                    best = cost;
                    p.labels[i] = labels[a];
                }
            }
        }
}
} // namespace
std::string trace(const Image &im, int palette, double simplify) {
    auto strict = flat(im, palette);
    if (!strict.empty())
        return strict;
    if (im.w <= 32 || im.h <= 32)
        simplify = 0;
    if (simplify == 0)
        return outlines(im, quantize(im, palette), 0);
    auto filtered = bilateral(im);
    Palette p = quantize(filtered, palette);
    regularize(p, filtered);
    auto result = outlines(im, p, simplify);
    if (result.empty())
        return outlines(im, quantize(im, palette), 0);
    return result;
}
} // namespace pw
