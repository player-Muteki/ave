#include "trimap.hpp"
#include "parallel.hpp"
#include "samples.hpp"
#include <numeric>
#include <stdexcept>

namespace pw::studio {
using namespace std;
namespace {
using Vec = vector<double>;
using RGB = array<double, 3>;
double dot(const RGB &a, const RGB &b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
double dot(const Vec &a, const Vec &b) { return inner_product(a.begin(), a.end(), b.begin(), 0.); }
// Overlapping 3x3 windows couple at most 12 preceding pixels. Store just
// the lower half, and take known labels out of the linear system entirely.
struct Row {
    array<double, 12> values{};
    double diagonal = 0;
};
struct Neighbors {
    array<int, 12> cols{};
    int count = 0;
};
struct System {
    vector<Row> rows, factor;
    vector<Neighbors> lower;
    Vec rhs;
    explicit System(size_t n) : rows(n), lower(n), rhs(n) {}
    // Compact zeros and construct a shifted incomplete Cholesky factor.
    // A shift affects only conditioning, never the actual minimizer.
    void prepare() {
        factor.resize(rows.size());
        for (size_t i = 0; i < rows.size(); ++i) {
            auto &row = rows[i];
            auto &nb = lower[i];
            for (int k = 0; k < 12; ++k)
                if (row.values[k] != 0) {
                    row.values[nb.count] = row.values[k];
                    nb.cols[nb.count++] = nb.cols[k];
                }
        }
        for (double shift : {0., .0001, .001, .01, .1, 1., 10.}) {
            bool valid = true;
            for (size_t i = 0; i < rows.size(); ++i) {
                auto &nb = lower[i];
                auto &f = factor[i];
                double d = rows[i].diagonal + shift;
                for (int k = 0; k < nb.count; ++k) {
                    int j = nb.cols[k];
                    auto &col = lower[j];
                    double x = rows[i].values[k];
                    for (int p = 0, q = 0; p < k && q < col.count;) {
                        if (nb.cols[p] < col.cols[q])
                            ++p;
                        else if (nb.cols[p] > col.cols[q])
                            ++q;
                        else
                            x -= f.values[p++] * factor[j].values[q++];
                    }
                    f.values[k] = x * factor[j].diagonal;
                    d -= f.values[k] * f.values[k];
                }
                if (!(d > 1e-12)) {
                    valid = false;
                    break;
                }
                f.diagonal = 1 / sqrt(d);
            }
            if (valid)
                return;
        }
        throw runtime_error("could not factor matting system");
    }
    void precondition(const Vec &v, Vec &z) const {
        for (size_t i = 0; i < v.size(); ++i) {
            double x = v[i];
            auto &nb = lower[i];
            auto &f = factor[i];
            for (int k = 0; k < nb.count; ++k)
                x -= z[nb.cols[k]] * f.values[k];
            z[i] = x * f.diagonal;
        }
        for (size_t i = v.size(); i-- > 0;) {
            auto &nb = lower[i];
            auto &f = factor[i];
            z[i] *= f.diagonal;
            for (int k = 0; k < nb.count; ++k)
                z[nb.cols[k]] -= z[i] * f.values[k];
        }
    }
    void multiply(const Vec &x, Vec &y) const {
        for (size_t i = 0; i < rows.size(); ++i) {
            auto &nb = lower[i];
            auto &row = rows[i];
            double v = row.diagonal * x[i];
            for (int k = 0; k < nb.count; ++k) {
                v += x[nb.cols[k]] * row.values[k];
                y[nb.cols[k]] += x[i] * row.values[k];
            }
            y[i] = v;
        }
    }
    Vec solve(SolveStats &stats) {
        prepare();
        size_t n = rhs.size();
        Vec x(n, .5), p(n), z(n), r(n), ap(n);
        multiply(x, ap);
        for (size_t i = 0; i < n; ++i)
            r[i] = rhs[i] - ap[i];
        const double tol2 = max(1e-20, 1e-14 * dot(rhs, rhs));
        double old = 1;
        for (int step = 0; step < 1400 && dot(r, r) > tol2; ++step) {
            precondition(r, z);
            double rho = dot(r, z);
            double beta = rho / old;
            for (size_t i = 0; i < n; ++i)
                p[i] = z[i] + beta * p[i];
            multiply(p, ap);
            double t = rho / dot(p, ap);
            if (!isfinite(t))
                throw runtime_error("matting system breakdown");
            for (size_t i = 0; i < n; ++i) {
                x[i] += t * p[i];
                r[i] -= t * ap[i];
            }
            old = rho;
            stats.iterations = step + 1;
        }
        // Recompute instead of trusting the recursively updated residual.
        multiply(x, ap);
        for (size_t i = 0; i < n; ++i)
            r[i] = rhs[i] - ap[i];
        double error = dot(r, r);
        if (!isfinite(error))
            throw runtime_error("non-finite alpha solution");
        stats.rms = sqrt(error / n);
        stats.converged = error <= tol2;
        return x;
    }
};
// Levin, Lischinski and Weiss, "A Closed-Form Solution to Natural Image
// Matting". Whiten the patch with a triangular solve instead of explicitly
// inverting a covariance matrix, including for flat and nearly gray areas.
struct Window {
    array<RGB, 9> colors{};
    array<int, 9> index{}, slot{};
    int n = 0;
    struct Basis {
        RGB mean;
        double a, b, c, d, e, f;
    };
    Basis normalize(double epsilon = 1e-7) {
        RGB mean{};
        for (int i = 0; i < n; ++i)
            for (int k = 0; k < 3; ++k)
                mean[k] += colors[i][k];
        for (double &v : mean)
            v /= n;
        double xx = epsilon, yy = epsilon, zz = epsilon, xy = 0, xz = 0, yz = 0;
        for (int i = 0; i < n; ++i) {
            auto &p = colors[i];
            for (int k = 0; k < 3; ++k)
                p[k] -= mean[k];
            auto [x, y, z] = p;
            xx += x * x;
            yy += y * y;
            zz += z * z;
            xy += x * y;
            xz += x * z;
            yz += y * z;
        }
        double a = 1 / sqrt(xx), b = xy * a, c = xz * a;
        double d = 1 / sqrt(yy - b * b), e = (yz - b * c) * d;
        double f = 1 / sqrt(zz - c * c - e * e);
        for (int i = 0; i < n; ++i) {
            auto &p = colors[i];
            p[0] *= a;
            p[1] = (p[1] - p[0] * b) * d;
            p[2] = (p[2] - p[0] * c - p[1] * e) * f;
        }
        return {mean, a, b, c, d, e, f};
    }
    // Fit alpha = dot(rgb, slope) + intercept for the coarse-to-fine lift.
    Pixel affine(const vector<float> &labels) {
        auto basis = normalize(.0003);
        RGB g{};
        double avg = 0;
        for (int i = 0; i < n; ++i) {
            auto t = labels[index[i]];
            avg += t;
            for (int k = 0; k < 3; ++k)
                g[k] += t * colors[i][k];
        }
        g[2] *= basis.f;
        g[1] = (g[1] - g[2] * basis.e) * basis.d;
        g[0] = (g[0] - g[1] * basis.b - g[2] * basis.c) * basis.a;
        return {float(g[0]), float(g[1]), float(g[2]), float(avg / n - dot(g, basis.mean))};
    }
    void accumulate(System &m) {
        normalize();
        for (int i = 0; i < n; ++i) {
            int u = index[i];
            if (u < 0)
                continue;
            auto &row = m.rows[u];
            row.diagonal += 1 - 1. / n - dot(colors[i], colors[i]);
            for (int j = 0; j < n; ++j) {
                int v = index[j];
                if (v == -1 || v >= u)
                    continue;
                double weight = 1. / n + dot(colors[i], colors[j]);
                if (v == -2)
                    m.rhs[u] += weight;
                else {
                    int k = 12 + slot[j] - slot[i];
                    row.values[k] -= weight;
                    m.lower[u].cols[k] = v;
                }
            }
        }
    }
};

// Nonlocal sample pairs regularize disconnected strands and large uniform
// interiors. Their vote decays for a bad color fit or similar end points.
void add_samples(System &system, const Raster &photo, const vector<int> &ids, unsigned jobs) {
    detail::Samples fg, bg;
    int w = photo.w, h = photo.h;
    float scale = 1.5f / max(512, max(w, h));
    auto point = [&](int x, int y) {
        auto p = photo.at(x, y);
        return detail::Feature{p[0] / 65535.f, p[1] / 65535.f, p[2] / 65535.f, x * scale,
                               y * scale};
    };
    int stride = max(3, int(sqrt(w * double(h) / 80000)));
    for (int y = 0; y < h; ++y)
        for (int x = 0; x < w; ++x) {
            int i = y * w + x;
            if (ids[i] >= 0)
                continue;
            auto &tree = ids[i] == -2 ? fg : bg;
            if (tree.empty() || (x % stride == 0 && y % stride == 0) || (x && ids[i - 1] >= 0) ||
                (x + 1 < w && ids[i + 1] >= 0) || (y && ids[i - w] >= 0) ||
                (y + 1 < h && ids[i + w] >= 0))
                tree.add(point(x, y));
        }
    fg.finish();
    bg.finish();
    parallel_for(h, jobs, [&](int y) {
        for (int x = 0; x < w; ++x) {
            int u = ids[y * w + x];
            if (u < 0)
                continue;
            auto p = point(x, y), a = fg.closest(p), b = bg.closest(p);
            double ab = 0, proj = 0, d = 0;
            for (int k = 0; k < 3; ++k) {
                double h0 = double(a[k]) - b[k], t = double(p[k]) - b[k];
                ab += h0 * h0;
                proj += h0 * t;
                d += t * t;
            }
            if (ab < 1e-9)
                continue;
            double alpha = clamp(proj / ab, 0., 1.);
            double error = max(0., d - 2 * alpha * proj + alpha * alpha * ab);
            double weight = .0003 * ab / (ab + .015) * (.0002 / (.0002 + error));
            // Separated surfaces that change brightness often violate the
            // affine color model. Detect a close chromaticity match only when
            // the opposing surface has a clearly different hue.
            auto angle = [&](const detail::Feature &q) {
                double xx = 0, yy = 0, xy = 0;
                for (int k = 0; k < 3; ++k) {
                    double i = p[k], j = q[k];
                    xx += i * i;
                    yy += j * j;
                    xy += i * j;
                }
                return min(xx, yy) < .005 ? 1. : max(0., 1 - xy * xy / (xx * yy));
            };
            auto da = angle(a), db = angle(b);
            double close = min(da, db);
            if (close < 1e-7 && max(da, db) > .05) {
                double z = 1 - close * 1e7;
                double extra = 12 * z * z;
                system.rows[u].diagonal += extra;
                system.rhs[u] += extra * (da < db);
            }
            system.rows[u].diagonal += weight;
            system.rhs[u] += weight * alpha;
        }
    });
}

// Bound the sparse solve by the number of undecided pixels. Each finer
// level re-evaluates local color models on the original samples at that
// level. Interpolating alpha directly would discard high-frequency texture.
void multiscale(const Raster &photo, vector<float> &labels, unsigned jobs, SolveStats &stats,
                const vector<float> &prior, float strength) {
    int w = (photo.w + 1) / 2, h = (photo.h + 1) / 2;
    Raster coarse{w, h, photo.depth, photo.linear, vector<Sample>(w * h)};
    vector<float> low(w * h), prediction(prior.empty() ? 0 : w * h);
    parallel_for(h, jobs, [&](int y) {
        for (int x = 0; x < w; ++x) {
            int n = 0, fg = 0, bg = 0;
            array<int, 3> total{};
            float a = 0;
            for (int j = 2 * y; j < min(photo.h, 2 * y + 2); ++j)
                for (int i = 2 * x; i < min(photo.w, 2 * x + 2); ++i) {
                    int k = j * photo.w + i;
                    auto p = photo.data[k];
                    for (int c = 0; c < 3; ++c)
                        total[c] += p[c];
                    fg += labels[k] == 1;
                    bg += labels[k] == 0;
                    if (!prior.empty())
                        a += prior[k];
                    ++n;
                }
            int k = y * w + x;
            low[k] = fg == n ? 1 : bg == n ? 0 : .5f;
            for (int c = 0; c < 3; ++c)
                coarse.data[k][c] = uint16_t((total[c] + n / 2) / n);
            coarse.data[k][3] = 65535;
            if (!prior.empty())
                prediction[k] = a / n;
        }
    });
    bool collapsed = false;
    for (float label : {0.f, 1.f}) {
        if (find(low.begin(), low.end(), label) != low.end())
            continue;
        // Preserve tiny sparse strokes even if no uniform 2x2 block survives.
        bool set = false;
        for (size_t i = 0; i < labels.size(); ++i) {
            if (labels[i] != label)
                continue;
            int k = int(i / photo.w) / 2 * w + int(i % photo.w) / 2;
            if (low[k] != .5f)
                continue;
            coarse.data[k] = photo.data[i];
            low[k] = label;
            set = true;
            break;
        }
        if (!set)
            collapsed = true;
    }
    if (collapsed) {
        // Both seed classes collapsed into one block. Avoid inventing
        // labels and explicitly request review of this ambiguous result.
        if (!prior.empty())
            low = prediction;
        stats.converged = false;
    } else {
        SolveStats child;
        solve_alpha(coarse, low, jobs, child, prediction, strength);
        int size = stats.unknown;
        stats = child;
        stats.unknown = size;
    }
    ++stats.levels;
    vector<Pixel> coeff(w * h);
    parallel_for(h, jobs, [&](int y) {
        for (int x = 0; x < w; ++x) {
            Window win;
            for (int j = max(0, y - 1); j <= min(h - 1, y + 1); ++j)
                for (int i = max(0, x - 1); i <= min(w - 1, x + 1); ++i) {
                    int k = j * w + i;
                    auto s = coarse.data[k];
                    win.index[win.n] = k;
                    win.colors[win.n++] = {s[0] / 65535., s[1] / 65535., s[2] / 65535.};
                }
            coeff[y * w + x] = win.affine(low);
        }
    });
    parallel_for(photo.h, jobs, [&](int y) {
        int j = y / 2, v = clamp(j + (y % 2 ? 1 : -1), 0, h - 1);
        for (int x = 0; x < photo.w; ++x) {
            int index = y * photo.w + x;
            if (labels[index] == 0 || labels[index] == 1)
                continue;
            int i = x / 2, u = clamp(i + (x % 2 ? 1 : -1), 0, w - 1);
            auto row = [&](int k) { return mix(coeff[k * w + i], coeff[k * w + u], .25f); };
            auto c = mix(row(j), row(v), .25f);
            auto p = photo.data[index];
            float estimate = unit(c.a + (c.r * p[0] + c.g * p[1] + c.b * p[2]) / 65535.f);
            if (!prior.empty())
                estimate = lerp(estimate, prior[index], strength / (strength + .25f));
            labels[index] = estimate;
        }
    });
}
} // namespace
void solve_alpha(const Raster &photo, vector<float> &labels, unsigned jobs, SolveStats &stats,
                 const vector<float> &prior, float strength) {
    int n = 0, fg = 0, bg = 0;
    vector<int> ids(labels.size());
    for (size_t i = 0; i < labels.size(); ++i) {
        if (labels[i] <= background_seed) {
            labels[i] = 0;
            ids[i] = -1;
            ++bg;
        } else if (labels[i] >= foreground_seed) {
            labels[i] = 1;
            ids[i] = -2;
            ++fg;
        } else
            ids[i] = n++;
    }
    stats.unknown = n;
    if (!n)
        return;
    if (!fg || !bg)
        throw invalid_argument("unknown trimap needs both foreground and background labels");
    if (n > 225000) {
        vector<int>().swap(ids);
        multiscale(photo, labels, jobs, stats, prior, strength);
        return;
    }
    stats.system_size = n;
    System system(n);
    int w = photo.w, h = photo.h, sw = min(w, 3), sh = min(h, 3);
    for (int y = 0; y <= h - sh; ++y)
        for (int x = 0; x <= w - sw; ++x) {
            bool needed = false;
            for (int j = 0; j < sh; ++j)
                for (int i = 0; i < sw; ++i)
                    needed |= ids[(y + j) * w + x + i] >= 0;
            if (!needed)
                continue;
            Window win;
            for (int j = 0; j < sh; ++j)
                for (int i = 0; i < sw; ++i) {
                    int a = (y + j) * w + x + i;
                    auto s = photo.data[a];
                    win.index[win.n] = ids[a];
                    win.slot[win.n] = j * 5 + i;
                    win.colors[win.n++] = {s[0] / 65535., s[1] / 65535., s[2] / 65535.};
                }
            win.accumulate(system);
        }
    if (prior.empty())
        add_samples(system, photo, ids, jobs);
    else {
        for (size_t i = 0; i < ids.size(); ++i) {
            int u = ids[i];
            if (u < 0)
                continue;
            system.rows[u].diagonal += strength;
            system.rhs[u] += strength * double(prior[i]);
        }
    }
    auto result = system.solve(stats);
    for (size_t i = 0; i < labels.size(); ++i)
        if (ids[i] >= 0)
            labels[i] = unit(float(result[ids[i]]));
}
} // namespace pw::studio
