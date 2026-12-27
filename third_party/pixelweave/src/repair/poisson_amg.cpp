#include "poisson_amg.hpp"
#include <algorithm>
#include <cmath>
#include <numeric>
#include <stdexcept>
#include <tuple>

namespace pw::repair {
using namespace std;
using studio::Pixel;

namespace {
float pixel_linf(Pixel x) { return max({abs(x.r), abs(x.g), abs(x.b)}); }
} // namespace

void PoissonRow::add(int id, int value) {
    for (int k = 0; k < count; ++k)
        if (edges[k].to == id) {
            edges[k].weight += value;
            return;
        }
    if (count == 4)
        throw logic_error("non-grid adjacency");
    edges[count++] = {id, value};
}

struct PoissonAMG::Level {
    vector<PoissonRow> a;
    vector<int> parent;
    vector<Pixel> b, u;
    unique_ptr<Level> coarse;

    explicit Level(size_t n) : a(n), b(n), u(n) {}

    void build(int depth) {
        if (a.size() <= 40 || depth <= 0)
            return;
        // Form P^T A P with piecewise-constant interpolation. A hard material line
        // stays a cut even if it falls inside a single coarse grid cell.
        vector<int> ids(a.size());
        iota(ids.begin(), ids.end(), 0);
        auto key = [&](int k) { return tuple{a[k].material, a[k].y / 2, a[k].x / 2}; };
        sort(ids.begin(), ids.end(), [&](int i, int j) { return key(i) < key(j); });
        parent.resize(ids.size());
        int count = 0, last = -1;
        for (int i : ids) {
            if (last < 0 || key(last) != key(i))
                ++count;
            parent[i] = count - 1;
            last = i;
        }
        if (size_t(count) == a.size())
            return;
        coarse = make_unique<Level>(size_t(count));
        for (size_t i = 0; i < a.size(); ++i) {
            auto &r = a[i], &t = coarse->a[size_t(parent[i])];
            t.x = r.x / 2;
            t.y = r.y / 2;
            t.material = r.material;
            t.diagonal += r.diagonal;
            for (int k = 0; k < r.count; ++k) {
                auto [j, w] = r.edges[k];
                if (parent[i] == parent[size_t(j)])
                    t.diagonal -= float(w);
                else
                    t.add(parent[size_t(j)], w);
            }
        }
        coarse->build(depth - 1);
    }

    Pixel residual(int i) const {
        const auto &row = a[size_t(i)];
        Pixel sum = b[size_t(i)] + u[size_t(i)] * (-row.diagonal);
        for (int k = 0; k < row.count; ++k) {
            auto [j, w] = row.edges[k];
            sum = sum + u[size_t(j)] * float(w);
        }
        return sum;
    }

    void smooth(bool reverse) {
        const int n = int(a.size());
        for (int k = 0; k < n; ++k) {
            const int i = reverse ? n - 1 - k : k;
            if (a[size_t(i)].diagonal > 0.0f)
                u[size_t(i)] = u[size_t(i)] + residual(i) * (1.0f / a[size_t(i)].diagonal);
        }
    }

    void direct() {
        const int n = int(a.size());
        if (n <= 0)
            return;
        array<array<double, 43>, 40> matrix{};
        for (int i = 0; i < n; ++i) {
            auto &row = matrix[size_t(i)];
            row[size_t(i)] = double(a[size_t(i)].diagonal);
            for (int j = 0; j < a[size_t(i)].count; ++j)
                row[size_t(a[size_t(i)].edges[j].to)] = -double(a[size_t(i)].edges[j].weight);
            row[size_t(n)] = double(b[size_t(i)].r);
            row[size_t(n + 1)] = double(b[size_t(i)].g);
            row[size_t(n + 2)] = double(b[size_t(i)].b);
        }
        for (int i = 0; i < n; ++i) {
            const double piv = matrix[size_t(i)][size_t(i)];
            if (fabs(piv) <= 1e-18)
                continue;
            const double scale = 1.0 / piv;
            for (int k = i; k < n + 3; ++k)
                matrix[size_t(i)][size_t(k)] *= scale;
            for (int j = 0; j < n; ++j)
                if (j != i) {
                    const double f = matrix[size_t(j)][size_t(i)];
                    for (int k = i; k < n + 3; ++k)
                        matrix[size_t(j)][size_t(k)] -= f * matrix[size_t(i)][size_t(k)];
                }
        }
        for (int i = 0; i < n; ++i)
            u[size_t(i)] = {float(matrix[size_t(i)][size_t(n)]),
                            float(matrix[size_t(i)][size_t(n + 1)]),
                            float(matrix[size_t(i)][size_t(n + 2)]), 0.0f};
    }

    void cycle() {
        if (a.size() <= 40)
            return direct();
        smooth(false);
        smooth(false);
        if (coarse) {
            fill(coarse->b.begin(), coarse->b.end(), Pixel{});
            fill(coarse->u.begin(), coarse->u.end(), Pixel{});
            for (size_t i = 0; i < a.size(); ++i)
                coarse->b[size_t(parent[i])] = coarse->b[size_t(parent[i])] + residual(int(i));
            coarse->cycle();
            for (size_t i = 0; i < a.size(); ++i)
                u[i] = u[i] + coarse->u[size_t(parent[i])];
        }
        smooth(true);
        smooth(true);
    }
};

PoissonAMG::PoissonAMG(size_t n) : root_(make_unique<Level>(n)) {}
PoissonAMG::~PoissonAMG() = default;
PoissonAMG::PoissonAMG(PoissonAMG &&) noexcept = default;
PoissonAMG &PoissonAMG::operator=(PoissonAMG &&) noexcept = default;

size_t PoissonAMG::size() const { return root_->a.size(); }
PoissonRow &PoissonAMG::row(size_t i) { return root_->a[i]; }
Pixel &PoissonAMG::rhs(size_t i) { return root_->b[i]; }
Pixel &PoissonAMG::solution(size_t i) { return root_->u[i]; }

void PoissonAMG::build(int max_depth) { root_->build(max_depth); }

PoissonSolveResult PoissonAMG::solve(float tol, int max_iters,
                                     const function<void(int, int)> &progress_cb) {
    PoissonSolveResult res;
    if (root_->a.empty())
        return res;
    int iterations = 0;
    float residual = 0.0f;
    do {
        if (progress_cb)
            progress_cb(iterations, max_iters);
        root_->cycle();
        residual = 0.0f;
        for (size_t k = 0; k < root_->a.size(); ++k)
            residual = max(residual, pixel_linf(root_->residual(int(k))));
        ++iterations;
    } while (isfinite(residual) && residual > tol && iterations < max_iters);
    int levels = 1;
    for (auto *layer = root_->coarse.get(); layer; layer = layer->coarse.get())
        ++levels;
    res.u = std::move(root_->u);
    res.residual_linf = residual;
    res.iterations = iterations;
    res.levels = levels;
    return res;
}

} // namespace pw::repair
