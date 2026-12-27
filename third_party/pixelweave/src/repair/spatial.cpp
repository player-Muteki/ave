#include "lighting.hpp"
#include "workspace/progress.hpp"
#include <map>
namespace pw::repair {
using namespace std;
using studio::Pixel;
namespace {
struct Cell {
    double x = 0, y = 0;
    array<double, 3> sum{};
    int count = 0;
    void add(double u, double v, RGB rgb) {
        x += u;
        y += v;
        for (int c = 0; c < 3; ++c)
            sum[c] += rgb[c];
        ++count;
    }
    void finish() {
        if (!count)
            return;
        x /= count;
        y /= count;
        for (auto &s : sum)
            s /= count;
    }
};
// A plane in canvas coordinates per node. Fit from sparse sufficient
// statistics, then downweight cells with large residuals once. Constant
// models are the ridge limit for one-row and one-column material patches.
RGB predict(const map<int, Cell> &cells, double x, double y) {
    array<double, 3> intercept{}, dx{}, dy{};
    for (int pass = 0; pass < 2; ++pass) {
        double weight = 0, sx = 0, sy = 0, xx = 0, xy = 0, yy = 0;
        array<double, 3> m{}, mx{}, my{};
        for (auto &[_, cell] : cells) {
            double u = cell.x - x, v = cell.y - y;
            double w = sqrt(double(cell.count)) / pow(1 + 36 * (u * u + v * v), 2);
            if (pass) {
                double error = 0;
                for (int k = 0; k < 3; ++k)
                    error += abs(cell.sum[k] - intercept[k] - dx[k] * u - dy[k] * v);
                w *= .03 / max(error, .03);
            }
            weight += w;
            sx += w * u;
            sy += w * v;
            xx += w * u * u;
            xy += w * u * v;
            yy += w * v * v;
            for (int k = 0; k < 3; ++k) {
                double z = w * cell.sum[k];
                m[k] += z;
                mx[k] += z * u;
                my[k] += z * v;
            }
        }
        xx += weight * 1e-6 - sx * sx / weight;
        xy -= sx * sy / weight;
        yy += weight * 1e-6 - sy * sy / weight;
        double det = xx * yy - xy * xy;
        for (int k = 0; k < 3; ++k) {
            double mean = m[k] / weight;
            double bx = mx[k] - sx * mean, by = my[k] - sy * mean;
            dx[k] = clamp((bx * yy - by * xy) / det, -1.5, 1.5);
            dy[k] = clamp((by * xx - bx * xy) / det, -1.5, 1.5);
            intercept[k] = mean - (dx[k] * sx + dy[k] * sy) / weight;
        }
    }
    RGB out;
    for (int k = 0; k < 3; ++k)
        out[k] = float(clamp(intercept[k], .005, 1.));
    return out;
}
struct Model {
    static constexpr int grid = 8;
    array<RGB, grid * grid> nodes{};
    map<int, Cell> cells;
    Cell average, context;
    double baseline = 0, spatial = 0;
    int held = 0;
    bool use = false;
    RGB at(double x, double y) const {
        double u = x * (grid - 1), v = y * (grid - 1);
        int l = min(int(u), grid - 2), t = min(int(v), grid - 2);
        int i = t * grid + l;
        RGB c;
        for (int k = 0; k < 3; ++k)
            c[k] = float(lerp(lerp(nodes[i][k], nodes[i + 1][k], u - l),
                              lerp(nodes[i + grid][k], nodes[i + grid + 1][k], u - l), v - t));
        return c;
    }
};
bool held(int i) { return (uint32_t(i) * 2654435761u) % 7 == 3; }
} // namespace
void spatial_match(const Plan &p, const Operation &op, const vector<uint32_t> &material,
                   const vector<uint8_t> &eligible, vector<Pixel> &colors, Lighting &field) {
    const int w = p.w, h = p.h, n = w * h;
    const bool spatial = op.match == "spatial" || op.illumination == "local";
    map<uint32_t, Model> models;
    for (int i = 0; i < n; ++i)
        if (weight(p, op, i) > 0)
            models.try_emplace(material[i]);
    auto color = [&](int i) {
        auto c = colors[i];
        return RGB{c.r / c.a, c.g / c.a, c.b / c.a};
    };
    auto usable = [&](int i) {
        return eligible[i] && colors[i].a >= .95f && models.contains(material[i]);
    };
    for (int i = 0; i < n; ++i) {
        if (!usable(i) || held(i))
            continue;
        int x = i % w, y = i / w;
        double u = (x + .5) / w, v = (y + .5) / h;
        auto &model = models.at(material[i]);
        auto rgb = color(i);
        model.average.add(u, v, rgb);
        model.cells[int(v * 24) * 24 + int(u * 24)].add(u, v, rgb);
        if ((x && weight(p, op, i - 1) && material[i] == material[i - 1]) ||
            (x + 1 < w && weight(p, op, i + 1) && material[i] == material[i + 1]) ||
            (y && weight(p, op, i - w) && material[i] == material[i - w]) ||
            (y + 1 < h && weight(p, op, i + w) && material[i] == material[i + w]))
            model.context.add(u, v, rgb);
    }
    for (auto &[label, model] : models) {
        model.average.finish();
        model.context.finish();
        for (auto &[_, cell] : model.cells)
            cell.finish();
        if (spatial && model.cells.size() >= 4) {
            constexpr int grid = Model::grid;
            for (int y = 0; y < grid; ++y)
                for (int x = 0; x < grid; ++x)
                    model.nodes[y * grid + x] =
                        predict(model.cells, x / double(grid - 1), y / double(grid - 1));
        }
    }
    for (int i = 0; i < n; ++i) {
        if (!held(i) || !usable(i))
            continue;
        auto &m = models.at(material[i]);
        if (m.cells.size() < 4 || !spatial)
            continue;
        auto rgb = color(i);
        auto estimate = m.at((i % w + .5) / w, (i / w + .5) / h);
        for (int k = 0; k < 3; ++k) {
            m.baseline += abs(m.average.sum[k] - rgb[k]);
            m.spatial += abs(estimate[k] - rgb[k]);
        }
        ++m.held;
    }
    field.record["materials"] = J::array();
    for (auto &[label, m] : models) {
        m.use = spatial && m.held >= 8 && m.spatial <= .99 * m.baseline;
        auto chosen = m.use                                        ? "spatial"
                      : m.context.count >= 8 && op.match != "none" ? "global"
                                                                   : "identity";
        int count = max(1, 3 * m.held);
        field.record["materials"].push_back({{"material", label},
                                             {"selected", chosen},
                                             {"training", m.average.count},
                                             {"heldOut", m.held},
                                             {"grid", Model::grid},
                                             {"globalMae", m.baseline / count},
                                             {"spatialMae", m.spatial / count}});
    }
    field.gain.resize(n, {1, 1, 1});
    field.bias.resize(n);
    for (int i = 0; i < n; ++i) {
        if (!(i % 65536))
            workspace::progress("match", i, n);
        if ((!eligible[i] && !weight(p, op, i)) || !models.contains(material[i]))
            continue;
        auto &m = models.at(material[i]);
        auto &c = colors[i];
        auto &g = field.gain[i], &b = field.bias[i];
        if (!m.use) {
            if (!eligible[i] && m.context.count >= 8 && op.match != "none")
                for (int k = 0; k < 3; ++k)
                    b[k] = float(clamp(m.context.sum[k] - m.average.sum[k], -.25, .25));
            continue;
        }
        auto estimate = m.at((i % w + .5) / w, (i / w + .5) / h);
        for (int k = 0; k < 3; ++k) {
            double average = m.average.sum[k];
            if (op.illumination == "local" && average > .01 && estimate[k] > .01) {
                // Bounded log illumination. Near black retain additive detail.
                g[k] = float(exp(clamp(log(estimate[k]) - log(average), -1.4, 1.4)));
            }
            b[k] = float(estimate[k] - g[k] * average);
        }
        if (eligible[i]) {
            c.r = (c.r - b[0] * c.a) / g[0];
            c.g = (c.g - b[1] * c.a) / g[1];
            c.b = (c.b - b[2] * c.a) / g[2];
        }
    }
}
} // namespace pw::repair
