#pragma once
#include "raster.hpp"

namespace pw::studio::detail {
// A compact, read-only k-d tree of verified foreground or background
// samples. Coordinates include image position to disambiguate repeated colors.
using Feature = std::array<float, 5>;
struct Node {
    Feature lo, hi;
    int start, end, left = -1, right = -1;
};
class Samples {
    std::vector<Feature> samples;
    std::vector<Node> nodes;
    int build(int start, int end) {
        Node n{samples[start], samples[start], start, end};
        for (int i = start + 1; i < end; ++i)
            for (int k = 0; k < 5; ++k) {
                n.lo[k] = std::min(n.lo[k], samples[i][k]);
                n.hi[k] = std::max(n.hi[k], samples[i][k]);
            }
        int idx = int(nodes.size());
        nodes.push_back(n);
        if (end - start > 12) {
            int axis = 0;
            for (int k = 1; k < 5; ++k)
                if (n.hi[k] - n.lo[k] > n.hi[axis] - n.lo[axis])
                    axis = k;
            int mid = (start + end) / 2;
            std::nth_element(samples.begin() + start, samples.begin() + mid, samples.begin() + end,
                             [axis](const Feature &a, const Feature &b) {
                                 return a[axis] != b[axis] ? a[axis] < b[axis] : a < b;
                             });
            int left = build(start, mid), right = build(mid, end);
            nodes[idx].left = left;
            nodes[idx].right = right;
        }
        return idx;
    }
    static float bound(const Node &n, const Feature &p) {
        float sum = 0;
        for (int k = 0; k < 5; ++k) {
            float d = std::clamp(p[k], n.lo[k], n.hi[k]) - p[k];
            sum += d * d;
        }
        return sum;
    }
    void search(int index, const Feature &p, int &best, float &error, int &budget) const {
        auto &n = nodes[index];
        if (n.left < 0) {
            --budget;
            for (int i = n.start; i < n.end; ++i) {
                float d = 0;
                for (int k = 0; k < 5; ++k) {
                    float t = p[k] - samples[i][k];
                    d += t * t;
                }
                if (d < error) {
                    best = i;
                    error = d;
                }
            }
            return;
        }
        int a = n.left, b = n.right;
        auto l = bound(nodes[a], p), r = bound(nodes[b], p);
        if (l > r) {
            std::swap(a, b);
            std::swap(l, r);
        }
        if (l < error)
            search(a, p, best, error, budget);
        if (budget > 0 && r < error)
            search(b, p, best, error, budget);
    }

  public:
    bool empty() const { return samples.empty(); }
    void add(Feature f) { samples.push_back(f); }
    void finish() { build(0, int(samples.size())); }
    const Feature &closest(const Feature &f) const {
        float error = 1e9f;
        int best = 0, budget = 16;
        search(0, f, best, error, budget);
        return samples[best];
    }
};
} // namespace pw::studio::detail
