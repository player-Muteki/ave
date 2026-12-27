#include "outline.hpp"
#include <algorithm>
#include <stdexcept>
#include <unordered_map>

namespace pw {
using namespace std;
namespace {
struct Point {
    int x, y;
};
double distance2(Point p, Point a, Point b) {
    double x = b.x - a.x, y = b.y - a.y, u = p.x - a.x, v = p.y - a.y;
    double t = (x || y) ? clamp((u * x + v * y) / (x * x + y * y), 0., 1.) : 0;
    return (u - t * x) * (u - t * x) + (v - t * y) * (v - t * y);
}
string coord(Point p) { return to_string(p.x) + " " + to_string(p.y); }
string middle(Point a, Point b) {
    return number((a.x + b.x) * .5) + " " + number((a.y + b.y) * .5);
}
// Closed Ramer-Douglas-Peucker, with an explicit stack for thin noisy loops.
string curve(vector<Point> &loop, double eps) {
    size_t n = loop.size();
    if (n < 3)
        return {};
    // Exact grid edges are axis-aligned. Drop only collinear vertices.
    if (eps == 0) {
        string path;
        Point last{};
        for (size_t i = 0; i < n; ++i) {
            auto a = loop[(i + n - 1) % n], b = loop[i], c = loop[(i + 1) % n];
            if ((a.x == b.x && b.x == c.x) || (a.y == b.y && b.y == c.y))
                continue;
            if (path.empty())
                path = "M" + coord(b);
            else {
                bool x = last.y == b.y;
                int end = x ? b.x : b.y, start = x ? last.x : last.y;
                auto absolute = to_string(end), relative = to_string(end - start);
                if (relative.size() < absolute.size())
                    path += (x ? "h" : "v") + relative;
                else
                    path += (x ? "H" : "V") + absolute;
            }
            last = b;
        }
        return path.empty() ? path : path + "z";
    }
    loop.push_back(loop.front());
    vector<bool> keep(n + 1);
    keep[0] = true;
    vector<pair<size_t, size_t>> work{{0, n}};
    while (!work.empty()) {
        auto [a, b] = work.back();
        work.pop_back();
        double best = eps * eps;
        size_t at = 0;
        for (size_t i = a + 1; i < b; ++i) {
            double dist = distance2(loop[i], loop[a], loop[b]);
            if (dist > best) {
                best = dist;
                at = i;
            }
        }
        if (at) {
            keep[at] = true;
            work.emplace_back(a, at);
            work.emplace_back(at, b);
        }
    }
    vector<Point> pts;
    for (size_t i = 0; i < n; ++i)
        if (keep[i])
            pts.push_back(loop[i]);
    if (pts.size() < 3)
        return {};
    string s;
    if (pts.size() == 4) {
        for (auto pt : pts)
            s += (s.empty() ? "M" : "L") + coord(pt);
    } else {
        // Each join is the midpoint of successive controls, so the SVG T
        // reflection is exact. Differences of midpoints are half integers.
        s = "M" + middle(pts.back(), pts.front()) + "Q" + coord(pts[0]) + " " +
            middle(pts[0], pts[1]);
        for (size_t i = 1; i < pts.size(); ++i) {
            auto prev = pts[i - 1], next = pts[(i + 1) % pts.size()];
            auto dx = number((next.x - prev.x) * .5);
            auto dy = number((next.y - prev.y) * .5);
            s += "t" + dx + (dy[0] == '-' ? "" : " ") + dy;
        }
    }
    return s + "z";
}
} // namespace

string outlines(const Image &im, const Palette &p, double simplify) {
    vector<int> counts(p.colors.size());
    for (auto index : p.labels)
        ++counts[index];
    bool opaque = all_of(p.colors.begin(), p.colors.end(), [](Color c) { return c >> 24 == 255; });
    int bg = opaque ? int(max_element(counts.begin(), counts.end()) - counts.begin()) : -1;
    string out;
    if (opaque)
        out = "<path fill=\"" + color(p.colors[bg]) + "\" d=\"M0 0H" + to_string(im.w) + "V" +
              to_string(im.h) + "H0z\"/>";
    vector<string> regions(p.colors.size());
    const int stride = im.w + 1;
    vector<unsigned char> edges(stride * (im.h + 1));
    constexpr int dx[] = {1, 0, -1, 0}, dy[] = {0, 1, 0, -1};
    // For each directed edge, the owning pixel lies on its right.
    auto label = [&](int x, int y, int d) {
        x -= d == 1 || d == 2;
        y -= d == 2 || d == 3;
        if (x < 0 || y < 0 || x >= im.w || y >= im.h)
            return -1;
        return p.labels[y * im.w + x];
    };
    for (int y = 0; y <= im.h; ++y)
        for (int x = 0; x <= im.w; ++x) {
            for (int d = 0; d < 4; ++d) {
                int c = label(x, y, d);
                if (c >= 0 && c != bg && (p.colors[c] >> 24) &&
                    c != label(x + dx[d], y + dy[d], (d + 2) % 4))
                    edges[y * stride + x] |= 1 << d;
            }
        }
    for (int i = 0; i < int(edges.size()); ++i)
        while (edges[i]) {
            int x = i % stride, y = i / stride, d = 0;
            while (!(edges[i] & (1 << d)))
                ++d;
            int c = label(x, y, d);
            vector<Point> loop;
            do {
                loop.push_back({x, y});
                edges[y * stride + x] &= ~(1 << d);
                x += dx[d];
                y += dy[d];
                if (y * stride + x == i)
                    break;
                bool found = false;
                for (int turn : {1, 0, 3}) {
                    int next = (d + turn) % 4;
                    if ((edges[y * stride + x] & (1 << next)) && label(x, y, next) == c) {
                        d = next;
                        found = true;
                        break;
                    }
                }
                if (!found)
                    throw runtime_error("broken contour");
            } while (true);
            regions[c] += curve(loop, simplify);
        }

    if (simplify > 0 &&
        all_of(regions.begin(), regions.end(), [](const string &r) { return r.empty(); }))
        return {};
    for (size_t i = 0; i < regions.size(); ++i) {
        if (regions[i].empty())
            continue;
        auto ink = color(p.colors[i]);
        auto alpha = p.colors[i] >> 24;
        if (alpha != 255)
            out += "<g opacity=\"" + opacity(alpha) + "\">";
        out += "<path fill=\"" + ink + "\"";
        if (simplify > 0)
            out += " stroke=\"" + ink + "\" stroke-linejoin=\"round\"";
        out += " fill-rule=\"evenodd\" d=\"" + regions[i] + "\"/>";
        if (alpha != 255)
            out += "</g>";
    }
    return out;
}
string flat(const Image &im, int limit) {
    unordered_map<Color, int> ids;
    Palette p;
    for (auto c : im.pixels) {
        if (!(c >> 24))
            c = 0;
        auto [it, inserted] = ids.try_emplace(c, int(p.colors.size()));
        if (inserted) {
            if (int(p.colors.size()) == limit)
                return {};
            p.colors.push_back(c);
        }
        p.labels.push_back(it->second);
    }
    return outlines(im, p, 0);
}
} // namespace pw
