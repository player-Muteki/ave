#include "delivery/delivery.hpp"
#include "repair.hpp"
#include <limits>

namespace pw::repair {
using namespace std;
using delivery::Refusal;
using studio::coverage;
using studio::require;
namespace {
uint32_t integral(const J &j, uint32_t low, uint32_t high) {
    require(j.is_number_integer() && j >= low && j <= high, "invalid unsigned integer");
    return j.get<uint32_t>();
}
bool edge(Point p, int w, int h) { return p[0] == 0 || p[1] == 0 || p[0] == w || p[1] == h; }
double side(Point a, Point b, Point c) {
    return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}
bool intersects(Point a, Point b, Point c, Point d) {
    for (int k : {0, 1})
        if (max(a[k], b[k]) < min(c[k], d[k]) || max(c[k], d[k]) < min(a[k], b[k]))
            return false;
    return side(a, b, c) * side(a, b, d) <= 0 && side(c, d, a) * side(c, d, b) <= 0;
}
Guide guide(const J &value, int w, int h) {
    Guide g;
    g.type = value.at("type").get<string>();
    if (g.type == "shadow") {
        studio::fields(value,
                       {"type", "points", "curve", "litPoint", "mode", "ratio", "penumbraPx"});
        auto &lit = value.at("litPoint");
        require(lit.is_array() && lit.size() == 2, "expected a point on the illuminated side");
        g.lit = lit.get<Point>();
        require(g.lit[0] >= 0 && g.lit[0] <= w && g.lit[1] >= 0 && g.lit[1] <= h,
                "litPoint off canvas");
        g.manual = value.at("mode") == "manual";
        if (g.manual) {
            auto &r = value.at("ratio");
            require(r.is_array() && r.size() == 3, "expected linear RGB shadow ratio");
            g.ratio = r.get<array<double, 3>>();
            for (double c : g.ratio)
                require(c >= .01 && c <= 1, "shadow ratio outside 0.01..1");
            g.penumbra = value.at("penumbraPx").get<double>();
            require(g.penumbra >= 0 && g.penumbra <= 256, "penumbra outside 0..256 pixels");
        } else
            require(value.at("mode") == "auto" && !value.contains("ratio") &&
                        !value.contains("penumbraPx"),
                    "conflicting shadow parameters");
    } else {
        studio::fields(value, {"type", "points", "curve", "period", "anchors", "continuation"});
        if (value.contains("continuation")) {
            require(g.type == "structure" && value.at("continuation") == "from-start",
                    "expected structure continuation from-start");
            g.extend = true;
        }
        require(g.type == "structure" || g.type == "barrier", "unknown guide type");
    }
    auto &points = value.at("points");
    require(points.is_array() && points.size() >= 2 && points.size() <= 128,
            "invalid guide point count");
    for (const auto &p : points) {
        require(p.is_array() && p.size() == 2 && p[0].is_number() && p[1].is_number(),
                "expected guide [x,y]");
        Point xy = {p[0].get<double>(), p[1].get<double>()};
        require(xy[0] >= 0 && xy[0] <= w && xy[1] >= 0 && xy[1] <= h, "guide off canvas");
        require(g.points.empty() || g.points.back() != xy, "coincident guide points");
        g.points.push_back(xy);
    }
    if (value.contains("period")) {
        g.period = value.at("period").get<double>();
        require(g.type == "structure" && g.period >= 1 && g.period <= 32767, "invalid period");
    }
    if (value.contains("curve")) {
        require(value.at("curve") == "cubic" && points.size() == 4,
                "expected cubic with four points");
        auto control = g.points;
        g.points.clear();
        for (int i = 0; i <= 128; ++i) {
            double t = i / 128., s = 1 - t;
            Point xy{};
            for (int k : {0, 1})
                xy[k] = s * s * s * control[0][k] + 3 * s * s * t * control[1][k] +
                        3 * s * t * t * control[2][k] + t * t * t * control[3][k];
            require(g.points.empty() || g.points.back() != xy, "degenerate curve");
            g.points.push_back(xy);
        }
    }
    if (value.contains("anchors")) {
        auto &anchors = value.at("anchors");
        require(g.type == "structure" && anchors.is_array() && anchors.size() == 2,
                "expected start and end structure anchors");
        for (int k : {0, 1}) {
            require(anchors[k].is_array() && anchors[k].size() == 2, "invalid structure anchor");
            auto a = anchors[k].get<Point>();
            require(a[0] >= 0 && a[1] >= 0 && a[0] <= w && a[1] <= h, "anchor off canvas");
            if (k == 0 && g.points.front() != a)
                g.points.insert(g.points.begin(), a);
            if (k == 1 && g.points.back() != a)
                g.points.push_back(a);
        }
    }
    auto &v = g.points;
    bool closed = v.front() == v.back();
    if (g.type == "barrier" && !(closed || (edge(v.front(), w, h) && edge(v.back(), w, h))))
        throw Refusal("GUIDE_CONFLICT", "extend barrier ends to canvas edges or close the loop",
                      int(v.front()[0]), int(v.front()[1]));
    if (closed && v.size() < 4)
        throw Refusal("GUIDE_CONFLICT", "barrier has no interior");
    for (size_t i = 1; i < v.size(); ++i)
        for (size_t j = i + 2; j < v.size(); ++j)
            if (!(closed && i == 1 && j == v.size() - 1) &&
                intersects(v[i - 1], v[i], v[j - 1], v[j]))
                throw Refusal("GUIDE_CONFLICT", "self-intersecting guide", int(v[j][0]),
                              int(v[j][1]));
    return g;
}
// Complete an open boundary along the canvas perimeter, outside the pixel
// centers. Even-odd scan conversion avoids holes at shallow or vertical edges.
void partition(vector<uint32_t> &labels, vector<Point> poly, int w, int h, unsigned bit) {
    auto arc = [&](Point p) {
        if (p[1] == 0)
            return p[0];
        if (p[0] == w)
            return w + p[1];
        if (p[1] == h)
            return 2 * w + h - p[0];
        return 2 * (w + h) - p[1];
    };
    if (poly.front() != poly.back()) {
        double a = arc(poly.back()), b = arc(poly.front());
        if (b < a)
            b += 2 * (w + h);
        for (int round : {0, 1})
            for (Point corner : {Point{double(w), 0}, Point{double(w), double(h)},
                                 Point{0, double(h)}, Point{0, 0}}) {
                double s = arc(corner) + (round + (corner == Point{0, 0})) * 2 * (w + h);
                if (a < s && s < b)
                    poly.push_back(corner);
            }
        poly.push_back(poly.front());
    }
    vector<double> xs;
    for (int y = 0; y < h; ++y) {
        double center = y + .5;
        xs.clear();
        for (size_t j = 1; j < poly.size(); ++j) {
            auto a = poly[j - 1], b = poly[j];
            if ((a[1] > center) != (b[1] > center))
                xs.push_back(a[0] + (center - a[1]) * (b[0] - a[0]) / (b[1] - a[1]));
        }
        sort(xs.begin(), xs.end());
        if (xs.size() % 2)
            throw Refusal("GUIDE_CONFLICT", "ambiguous boundary");
        for (size_t j = 0; j < xs.size(); j += 2) {
            int left = clamp(int(ceil(xs[j] - .5)), 0, w),
                right = clamp(int(ceil(xs[j + 1] - .5)), 0, w);
            for (int x = left; x < right; ++x)
                labels[y * w + x] |= 1u << bit;
        }
    }
}
} // namespace
Plan compile(const Raster &base, const J &request, const Lookup &lookup) {
    Plan p{};
    p.w = base.w;
    p.h = base.h;
    p.threads = integral(request.contains("threads") ? request.at("threads") : J(1), 1, 32);
    auto mask = [&](const J &v, const string &key, bool binary = false) -> Asset {
        if (!v.contains(key))
            return {};
        auto name = v.at(key).get<string>();
        studio::valid_name(name);
        auto a = lookup(name);
        require(a && a->w == p.w && a->h == p.h, "mask dimensions disagree");
        for (auto s : a->data) {
            require(s[0] == s[1] && s[1] == s[2], "expected grayscale mask");
            if (binary)
                require(coverage(s) == 0 || coverage(s) == 1, "expected binary mask");
        }
        return a;
    };
    auto rectangle = [&](const J &r) -> studio::Rect {
        require(r.is_array() && r.size() == 4, "expected rectangle [x,y,w,h]");
        auto x = integral(r[0], 0, p.w - 1), y = integral(r[1], 0, p.h - 1);
        return {int(x), int(y), int(integral(r[2], 1, p.w - x)), int(integral(r[3], 1, p.h - y))};
    };
    p.gate.region = request.contains("region") ? rectangle(request.at("region")) : base.bounds();
    p.gate.mask = mask(request, "mask");
    require(bool(p.gate.mask), "an explicit authorization mask is required");
    p.gate.protect = mask(request, "protect", true);
    p.gate.lock_alpha = request.value("lockAlpha", true);
    p.blocked.resize(base.data.size());
    // Annotations restrict all donor reads. They never extend write permission.
    if (request.contains("excludeRects")) {
        const auto &boxes = request.at("excludeRects");
        require(boxes.is_array() && !boxes.empty() && boxes.size() <= 64,
                "expected 1..64 exclusion rectangles");
        for (const auto &box : boxes) {
            auto r = rectangle(box);
            for (int y = r.y; y < r.y + r.h; ++y)
                fill_n(p.blocked.begin() + y * p.w + r.x, r.w, 1);
        }
    }
    if (request.contains("removal")) {
        const auto &r = request.at("removal");
        studio::fields(r, {"sensitiveMask", "marginPx", "method", "completeCoverage",
                           "counterfactual", "color"});
        auto zone = mask(r, "sensitiveMask", true);
        require(bool(zone), "sensitive mask required");
        const int margin = integral(r.at("marginPx"), 0, 32767);
        if (r.at("completeCoverage") != true || r.at("counterfactual") != true)
            throw Refusal("PRIVACY_UNPROVEN", "coverage and counterfactual checks are mandatory");
        if (r.at("method") == "solid") {
            const auto &rgb = r.at("color");
            require(rgb.is_array() && rgb.size() == 3, "expected opaque RGB8 triplet");
            studio::Sample value{0, 0, 0, 65535};
            for (int k = 0; k < 3; ++k)
                value[k] = uint16_t(integral(rgb[k], 0, 255) * 257);
            p.solid = value;
        } else
            require(r.at("method") == "isolated-inpaint" && !r.contains("color"),
                    "unknown removal method");

        // Separable binary dilation with a clipped Chebyshev radius. Count the
        // actual sensitive pixels including the safety ring before any search.
        const int mx = min(margin, p.w - 1), my = min(margin, p.h - 1);
        vector<uint8_t> horizontal(base.data.size());
        p.sensitive.resize(base.data.size());
        for (int y = 0; y < p.h; ++y) {
            int count = 0;
            for (int x = -mx; x < p.w; ++x) {
                if (x + mx < p.w)
                    count += coverage(zone->at(x + mx, y)) > 0;
                if (x > mx)
                    count -= coverage(zone->at(x - mx - 1, y)) > 0;
                if (x >= 0)
                    horizontal[y * p.w + x] = count > 0;
            }
        }
        size_t total = 0;
        for (int x = 0; x < p.w; ++x) {
            int count = 0;
            for (int y = -my; y < p.h; ++y) {
                if (y + my < p.h)
                    count += horizontal[(y + my) * p.w + x];
                if (y > my)
                    count -= horizontal[(y - my - 1) * p.w + x];
                if (y < 0 || !count)
                    continue;
                int i = y * p.w + x;
                if (!p.gate.allows(x, y) || coverage(p.gate.mask->data[i]) != 1 ||
                    (p.gate.lock_alpha && base.data[i][3] != 65535))
                    throw Refusal("PRIVACY_UNPROVEN",
                                  "removal conflicts with mask, protection or locked alpha", x, y);
                p.sensitive[i] = p.blocked[i] = 1;
                ++total;
            }
        }
        require(total > 0, "empty removal mask");
    }
    const auto &operations = request.at("operations");
    if (p.solid) {
        require(operations.is_array() && operations.empty(),
                "solid coverage takes no other operations");
        return p;
    }
    require(operations.is_array() && !operations.empty() && operations.size() <= 32,
            "expected 1..32 operations");
    for (const auto &j : operations) {
        studio::fields(j, {"op", "mask", "core", "donorMask", "exclude", "seed", "variants",
                           "quality", "guides", "illumination", "match", "blend"});
        require(j.at("op") == "inpaint", "expected inpaint");
        Operation op;
        op.illumination = j.value("illumination", "none");
        op.match = j.value("match", "none");
        op.blend = j.value("blend", "feather");
        require(op.illumination == "none" || op.illumination == "local",
                "unsupported illumination mode");
        require(op.match == "none" || op.match == "global" || op.match == "spatial",
                "unsupported color matching");
        require(op.blend == "feather" || op.blend == "multiband" ||
                    op.blend == "multiband-screened",
                "unsupported blend");
        op.mask = mask(j, "mask");
        require(bool(op.mask), "missing repair mask");
        op.core = mask(j, "core", true);
        op.donor = mask(j, "donorMask", true);
        op.exclude = mask(j, "exclude", true);
        if (j.contains("variants"))
            op.variants = integral(j.at("variants"), 1, 4);
        if (j.contains("seed"))
            op.seed = integral(j.at("seed"), 0, numeric_limits<uint32_t>::max());
        if (j.contains("quality")) {
            require(j.at("quality") == "preview" || j.at("quality") == "final", "invalid quality");
            op.preview = j.at("quality") == "preview";
        }
        if (j.contains("guides")) {
            auto &lines = j.at("guides");
            require(lines.is_array() && lines.size() <= 32, "expected up to 32 guides");
            for (const auto &line : lines)
                op.guides.push_back(guide(line, p.w, p.h));
        }
        p.preview |= op.preview;
        require(op.variants == 1 || p.variants == 1 || p.variants == op.variants,
                "conflicting variant counts");
        p.variants = max(p.variants, op.variants);
        size_t core = 0;
        for (size_t i = 0; i < base.data.size(); ++i) {
            bool requested = coverage(op.mask->data[i]) > 0;
            bool mandatory =
                op.core ? coverage(op.core->data[i]) == 1 : coverage(op.mask->data[i]) == 1;
            bool forbidden = op.exclude && coverage(op.exclude->data[i]) > 0;
            p.blocked[i] |= requested || forbidden;
            int x = i % p.w, y = i / p.w;
            if (mandatory &&
                (!requested || !p.gate.allows(x, y) || coverage(p.gate.mask->data[i]) != 1))
                throw Refusal("GUIDE_CONFLICT", "repair core outside authorization or protected", x,
                              y);
            core += mandatory;
        }
        require(core > 0, "empty repair core");
        p.operations.push_back(std::move(op));
    }
    for (size_t i = 0; i < p.sensitive.size(); ++i) {
        if (!p.sensitive[i])
            continue;
        bool full = false;
        for (const auto &op : p.operations) {
            bool core = op.core ? coverage(op.core->data[i]) == 1 : coverage(op.mask->data[i]) == 1;
            full |= core && weight(p, op, int(i)) == 1;
        }
        if (!full)
            throw Refusal("PRIVACY_UNPROVEN",
                          "sensitive margin must be inside the replacement core", i % p.w, i / p.w);
    }
    return p;
}
vector<uint32_t> materials(const Plan &p, const Operation &op) {
    vector<uint32_t> labels(p.blocked.size());
    unsigned bit = 0;
    for (const auto &g : op.guides)
        if (g.type == "barrier")
            partition(labels, g.points, p.w, p.h, bit++);
    return labels;
}
float weight(const Plan &p, const Operation &op, int i) {
    if (!p.gate.allows(i % p.w, i / p.w))
        return 0;
    if (op.core && coverage(op.core->data[i]) > 0)
        return 1;
    return min(coverage(op.mask->data[i]), coverage(p.gate.mask->data[i]));
}
bool donor(const Plan &p, const Operation &op, const Raster &base, int i) {
    return !p.blocked[i] && base.data[i][3] && (!op.donor || coverage(op.donor->data[i]) == 1);
}
} // namespace pw::repair
