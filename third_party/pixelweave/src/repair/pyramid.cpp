#include "texture.hpp"
#include "workspace/progress.hpp"
#include <limits>
#include <map>
namespace pw::repair {
using namespace std;
using studio::Pixel;
namespace {
enum { missing, known, target, split };
struct Scale {
    int w, h;
    vector<uint8_t> state;
    vector<uint32_t> region;
    vector<int> match;
    vector<Pixel> colors;
    Scale(int width, int height)
        : w(width), h(height), state(w * h), region(w * h), match(w * h, -1), colors(w * h) {}
    // Any missing input invalidates the complete filter footprint. In
    // particular a cell intersecting two materials cannot be a coarse seed.
    template <class Status>
    void reduce(int stride, Status status, const vector<uint32_t> &labels,
                const vector<Pixel> &src) {
        for (int i = 0; i < w * h; ++i) {
            int a = 2 * (i % w + (i / w) * stride);
            region[i] = labels[a];
            bool valid = true, unknown = false, mixed = false;
            for (int j : {a, a + 1, a + stride, a + stride + 1}) {
                auto kind = status(j);
                mixed |= kind == split || labels[j] != region[i];
                valid &= kind == known;
                unknown |= kind == target;
            }
            state[i] = mixed ? split : unknown ? target : valid ? known : missing;
            if (state[i] == known)
                colors[i] = (src[a] + src[a + 1] + src[a + stride] + src[a + stride + 1]) * .25f;
        }
    }
    int lift(int x, int y, int stride) const {
        int u = x / 2, v = y / 2;
        if (u >= w || v >= h)
            return -1;
        int id = match[v * w + u];
        if (id < 0)
            return -1;
        return (id / w * 2 + y % 2) * stride + id % w * 2 + x % 2;
    }
    J find(const Scale *coarse, unsigned seed) {
        vector<int> pending;
        map<uint32_t, vector<int>> pool;
        for (int i = 0; i < w * h; ++i)
            if (state[i] == target) {
                pending.push_back(i);
                pool.try_emplace(region[i]);
            }
        vector<uint8_t> center(w * h);
        for (int y = 1; y < h - 1; ++y)
            for (int x = 1; x < w - 1; ++x) {
                int i = y * w + x;
                if (state[i] != known || !pool.contains(region[i]))
                    continue;
                bool valid = true;
                for (int v = -1; v <= 1; ++v)
                    for (int u = -1; u <= 1; ++u) {
                        int j = i + v * w + u;
                        valid &= state[j] == known && region[j] == region[i];
                    }
                if (valid) {
                    center[i] = 1;
                    pool[region[i]].push_back(i);
                }
            }
        for (int pass = 0; pass < 3; ++pass) {
            if (pass)
                reverse(pending.begin(), pending.end());
            size_t done = 0;
            for (int i : pending) {
                if (!(done % 2048))
                    workspace::progress("pyramid", pass * pending.size() + done,
                                        3 * pending.size());
                ++done;
                auto &set = pool.at(region[i]);
                if (set.empty())
                    continue;
                int x = i % w, y = i / w, best = -1;
                int64_t score = numeric_limits<int64_t>::max();
                auto test = [&](int s) {
                    if (s < 0 || s >= w * h || !center[s] || region[s] != region[i] || s == best)
                        return;
                    double distance = 0;
                    int agree = 0;
                    for (int dy = max(-1, -y); dy <= min(1, h - 1 - y); ++dy)
                        for (int dx = max(-1, -x); dx <= min(1, w - 1 - x); ++dx) {
                            int d = dy * w + dx, j = i + d;
                            if (!d || region[j] != region[i])
                                continue;
                            int reference = state[j] == known ? j : match[j];
                            if (reference < 0)
                                continue;
                            distance += error(colors[reference], colors[s + d]);
                            agree += reference == s + d;
                        }
                    double u = s % w - x, v = s / w - y;
                    distance +=
                        .02 * (u * u + v * v) / (double(w) * w + double(h) * h) - .002 * agree;
                    auto rank = llround(distance * 1e8);
                    if (rank < score || (rank == score && s < best)) {
                        best = s;
                        score = rank;
                    }
                };
                test(match[i]);
                if (coarse)
                    test(coarse->lift(x, y, w));
                for (int d : {-1, 1, -w, w}) {
                    int j = i + d;
                    if (j >= 0 && j < w * h && abs(i % w - j % w) <= 1 && match[j] >= 0 &&
                        region[i] == region[j])
                        test(match[j] - d);
                }
                auto state0 = scramble(seed ^ scramble(uint32_t(i)) ^ scramble(pass));
                for (int t = 0; t < (pass ? 3 : 8); ++t) {
                    state0 = scramble(state0 + 0x9e3779b9u);
                    test(set[state0 % set.size()]);
                }
                match[i] = best;
            }
        }
        return {{"width", w},
                {"height", h},
                {"valid", count(state.begin(), state.end(), known)},
                {"targets", pending.size()},
                {"assigned", count_if(match.begin(), match.end(), [](int s) { return s >= 0; })}};
    }
};
} // namespace
J Texture::pyramid() {
    J result = J::array();
    int w = plan.w, h = plan.h;
    if (op.preview || min(w, h) < 16)
        return result;
    vector<Scale> levels;
    levels.reserve(5);
    levels.emplace_back(w / 2, h / 2);
    levels.back().reduce(
        w, [&](int i) { return eligible[i]           ? known
                               : weight(plan, op, i) ? target
                                                     : missing; },
        region, colors);
    while (levels.size() < 5 && min(levels.back().w, levels.back().h) >= 20) {
        auto &prev = levels.back();
        levels.emplace_back(prev.w / 2, prev.h / 2);
        levels.back().reduce(
            prev.w, [&](int i) { return prev.state[i]; }, prev.region, prev.colors);
    }
    Scale *coarse = nullptr;
    for (auto it = levels.rbegin(); it != levels.rend(); ++it) {
        result.push_back(it->find(coarse, scramble(it->w) ^ op.seed ^ scramble(variant)));
        coarse = &*it;
    }
    for (int i : order) {
        int s = levels.front().lift(i % w, i / w, w);
        if (s >= 0 && eligible[s] && region[s] == region[i]) {
            from[i] = s;
            ++uses[s];
        }
    }
    return result;
}
} // namespace pw::repair
