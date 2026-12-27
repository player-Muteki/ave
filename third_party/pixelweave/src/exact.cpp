#include "geometry_runs.hpp"
#include "opacity.hpp"
#include "weave.hpp"
#include <algorithm>
#include <charconv>
#include <stdexcept>
#include <unordered_map>

namespace pw {
namespace {
using namespace std;
struct Run {
    int x, y, w, h;
};
using Ink = unordered_map<Color, vector<Run>>;

uint32_t spread(unsigned x) {
    x = (x | (x << 8)) & 0x00ff00ff;
    x = (x | (x << 4)) & 0x0f0f0f0f;
    x = (x | (x << 2)) & 0x33333333;
    return (x | (x << 1)) & 0x55555555;
}
uint32_t morton(const Run &r) { return spread(r.x) | (spread(r.y) << 1); }
unsigned channel(unsigned x) {
    x &= 255;
    x = (x | (x << 8)) & 0xf00f;
    x = (x | (x << 4)) & 0xc30c3;
    return (x | (x << 2)) & 0x249249;
}
uint32_t key(Color c) {
    return (c & 0xff000000) | (channel(c >> 16) << 2) | (channel(c >> 8) << 1) | channel(c);
}
// Score path bytes without building several full SVG documents. The sign
// on a negative second coordinate replaces the separator after the first.
int digits(int x) { return x < 10 ? 1 : x < 100 ? 2 : x < 1000 ? 3 : x < 10000 ? 4 : 5; }
void append_int(string &out, int value) {
    char buf[16];
    out.append(buf, to_chars(buf, buf + sizeof(buf), value).ptr);
}
void move_to(string &out, int x, int y, int u, int v) {
    int dx = x - u, dy = y - v;
    bool relative = digits(abs(dx)) + (dx < 0) + digits(abs(dy)) < digits(x) + digits(y);
    out += relative ? 'm' : 'M';
    append_int(out, relative ? dx : x);
    if (!relative || dy >= 0)
        out += ' ';
    append_int(out, relative ? dy : y);
}
size_t cost(const vector<Run> &runs, bool vertical) {
    int u = 0, v = 0;
    size_t bytes = 0, count = 0;
    for (Run r : runs) {
        if (count++ % 4096 == 0) {
            u = v = 0;
            bytes += 28;
        }
        int absolute = digits(r.x) + digits(r.y);
        int relative = digits(abs(r.x - u)) + (r.x < u) + digits(abs(r.y - v));
        bytes += 3 + min(absolute, relative) + digits(vertical ? r.h : r.w);
        u = r.x + (vertical ? 0 : r.w);
        v = r.y + (vertical ? r.h : 0);
    }
    return bytes;
}
void optimize(Ink &horizontal, Ink &vertical) {
    for (auto it = horizontal.begin(); it != horizontal.end();) {
        auto &rows = it->second;
        auto &cols = vertical.at(it->first);
        auto best = cost(rows, false);
        bool column = false;
        auto try_order = [&](vector<Run> &spans, bool axis) {
            auto bytes = cost(spans, axis);
            if (bytes < best) {
                best = bytes;
                column = axis;
            }
            if (spans.size() < 2)
                return;
            auto ordered = spans;
            sort(ordered.begin(), ordered.end(),
                 [](auto &a, auto &b) { return morton(a) < morton(b); });
            bytes = cost(ordered, axis);
            if (bytes < best) {
                best = bytes;
                column = axis;
                spans.swap(ordered);
            }
        };
        try_order(rows, false);
        try_order(cols, true);
        if (column)
            it = horizontal.erase(it);
        else {
            vertical.erase(it->first);
            ++it;
        }
    }
}
void write_ink(string &out, Ink &ink, bool vertical, bool boxes, bool spatial) {
    if (ink.empty())
        return;
    out += "<g shape-rendering=\"crispEdges\"";
    if (any_of(ink.begin(), ink.end(), [](const auto &item) { return (item.first >> 24) != 255; }))
        out += composite_alpha;
    if (!boxes)
        out += vertical ? " fill=\"none\" transform=\"translate(.5 0)\""
                        : " fill=\"none\" transform=\"translate(0 .5)\"";
    out += ">";
    vector<pair<uint32_t, Color>> order;
    order.reserve(ink.size());
    for (auto &[c, _] : ink)
        order.emplace_back(key(c), c);
    sort(order.begin(), order.end());
    unsigned alpha = 255;
    for (auto [_, c] : order) {
        // Composite straight colors once per alpha level. Applying opacity
        // directly to the source color can truncate low-coverage channels.
        if ((c >> 24) != alpha) {
            if (alpha != 255)
                out += "</g>";
            alpha = c >> 24;
            if (alpha != 255)
                out += "<g opacity=\"" + opacity(alpha) + "\">";
        }
        auto &runs = ink.at(c);
        if (spatial)
            sort(runs.begin(), runs.end(), [](auto &a, auto &b) { return morton(a) < morton(b); });
        string tag = boxes ? "<path fill=\"" : "<path stroke=\"";
        tag += color(c) + "\"";
        tag += " d=\"";
        // Bound path length for parsers with command-count limits.
        size_t count = 0;
        int u = 0, v = 0;
        for (Run r : runs) {
            if (!count) {
                out += tag;
                u = v = 0;
            }
            move_to(out, r.x, r.y, u, v);
            u = r.x;
            v = r.y;
            if (boxes) {
                out += 'h';
                append_int(out, r.w);
                out += 'v';
                append_int(out, r.h);
                out += 'h';
                append_int(out, -r.w);
                out += 'z';
            } else if (vertical) {
                out += 'v';
                append_int(out, r.h);
                v += r.h;
            } else {
                out += 'h';
                append_int(out, r.w);
                u += r.w;
            }
            if (++count == 4096) {
                out += "\"/>";
                count = 0;
            }
        }
        if (count)
            out += "\"/>";
    }
    if (alpha != 255)
        out += "</g>";
    out += "</g>";
}
constexpr int kBandH = 128;

size_t box_cost(const vector<Run> &runs) {
    int u = 0, v = 0;
    size_t bytes = 0, count = 0;
    for (const Run &r : runs) {
        if (count++ % 4096 == 0) {
            u = v = 0;
            bytes += 26;
        }
        int absolute = digits(r.x) + digits(r.y);
        int relative = digits(abs(r.x - u)) + (r.x < u) + digits(abs(r.y - v));
        bytes += 6 + min(absolute, relative) + 2 * digits(r.w) + digits(r.h);
        u = r.x;
        v = r.y;
    }
    return bytes;
}

void maybe_morton_order(vector<Run> &runs, bool vertical) {
    if (runs.size() < 2)
        return;
    const size_t base_cost = cost(runs, vertical);
    vector<Run> ordered = runs;
    sort(ordered.begin(), ordered.end(), [](const Run &a, const Run &b) {
        uint32_t ma = morton(a), mb = morton(b);
        return ma != mb ? ma < mb : (a.y != b.y ? a.y < b.y : a.x < b.x);
    });
    if (cost(ordered, vertical) < base_cost)
        runs.swap(ordered);
}

void sort_yx(vector<Run> &runs) {
    sort(runs.begin(), runs.end(),
         [](const Run &a, const Run &b) { return a.y != b.y ? a.y < b.y : a.x < b.x; });
}

// Per-color & per-group cost-optimal selection for Layout::hybrid.
// Given identical single-coverage decompositions of the same pixel set as rectangles (`rect_all`),
// horizontal runs (`h_all`), and vertical runs (`v_all`), chooses per color the cheapest encoding
// among {pure rectangles, pure rows, pure columns, 2D-boxes + 1px-strokes} and prunes extra <g>
// wrappers when consolidating saves bytes.
void select_hybrid_band(const Ink &rect_all, const Ink &h_all, const Ink &v_all,
                        Ink &out_box, Ink &out_h, Ink &out_v) {
    // Collect all distinct colors present in this band.
    vector<Color> colors;
    colors.reserve(h_all.size());
    for (const auto &[c, _] : h_all)
        colors.push_back(c);

    // Precompute best horizontal and vertical stroke representations per color (with Morton check).
    Ink best_h, best_v;
    for (Color c : colors) {
        auto hit = h_all.find(c);
        if (hit != h_all.end() && !hit->second.empty()) {
            vector<Run> hr = hit->second;
            maybe_morton_order(hr, false);
            best_h.emplace(c, std::move(hr));
        }
        auto vit = v_all.find(c);
        if (vit != v_all.end() && !vit->second.empty()) {
            vector<Run> vr = vit->second;
            maybe_morton_order(vr, true);
            best_v.emplace(c, std::move(vr));
        }
    }

    for (Color c : colors) {
        const auto rit = rect_all.find(c);
        const auto hit = best_h.find(c);
        const auto vit = best_v.find(c);
        if (hit == best_h.end() && rit == rect_all.end() && vit == best_v.end())
            continue;

        enum class Choice { rect, horiz, vert, split };
        Choice best_choice = Choice::horiz;
        size_t best_c = size_t(-1);

        if (hit != best_h.end()) {
            best_c = cost(hit->second, false);
            best_choice = Choice::horiz;
        }
        if (vit != best_v.end()) {
            size_t vc = cost(vit->second, true);
            if (vc < best_c) {
                best_c = vc;
                best_choice = Choice::vert;
            }
        }
        vector<Run> split_b, split_h, split_v;
        if (rit != rect_all.end() && !rit->second.empty()) {
            size_t rc = box_cost(rit->second);
            if (rc < best_c) {
                best_c = rc;
                best_choice = Choice::rect;
            }
            // Split 2D rectangles (w>=2 && h>=2) from 1px thin strokes inside this color.
            for (const Run &r : rit->second) {
                if (r.w >= 2 && r.h >= 2)
                    split_b.push_back(r);
                else if (r.w == 1 && r.h > 1)
                    split_v.push_back(r);
                else
                    split_h.push_back(r);
            }
            if (!split_b.empty() && (!split_h.empty() || !split_v.empty())) {
                maybe_morton_order(split_h, false);
                maybe_morton_order(split_v, true);
                size_t sc = box_cost(split_b) +
                            (split_h.empty() ? 0 : cost(split_h, false)) +
                            (split_v.empty() ? 0 : cost(split_v, true));
                if (sc < best_c) {
                    best_c = sc;
                    best_choice = Choice::split;
                }
            }
        }

        switch (best_choice) {
        case Choice::rect:
            out_box[c] = rit->second;
            break;
        case Choice::horiz:
            out_h[c] = hit->second;
            break;
        case Choice::vert:
            out_v[c] = vit->second;
            break;
        case Choice::split:
            out_box[c] = std::move(split_b);
            if (!split_h.empty())
                out_h[c] = std::move(split_h);
            if (!split_v.empty())
                out_v[c] = std::move(split_v);
            break;
        }
    }

    // Whole-group <g> wrapper pruning:
    // 1) Try folding entire h_ink or v_ink into box_ink if box_ink is non-empty (~75 B <g> saved).
    auto try_collapse_into_boxes = [&](Ink &stroke_ink, bool vertical) {
        if (out_box.empty() || stroke_ink.empty())
            return;
        size_t separate = 75;
        size_t folded_delta = 0;
        for (const auto &[c, sruns] : stroke_ink) {
            separate += cost(sruns, vertical);
            auto bit = out_box.find(c);
            if (bit == out_box.end()) {
                auto rit = rect_all.find(c);
                folded_delta += (rit != rect_all.end()) ? box_cost(rit->second) : box_cost(sruns);
            } else {
                vector<Run> merged = bit->second;
                merged.insert(merged.end(), sruns.begin(), sruns.end());
                sort_yx(merged);
                folded_delta += box_cost(merged) - box_cost(bit->second);
            }
        }
        if (folded_delta <= separate) {
            for (auto &[c, sruns] : stroke_ink) {
                auto bit = out_box.find(c);
                if (bit == out_box.end()) {
                    auto rit = rect_all.find(c);
                    if (rit != rect_all.end()) {
                        out_box[c] = rit->second;
                        continue;
                    }
                }
                auto &dst = out_box[c];
                dst.insert(dst.end(), sruns.begin(), sruns.end());
                sort_yx(dst);
            }
            stroke_ink.clear();
        }
    };
    try_collapse_into_boxes(out_h, false);
    try_collapse_into_boxes(out_v, true);

    // 2) Try collapsing small box_ink into out_h (~38 B <g> saved) when every box color is absent
    //    from out_h and out_v (so full-color replacement via best_h is exact).
    if (!out_box.empty() && !out_h.empty()) {
        bool all_pure_box = true;
        size_t separate = 38;
        size_t horiz_cost = 0;
        for (const auto &[c, bruns] : out_box) {
            if (out_h.contains(c) || out_v.contains(c) || !best_h.contains(c)) {
                all_pure_box = false;
                break;
            }
            separate += box_cost(bruns);
            horiz_cost += cost(best_h.at(c), false);
        }
        if (all_pure_box && horiz_cost <= separate) {
            for (const auto &[c, _] : out_box)
                out_h[c] = best_h.at(c);
            out_box.clear();
        }
    }

    // 3) Try collapsing small out_v into out_h (~75 B <g> saved) when pure vertical colors fit better
    //    in the existing horizontal group.
    if (!out_v.empty() && !out_h.empty()) {
        bool all_pure_v = true;
        size_t separate = 75;
        size_t horiz_cost = 0;
        for (const auto &[c, vruns] : out_v) {
            if (out_h.contains(c) || out_box.contains(c) || !best_h.contains(c)) {
                all_pure_v = false;
                break;
            }
            separate += cost(vruns, true);
            horiz_cost += cost(best_h.at(c), false);
        }
        if (all_pure_v && horiz_cost <= separate) {
            for (const auto &[c, _] : out_v)
                out_h[c] = best_h.at(c);
            out_v.clear();
        }
    }
}

void write_hybrid_banded(string &out, const Ink &rect_all, const Ink &h_all, const Ink &v_all,
                         Order order) {
    if (order == Order::color) {
        Ink b_out, h_out, v_out;
        select_hybrid_band(rect_all, h_all, v_all, b_out, h_out, v_out);
        write_ink(out, b_out, false, true, false);
        write_ink(out, h_out, false, false, false);
        write_ink(out, v_out, true, false, false);
        return;
    }
    int max_band = -1;
    for (const auto &[_, runs] : h_all)
        for (const auto &r : runs)
            max_band = max(max_band, r.y / kBandH);
    if (max_band < 0)
        return;
    vector<Ink> br(size_t(max_band + 1)), bh(size_t(max_band + 1)), bv(size_t(max_band + 1));
    for (const auto &[c, runs] : rect_all)
        for (const auto &r : runs)
            br[size_t(r.y / kBandH)][c].push_back(r);
    for (const auto &[c, runs] : h_all)
        for (const auto &r : runs)
            bh[size_t(r.y / kBandH)][c].push_back(r);
    for (const auto &[c, runs] : v_all)
        for (const auto &r : runs)
            bv[size_t(r.y / kBandH)][c].push_back(r);
    for (int b = 0; b <= max_band; ++b) {
        Ink b_out, h_out, v_out;
        select_hybrid_band(br[size_t(b)], bh[size_t(b)], bv[size_t(b)], b_out, h_out, v_out);
        write_ink(out, b_out, false, true, false);
        write_ink(out, h_out, false, false, false);
        write_ink(out, v_out, true, false, false);
    }
}

void write_ink_banded(string &out, Ink &box_ink, Ink &h_ink, Ink &v_ink,
                      bool spatial, Order order) {
    if (order == Order::color) {
        write_ink(out, box_ink, false, true, spatial);
        write_ink(out, h_ink, false, false, spatial);
        write_ink(out, v_ink, true, false, false);
        return;
    }
    // Progressive 128px horizontal bands: each band is independently color-grouped and top-to-bottom.
    int max_band = -1;
    auto scan_max = [&](const Ink &ink) {
        for (const auto &[_, runs] : ink)
            for (const auto &r : runs)
                max_band = max(max_band, r.y / kBandH);
    };
    scan_max(box_ink);
    scan_max(h_ink);
    scan_max(v_ink);
    if (max_band < 0)
        return;
    vector<Ink> b_boxes(size_t(max_band + 1)), b_h(size_t(max_band + 1)), b_v(size_t(max_band + 1));
    for (const auto &[c, runs] : box_ink)
        for (const auto &r : runs)
            b_boxes[size_t(r.y / kBandH)][c].push_back(r);
    for (const auto &[c, runs] : h_ink)
        for (const auto &r : runs)
            b_h[size_t(r.y / kBandH)][c].push_back(r);
    for (const auto &[c, runs] : v_ink)
        for (const auto &r : runs)
            b_v[size_t(r.y / kBandH)][c].push_back(r);
    for (int b = 0; b <= max_band; ++b) {
        write_ink(out, b_boxes[size_t(b)], false, true, spatial);
        write_ink(out, b_h[size_t(b)], false, false, spatial);
        write_ink(out, b_v[size_t(b)], true, false, false);
    }
}
} // namespace
std::string paths(const Image &im, Layout layout, Order order) {
    Ink box_ink, horizontal, vertical;
    const bool boxes = layout == Layout::rectangles;
    const bool hybrid = layout == Layout::hybrid;
    if (layout == Layout::columns || layout == Layout::adaptive || hybrid) {
        for (int x = 0; x < im.w; ++x) {
            for (int y = 0; y < im.h;) {
                Color c = im.at(x, y);
                const int y_lim = (order == Order::bands) ? min(im.h, (y / kBandH + 1) * kBandH) : im.h;
                int end = y + 1;
                while (end < y_lim && im.at(x, end) == c)
                    ++end;
                if (c >> 24)
                    vertical[c].push_back({x, y, 1, end - y});
                y = end;
            }
        }
    }
    if (hybrid) {
        for (int y = 0; y < im.h; ++y) {
            for (int x = 0; x < im.w;) {
                Color c = im.at(x, y);
                int end = x + 1;
                while (end < im.w && im.at(end, y) == c)
                    ++end;
                if (c >> 24)
                    horizontal[c].push_back({x, y, end - x, 1});
                x = end;
            }
        }
    }
    if (layout != Layout::columns) {
        // covered[x] is the exclusive lower bound of an already emitted span.
        vector<int> covered(im.w);
        for (int y = 0; y < im.h; ++y) {
            const int y_lim = (order == Order::bands) ? min(im.h, (y / kBandH + 1) * kBandH) : im.h;
            for (int x = 0; x < im.w;) {
                Color c = im.at(x, y);
                if (!(c >> 24) || covered[x] > y) {
                    ++x;
                    continue;
                }
                int end = x + 1;
                while (end < im.w && covered[end] <= y && im.at(end, y) == c)
                    ++end;
                int bottom = y + 1;
                if (boxes || hybrid || layout == Layout::mixed) {
                    int limit = (boxes || hybrid) ? end : x + 1;
                    while (bottom < y_lim) {
                        int i = x;
                        while (i < limit && im.at(i, bottom) == c)
                            ++i;
                        if (i != limit)
                            break;
                        ++bottom;
                    }
                }
                if (boxes || hybrid) {
                    fill(covered.begin() + x, covered.begin() + end, bottom);
                    box_ink[c].push_back({x, y, end - x, bottom - y});
                    x = end;
                } else if (bottom - y > end - x) {
                    vertical[c].push_back({x, y, 1, bottom - y});
                    covered[x++] = bottom;
                } else {
                    horizontal[c].push_back({x, y, end - x, bottom - y});
                    x = end;
                }
            }
        }
    }
    string out;
    if (hybrid) {
        write_hybrid_banded(out, box_ink, horizontal, vertical, order);
        return out;
    }
    if (layout == Layout::adaptive)
        optimize(horizontal, vertical);
    write_ink_banded(out, box_ink, horizontal, vertical, layout == Layout::spatial, order);
    return out;
}

// The direct editor supplies surviving and newly cut spans, never an image. Build both
// axes once, then use the same ordering, tie breaks and wire encoding as flat-exact.
std::string canonical_geometry(Scanlines rows, int width, bool compressed,
                               std::string *layout_name, Order order) {
    const int height = int(rows.size());
    Scanlines cols(width);
    for (int y = 0; y < height; ++y) {
        auto &row = rows[y];
        sort(row.begin(), row.end(), [](auto a, auto b) { return a.begin < b.begin; });
        size_t n = 0;
        for (const auto r : row) {
            if (n && row[n-1].end == r.begin && row[n-1].color == r.color)
                row[n-1].end = r.end;
            else
                row[n++] = r;
            for (int x = r.begin; x < r.end; ++x) {
                auto &col = cols[x];
                if (!col.empty() && col.back().end == y && col.back().color == r.color &&
                    (order != Order::bands || (y % kBandH != 0)))
                    ++col.back().end;
                else
                    col.push_back({y, y + 1, r.color});
            }
        }
        row.resize(n);
    }
    const auto prefix = header({width, height, {}});
    string best;
    size_t best_bytes = size_t(-1);
    auto consider = [&](Layout layout, const char *name) {
        Ink b_ink, h, v;
        const bool boxes = layout == Layout::rectangles;
        const bool hybrid = layout == Layout::hybrid;
        if (layout == Layout::columns || layout == Layout::adaptive || hybrid) {
            for (int x = 0; x < width; ++x)
                for (auto r : cols[x])
                    v[r.color].push_back({x, r.begin, 1, r.end - r.begin});
        }
        if (hybrid) {
            for (int y = 0; y < height; ++y)
                for (auto r : rows[y])
                    h[r.color].push_back({r.begin, y, r.end - r.begin, 1});
        }
        if (layout != Layout::columns) {
            vector<int> covered(width);
            vector<size_t> cursor(width);
            for (int y = 0; y < height; ++y) {
                auto bottom = [&](int x) {
                    auto &i = cursor[x];
                    while (cols[x][i].end <= y)
                        ++i;
                    return cols[x][i].end;
                };
                for (auto r : rows[y]) {
                    if (!boxes && !hybrid && layout != Layout::mixed) {
                        h[r.color].push_back({r.begin, y, r.end - r.begin, 1});
                        continue;
                    }
                    for (int x = r.begin; x < r.end;) {
                        if (covered[x] > y) {
                            ++x;
                            continue;
                        }
                        int end = x + 1;
                        while (end < r.end && covered[end] <= y)
                            ++end;
                        int limit = bottom(x);
                        if (boxes || hybrid) {
                            for (int i = x + 1; i < end && limit > y + 1; ++i)
                                limit = min(limit, bottom(i));
                            fill(covered.begin() + x, covered.begin() + end, limit);
                            b_ink[r.color].push_back({x, y, end - x, limit - y});
                            x = end;
                        } else if (limit - y > end - x) {
                            v[r.color].push_back({x, y, 1, limit - y});
                            covered[x++] = limit;
                        } else {
                            h[r.color].push_back({x, y, end - x, 1});
                            x = end;
                        }
                    }
                }
            }
        }
        string xml = prefix;
        if (hybrid) {
            write_hybrid_banded(xml, b_ink, h, v, order);
        } else {
            if (layout == Layout::adaptive)
                optimize(h, v);
            write_ink_banded(xml, b_ink, h, v, layout == Layout::spatial, order);
        }
        xml += "</svg>";
        if (xml.size() > (256u << 20))
            return;
        size_t bytes = compressed ? gzip(xml).size() : xml.size();
        if (bytes < best_bytes) {
            best_bytes = bytes;
            best = std::move(xml);
            if (layout_name)
                *layout_name = name;
        }
    };
    consider(Layout::rows, "rows");
    consider(Layout::columns, "columns");
    consider(Layout::mixed, "mixed");
    consider(Layout::spatial, "spatial");
    consider(Layout::adaptive, "adaptive");
    consider(Layout::rectangles, "rectangles");
    consider(Layout::hybrid, "hybrid");
    if (best.empty())
        throw runtime_error("OUTPUT_LIMIT: no single-cover layout fits");
    return best;
}
} // namespace pw
