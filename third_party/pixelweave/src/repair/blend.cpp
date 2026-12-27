#include "blend.hpp"
#include "poisson_amg.hpp"
#include "texture.hpp"
#include "workspace/progress.hpp"
#include "workspace/workflow.hpp"

namespace pw::repair {
using namespace std;
using studio::Pixel;
namespace {
template <class F> void neighbors(int i, int w, int h, F f) {
    if (i % w)
        f(i - 1);
    if (i >= w)
        f(i - w);
    if (i % w < w - 1)
        f(i + 1);
    if (i < w * (h - 1))
        f(i + w);
}
float norm(Pixel x) { return max({abs(x.r), abs(x.g), abs(x.b)}); }
vector<Pixel> solve(const Blend &s, const vector<int> &index, J &audit) {
    const auto &order = s.order;
    PoissonAMG system(order.size());
    int w = s.plan.w, h = s.plan.h;
    size_t boundaries = 0;
    for (size_t k = 0; k < order.size(); ++k) {
        int i = order[k], source = s.from[i];
        auto &row = system.row(k);
        row.x = i % w;
        row.y = i / w;
        row.material = s.region[i];
        row.diagonal = .45f;
        neighbors(i, w, h, [&](int j) {
            if (s.region[j] != s.region[i])
                return;
            if (index[j] >= 0) {
                row.diagonal++;
                row.add(index[j], 1);
            } else if (s.legal[j] && s.radius[source] && (s.fractions.empty() || !s.fractions[i])) {
                // Both ends of this source gradient are in the proven
                // support. No coordinate extrapolation across an exclusion.
                auto error = s.colors[j] + s.colors[source + (j - i)] * (-1);
                float scale = min(1.f, .12f / max(norm(error), 1e-6f));
                error.a = 0;
                system.rhs(k) = system.rhs(k) + error * scale;
                row.diagonal++;
                ++boundaries;
            }
        });
    }
    system.build(5);
    auto res = system.solve(1e-6f, 32, [](int it, int mx) {
        workspace::progress("screened-poisson", it, mx);
    });
    if (!isfinite(res.residual_linf) || res.residual_linf > 1e-6f)
        throw workspace::Review("SOLVER_UNRELIABLE", "screened solve failed to converge");
    audit["solver"] = {{"screen", .45},
                       {"boundaryEdges", boundaries},
                       {"residualLinf", res.residual_linf},
                       {"iterations", res.iterations},
                       {"levels", res.levels},
                       {"space", "normalized-linear"}};
    return std::move(res.u);
}
// Undecimated Laplacian pyramid of (old - reconstructed) in the transition
// band. The old image has no samples at all in the core at any resolution.
void multiband(const Blend &s, const vector<int> &index, vector<Pixel> &result, J &audit) {
    const auto &order = s.order;
    int w = s.plan.w, h = s.plan.h;
    vector<Pixel> low(order.size()), temp(order.size()), blur(order.size());
    vector<float> old(order.size());
    size_t transition = 0;
    for (size_t k = 0; k < order.size(); ++k) {
        int i = order[k];
        old[k] = 1 - weight(s.plan, s.op, i);
        if (old[k] > 0) {
            low[k] = s.previous.pixel(i % w, i / w) + result[k] * (-1);
            ++transition;
        }
    }
    audit["transition"] = transition;
    audit["bands"] = transition ? 4 : 1;
    if (!transition)
        return;
    auto smooth = [&](const vector<Pixel> &input, vector<Pixel> &output, int stride, int axis) {
        for (size_t k = 0; k < order.size(); ++k) {
            if (!old[k])
                continue;
            int i = order[k];
            Pixel sum = input[k] * 2;
            int count = 2;
            for (int sign : {-1, 1}) {
                int j = i;
                bool allowed = true;
                for (int step = 0; step < stride; ++step) {
                    int next = j + axis * sign;
                    if (next < 0 || next >= w * h || (axis == 1 && j / w != next / w) ||
                        index[next] < 0 || !old[index[next]] || s.region[next] != s.region[i]) {
                        allowed = false;
                        break;
                    }
                    j = next;
                }
                if (allowed) {
                    sum = sum + input[index[j]];
                    ++count;
                }
            }
            output[k] = sum * (1.f / count);
        }
    };
    for (int stride : {1, 2, 4}) {
        smooth(low, temp, stride, 1);
        smooth(temp, blur, stride, w);
        for (size_t k = 0; k < order.size(); ++k) {
            if (!old[k])
                continue;
            float alpha = studio::unit(.5f + (old[k] - .5f) * (1 + 2.f / stride));
            result[k] = result[k] + (low[k] + blur[k] * (-1)) * alpha;
        }
        low.swap(blur);
    }
    for (size_t k = 0; k < order.size(); ++k)
        if (old[k]) {
            result[k] = result[k] + low[k] * old[k];
            int i = order[k];
            float src = s.previous.data[i][3] / 65535.f;
            result[k].a = s.plan.gate.lock_alpha ? src : lerp(s.colors[s.from[i]].a, src, old[k]);
        }
}
} // namespace

vector<Pixel> Blend::compose(J &stats) const {
    stats = {{"mode", op.blend}};
    vector<int> index;
    if (op.blend != "feather") {
        index.resize(from.size(), -1);
        for (size_t k = 0; k < order.size(); ++k)
            index[order[k]] = int(k);
    }
    vector<Pixel> result =
        op.blend == "multiband-screened" ? solve(*this, index, stats) : vector<Pixel>(order.size());
    for (size_t k = 0; k < order.size(); ++k) {
        int i = order[k];
        Pixel sample = light.restore(
            i, repair::sample(colors, plan.w, from[i], fractions.empty() ? 0 : fractions[i]) +
                   result[k]);
        if (plan.gate.lock_alpha)
            sample = sample * ((previous.data[i][3] / 65535.f) / sample.a);
        float amount = weight(plan, op, i);
        if (op.blend == "feather" && amount < 1)
            sample = studio::mix(previous.pixel(i % plan.w, i / plan.w), sample, amount);
        result[k] = sample;
    }
    if (op.blend != "feather")
        multiband(*this, index, result, stats);
    size_t clipped = 0;
    for (auto v : result) {
        if (!isfinite(v.r + v.g + v.b + v.a))
            throw workspace::Review("SOLVER_UNRELIABLE", "non-finite reconstruction");
        clipped += min({v.r, v.g, v.b}) < 0 || max({v.r, v.g, v.b}) > v.a;
    }
    stats["clippedPixels"] = clipped;
    return result;
}
} // namespace pw::repair
