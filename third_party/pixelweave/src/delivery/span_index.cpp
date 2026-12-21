#include "span_index.hpp"
#include "geometry_runs.hpp"
#include "direct/faults.hpp"
#include "opacity.hpp"
#include <algorithm>
#include <charconv>
#include <cmath>
#include <unordered_map>

namespace pw::delivery {
namespace {
using namespace std;

unsigned channel_bits(unsigned x) {
    x &= 255;
    x = (x | (x << 8)) & 0xf00f;
    x = (x | (x << 4)) & 0xc30c3;
    return (x | (x << 2)) & 0x249249;
}
uint32_t color_order_key(Color c) {
    return (c & 0xff000000) | (channel_bits(c >> 16) << 2) | (channel_bits(c >> 8) << 1) |
           channel_bits(c);
}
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

void append_spans_paths(string &out, Color c, SpanAxis axis, const vector<Span> &runs) {
    if (runs.empty())
        return;
    bool boxes = axis == SpanAxis::box;
    bool vertical = axis == SpanAxis::column;
    string tag = boxes ? "<path fill=\"" : "<path stroke=\"";
    tag += color(c) + "\" d=\"";
    size_t count = 0;
    int u = 0, v = 0;
    for (const Span &r : runs) {
        if (!count) {
            out += tag;
            u = v = 0;
        }
        move_to(out, r.x0, r.y0, u, v);
        u = r.x0;
        v = r.y0;
        if (boxes) {
            int rw = r.x1 - r.x0, rh = r.y1 - r.y0;
            out += 'h';
            append_int(out, rw);
            out += 'v';
            append_int(out, rh);
            out += 'h';
            append_int(out, -rw);
            out += 'z';
        } else if (vertical) {
            int rh = r.y1 - r.y0;
            out += 'v';
            append_int(out, rh);
            v += rh;
        } else {
            int rw = r.x1 - r.x0;
            out += 'h';
            append_int(out, rw);
            u += rw;
        }
        if (++count == 4096) {
            out += "\"/>";
            count = 0;
        }
    }
    if (count)
        out += "\"/>";
}

string emit_single_axis_svg(int w, int h, SpanAxis axis,
                            const unordered_map<Color, vector<Span>> &by_color) {
    Image stub{w, h, {}};
    string out = header(stub);
    if (!by_color.empty()) {
        vector<pair<uint32_t, Color>> order;
        order.reserve(by_color.size());
        for (const auto &[c, spans] : by_color)
            if (!spans.empty())
                order.emplace_back(color_order_key(c), c);
        if (!order.empty()) {
            sort(order.begin(), order.end());
            out += "<g shape-rendering=\"crispEdges\"";
            if (any_of(order.begin(), order.end(),
                       [](auto entry) { return (entry.second >> 24) != 255; }))
                out += composite_alpha;
            if (axis == SpanAxis::row)
                out += " fill=\"none\" transform=\"translate(0 .5)\"";
            else if (axis == SpanAxis::column)
                out += " fill=\"none\" transform=\"translate(.5 0)\"";
            out += ">";
            unsigned alpha = 255;
            for (auto [_, c] : order) {
                if ((c >> 24) != alpha) {
                    if (alpha != 255)
                        out += "</g>";
                    alpha = c >> 24;
                    if (alpha != 255)
                        out += "<g opacity=\"" + opacity(alpha) + "\">";
                }
                append_spans_paths(out, c, axis, by_color.at(c));
            }
            if (alpha != 255)
                out += "</g>";
            out += "</g>";
        }
    }
    out += "</svg>";
    return out;
}

class ExactParser {
    string_view text;
    const Image *target = nullptr;
    int w_ = 0, h_ = 0;
    vector<bool> occupied;
    Pixels reconstructed;
    vector<Span> parsed;

    bool take(string_view token) {
        if (!text.starts_with(token))
            return false;
        text.remove_prefix(token.size());
        return true;
    }
    bool read_int(int &value) {
        auto [end, ec] = from_chars(text.data(), text.data() + text.size(), value);
        if (ec != errc{} || value < -32767 || value > 32767)
            return false;
        text.remove_prefix(end - text.data());
        return true;
    }
    bool read_alpha(unsigned &out_a) {
        static const auto levels = [] {
            unordered_map<string, unsigned> values;
            for (unsigned a = 1; a < 255; ++a)
                values.emplace(opacity(a), a);
            return values;
        }();
        auto end = text.find('"');
        if (end == string_view::npos || end > 8)
            return false;
        auto it = levels.find(string(text.substr(0, end)));
        if (it == levels.end())
            return false;
        text.remove_prefix(end);
        if (!take("\">"))
            return false;
        out_a = it->second;
        return true;
    }
    bool read_color(unsigned a, Color &out_c) {
        if (!take("#"))
            return false;
        auto end = text.find('"');
        if (end != 3 && end != 6)
            return false;
        Color rgb = 0;
        for (char c : text.substr(0, end)) {
            if (c >= '0' && c <= '9')
                rgb = rgb * 16 + unsigned(c - '0');
            else if (c >= 'a' && c <= 'f')
                rgb = rgb * 16 + unsigned(c - 'a' + 10);
            else
                return false;
        }
        text.remove_prefix(end);
        if (end == 3)
            rgb = ((rgb & 0xf00) << 8 | (rgb & 0xf0) << 4 | (rgb & 15)) * 17;
        out_c = (a << 24) | rgb;
        return true;
    }
    bool record_span(int x, int y, int w, int h, Color c, SpanAxis axis) {
        if (x < 0 || y < 0 || w < 1 || h < 1 || x + w > w_ || y + h > h_)
            return false;
        for (int v = y; v < y + h; ++v)
            for (int u = x; u < x + w; ++u) {
                size_t idx = size_t(v) * size_t(w_) + size_t(u);
                if (occupied[idx])
                    return false;
                if (target) {
                    Color exp = (target->pixels[idx] >> 24) ? target->pixels[idx] : 0;
                    if (exp != c)
                        return false;
                } else {
                    reconstructed[idx] = c;
                }
                occupied[idx] = true;
            }
        parsed.push_back({x, y, x + w, y + h, c, axis, 0});
        return true;
    }
    bool read_path(SpanAxis axis, unsigned a) {
        if (!take(axis == SpanAxis::box ? "<path fill=\"" : "<path stroke=\""))
            return false;
        Color c = 0;
        if (!read_color(a, c) || !take("\" d=\""))
            return false;
        int u = 0, v = 0, segs = 0;
        do {
            if (++segs > 4096)
                return false;
            bool rel = take("m");
            if (!rel && !take("M"))
                return false;
            int dx = 0, dy = 0;
            if (!read_int(dx))
                return false;
            if (!text.starts_with("-") && !take(" "))
                return false;
            if (!read_int(dy))
                return false;
            int x = dx + (rel ? u : 0);
            int y = dy + (rel ? v : 0);
            u = x;
            v = y;
            if (axis == SpanAxis::column) {
                int rh = 0;
                if (!take("v") || !read_int(rh))
                    return false;
                if (!record_span(x, y, 1, rh, c, axis))
                    return false;
                v += rh;
            } else {
                int rw = 0;
                if (!take("h") || !read_int(rw))
                    return false;
                if (axis == SpanAxis::box) {
                    int rh = 0, back = 0;
                    if (!take("v") || !read_int(rh) || !take("h") || !read_int(back) ||
                        back != -rw || !take("z"))
                        return false;
                    if (!record_span(x, y, rw, rh, c, axis))
                        return false;
                } else {
                    if (!record_span(x, y, rw, 1, c, axis))
                        return false;
                    u += rw;
                }
            }
        } while (!take("\"/>"));
        return true;
    }
    bool read_group() {
        if (!take("<g shape-rendering=\"crispEdges\""))
            return false;
        bool composite = take(composite_alpha), partial = false;
        SpanAxis axis = SpanAxis::box;
        if (!take(">")) {
            if (!take(" fill=\"none\" transform=\"translate("))
                return false;
            if (take("0 .5)\">"))
                axis = SpanAxis::row;
            else if (take(".5 0)\">"))
                axis = SpanAxis::column;
            else
                return false;
        }
        do {
            if (take("<g opacity=\"")) {
                partial = true;
                unsigned a = 255;
                if (!read_alpha(a))
                    return false;
                do {
                    if (!read_path(axis, a))
                        return false;
                } while (!take("</g>"));
            } else {
                if (!read_path(axis, 255))
                    return false;
            }
        } while (!take("</g>"));
        return partial == composite;
    }

  public:
    ExactParser(string_view svg, const Image &im)
        : text(svg), target(&im), w_(im.w), h_(im.h), occupied(im.pixels.size(), false) {}
    explicit ExactParser(string_view svg) : text(svg) {}
    bool run(vector<Span> &out, Image *reconstructed_out = nullptr) {
        if (text.size() > byte_limit || text.find("<desc") != string_view::npos ||
            text.find("<metadata") != string_view::npos)
            return false;
        if (target) {
            string w = to_string(w_), h = to_string(h_);
            if (!take("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"" + w + "\" height=\"" +
                      h + "\" viewBox=\"0 0 " + w + " " + h + "\">"))
                return false;
        } else {
            if (!take("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\""))
                return false;
            if (!read_int(w_) || w_ < 1 || w_ > 32767)
                return false;
            if (!take("\" height=\""))
                return false;
            if (!read_int(h_) || h_ < 1 || h_ > 32767)
                return false;
            if (int64_t(w_) * int64_t(h_) > 16777216)
                return false;
            string tail = "\" viewBox=\"0 0 " + to_string(w_) + " " + to_string(h_) + "\">";
            if (!take(tail))
                return false;
            occupied.assign(size_t(w_) * size_t(h_), false);
            reconstructed.assign(size_t(w_) * size_t(h_), 0);
        }
        while (!take("</svg>"))
            if (!read_group())
                return false;
        if (!text.empty())
            return false;
        if (target) {
            for (size_t i = 0; i < occupied.size(); ++i)
                if (!occupied[i] && (target->pixels[i] >> 24))
                    return false;
        } else if (reconstructed_out) {
            reconstructed_out->w = w_;
            reconstructed_out->h = h_;
            reconstructed_out->pixels = std::move(reconstructed);
        }
        out = std::move(parsed);
        return true;
    }
};

} // namespace

uint64_t SpanIndex::compute_tile_hash(int tx, int ty, const Pixels &px) const {
    if (pw::direct::fault_enabled("PW_FAULT_TEST_HASH_COLLISION"))
        return 0xdeadbeefcafebabeULL;
    uint64_t h = 14695981039346656037ull;
    int x0 = tx * tile_size_, y0 = ty * tile_size_;
    int x1 = min(w_, x0 + tile_size_), y1 = min(h_, y0 + tile_size_);
    for (int y = y0; y < y1; ++y) {
        size_t row = size_t(y) * size_t(w_);
        for (int x = x0; x < x1; ++x) {
            uint32_t v = normalize_color(px[row + size_t(x)]);
            h ^= v;
            h *= 1099511628211ull;
        }
    }
    return h;
}

size_t SpanIndex::insert_span(const Span &s_in) {
    Span s = s_in;
    if (s.uid == 0)
        s.uid = next_uid_++;
    size_t id = 0;
    if (!free_ids_.empty()) {
        id = free_ids_.back();
        free_ids_.pop_back();
        ++slots_[id].gen;
        slots_[id].span = s;
        slots_[id].alive = true;
    } else {
        id = slots_.size();
        slots_.push_back({s, 1u, 0, true});
    }
    ++alive_count_;
    uint32_t gen = slots_[id].gen;
    int tx0 = s.x0 / tile_size_, tx1 = (s.x1 - 1) / tile_size_;
    int ty0 = s.y0 / tile_size_, ty1 = (s.y1 - 1) / tile_size_;
    for (int ty = ty0; ty <= ty1; ++ty)
        for (int tx = tx0; tx <= tx1; ++tx)
            tile_spans_[size_t(ty) * size_t(tiles_x_) + size_t(tx)].push_back({id, gen});
    auto &bucket = buckets_[int(s.axis)][s.color];
    slots_[id].bucket_pos = bucket.ids.size();
    bucket.ids.push_back(id);
    bucket.dirty = true;
    return id;
}

void SpanIndex::remove_span(size_t id) {
    if (id >= slots_.size() || !slots_[id].alive)
        return;
    Span s = slots_[id].span;
    size_t pos = slots_[id].bucket_pos;
    auto it = buckets_[int(s.axis)].find(s.color);
    if (it != buckets_[int(s.axis)].end()) {
        auto &ids = it->second.ids;
        if (pos < ids.size() && ids[pos] == id) {
            size_t last = ids.back();
            ids[pos] = last;
            slots_[last].bucket_pos = pos;
            ids.pop_back();
        }
        it->second.dirty = true;
    }
    slots_[id].alive = false;
    ++slots_[id].gen;
    free_ids_.push_back(id);
    --alive_count_;
}

void SpanIndex::rebuild_bucket(int axis_idx, Color c, Bucket &b) const {
    vector<Span> runs;
    runs.reserve(b.ids.size());
    for (size_t id : b.ids)
        if (slots_[id].alive)
            runs.push_back(slots_[id].span);
    if (axis_idx == int(SpanAxis::column)) {
        sort(runs.begin(), runs.end(),
             [](const Span &a, const Span &d) { return a.x0 != d.x0 ? a.x0 < d.x0 : a.y0 < d.y0; });
    } else {
        sort(runs.begin(), runs.end(),
             [](const Span &a, const Span &d) { return a.y0 != d.y0 ? a.y0 < d.y0 : a.x0 < d.x0; });
    }
    b.cached_paths.clear();
    append_spans_paths(b.cached_paths, c, SpanAxis(axis_idx), runs);
    b.dirty = false;
}

bool SpanIndex::parse(string_view xml, const Image &expected, SpanIndex &out, int tile_size) {
    if (expected.w <= 0 || expected.h <= 0 || tile_size < 8 ||
        size_t(expected.w) * size_t(expected.h) != expected.pixels.size())
        return false;
    vector<Span> spans;
    ExactParser parser(xml, expected);
    if (!parser.run(spans))
        return false;
    SpanIndex idx;
    idx.w_ = expected.w;
    idx.h_ = expected.h;
    idx.tile_size_ = tile_size;
    idx.tiles_x_ = (expected.w + tile_size - 1) / tile_size;
    idx.tiles_y_ = (expected.h + tile_size - 1) / tile_size;
    idx.canvas_.resize(expected.pixels.size());
    for (size_t i = 0; i < expected.pixels.size(); ++i)
        idx.canvas_[i] = normalize_color(expected.pixels[i]);
    idx.tile_spans_.resize(size_t(idx.tiles_x_) * size_t(idx.tiles_y_));
    idx.tile_hashes_.resize(idx.tile_spans_.size());
    for (int ty = 0; ty < idx.tiles_y_; ++ty)
        for (int tx = 0; tx < idx.tiles_x_; ++tx)
            idx.tile_hashes_[size_t(ty) * size_t(idx.tiles_x_) + size_t(tx)] =
                idx.compute_tile_hash(tx, ty, idx.canvas_);
    idx.slots_.reserve(spans.size());
    for (const Span &s : spans)
        idx.insert_span(s);
    out = std::move(idx);
    return true;
}

bool SpanIndex::parse_standalone(string_view xml, SpanIndex &out, int tile_size) {
    if (tile_size < 8)
        return false;
    vector<Span> spans;
    Image reconstructed{0, 0, {}};
    ExactParser parser(xml);
    if (!parser.run(spans, &reconstructed))
        return false;
    SpanIndex idx;
    idx.w_ = reconstructed.w;
    idx.h_ = reconstructed.h;
    idx.tile_size_ = tile_size;
    idx.tiles_x_ = (reconstructed.w + tile_size - 1) / tile_size;
    idx.tiles_y_ = (reconstructed.h + tile_size - 1) / tile_size;
    idx.canvas_ = std::move(reconstructed.pixels);
    idx.tile_spans_.resize(size_t(idx.tiles_x_) * size_t(idx.tiles_y_));
    idx.tile_hashes_.resize(idx.tile_spans_.size());
    for (int ty = 0; ty < idx.tiles_y_; ++ty)
        for (int tx = 0; tx < idx.tiles_x_; ++tx)
            idx.tile_hashes_[size_t(ty) * size_t(idx.tiles_x_) + size_t(tx)] =
                idx.compute_tile_hash(tx, ty, idx.canvas_);
    idx.slots_.reserve(spans.size());
    for (const Span &s : spans)
        idx.insert_span(s);
    out = std::move(idx);
    return true;
}

SpanIndex SpanIndex::from_image(const Image &im, int tile_size) {
    if (!pw::direct::IndependentAuditScope::active())
        pw::direct::check_fault("PW_FAULT_DISABLE_FULL_INIT",
                                "SpanIndex::from_image disabled during direct edit");
    SpanIndex idx;
    if (im.w <= 0 || im.h <= 0 || tile_size < 8 || size_t(im.w) * size_t(im.h) != im.pixels.size())
        return idx;
    idx.w_ = im.w;
    idx.h_ = im.h;
    idx.tile_size_ = tile_size;
    idx.tiles_x_ = (im.w + tile_size - 1) / tile_size;
    idx.tiles_y_ = (im.h + tile_size - 1) / tile_size;
    idx.canvas_.resize(im.pixels.size());
    for (size_t i = 0; i < im.pixels.size(); ++i)
        idx.canvas_[i] = normalize_color(im.pixels[i]);
    idx.tile_spans_.resize(size_t(idx.tiles_x_) * size_t(idx.tiles_y_));
    idx.tile_hashes_.resize(idx.tile_spans_.size());
    for (int ty = 0; ty < idx.tiles_y_; ++ty)
        for (int tx = 0; tx < idx.tiles_x_; ++tx)
            idx.tile_hashes_[size_t(ty) * size_t(idx.tiles_x_) + size_t(tx)] =
                idx.compute_tile_hash(tx, ty, idx.canvas_);
    for (int y = 0; y < im.h; ++y) {
        size_t row = size_t(y) * size_t(im.w);
        for (int x = 0; x < im.w;) {
            Color c = idx.canvas_[row + size_t(x)];
            int end = x + 1;
            while (end < im.w && idx.canvas_[row + size_t(end)] == c)
                ++end;
            if (c)
                idx.insert_span({x, y, end, y + 1, c, SpanAxis::row, 0});
            x = end;
        }
    }
    return idx;
}

void SpanIndex::merge_row_spans(int y, const unordered_set<Color> &colors, size_t &removed,
                                size_t &added) {
    int ty = y / tile_size_;
    unordered_map<Color, vector<size_t>> row_ids;
    unordered_set<size_t> seen;
    for (int tx = 0; tx < tiles_x_; ++tx) {
        auto &list = tile_spans_[size_t(ty) * size_t(tiles_x_) + size_t(tx)];
        for (const TileRef &ref : list) {
            if (!is_live(ref))
                continue;
            const Span &s = slots_[ref.id].span;
            if (s.axis != SpanAxis::row || s.y0 != y || !colors.contains(s.color))
                continue;
            if (seen.insert(ref.id).second)
                row_ids[s.color].push_back(ref.id);
        }
    }
    for (auto &[c, ids] : row_ids) {
        if (ids.size() < 2)
            continue;
        sort(ids.begin(), ids.end(),
             [&](size_t a, size_t b) { return slots_[a].span.x0 < slots_[b].span.x0; });
        size_t i = 0;
        while (i < ids.size()) {
            size_t j = i + 1;
            int end_x = slots_[ids[i]].span.x1;
            while (j < ids.size() && slots_[ids[j]].span.x0 == end_x) {
                end_x = slots_[ids[j]].span.x1;
                ++j;
            }
            if (j - i > 1) {
                int start_x = slots_[ids[i]].span.x0;
                for (size_t k = i; k < j; ++k) {
                    remove_span(ids[k]);
                    ++removed;
                }
                insert_span({start_x, y, end_x, y + 1, c, SpanAxis::row, 0});
                ++added;
            }
            i = j;
        }
    }
}

void SpanIndex::merge_column_spans(int x, const unordered_set<Color> &colors, size_t &removed,
                                   size_t &added) {
    int tx = x / tile_size_;
    unordered_map<Color, vector<size_t>> col_ids;
    unordered_set<size_t> seen;
    for (int ty = 0; ty < tiles_y_; ++ty) {
        auto &list = tile_spans_[size_t(ty) * size_t(tiles_x_) + size_t(tx)];
        for (const TileRef &ref : list) {
            if (!is_live(ref))
                continue;
            const Span &s = slots_[ref.id].span;
            if (s.axis != SpanAxis::column || s.x0 != x || !colors.contains(s.color))
                continue;
            if (seen.insert(ref.id).second)
                col_ids[s.color].push_back(ref.id);
        }
    }
    for (auto &[c, ids] : col_ids) {
        if (ids.size() < 2)
            continue;
        sort(ids.begin(), ids.end(),
             [&](size_t a, size_t b) { return slots_[a].span.y0 < slots_[b].span.y0; });
        size_t i = 0;
        while (i < ids.size()) {
            size_t j = i + 1;
            int end_y = slots_[ids[i]].span.y1;
            while (j < ids.size() && slots_[ids[j]].span.y0 == end_y) {
                end_y = slots_[ids[j]].span.y1;
                ++j;
            }
            if (j - i > 1) {
                int start_y = slots_[ids[i]].span.y0;
                for (size_t k = i; k < j; ++k) {
                    remove_span(ids[k]);
                    ++removed;
                }
                insert_span({x, start_y, x + 1, end_y, c, SpanAxis::column, 0});
                ++added;
            }
            i = j;
        }
    }
}

void SpanIndex::merge_box_bands(const unordered_set<Color> &colors, size_t &removed,
                                size_t &added) {
    auto &box_map = buckets_[int(SpanAxis::box)];
    for (Color c : colors) {
        auto it = box_map.find(c);
        if (it == box_map.end() || it->second.ids.size() < 2)
            continue;
        vector<size_t> ids;
        ids.reserve(it->second.ids.size());
        for (size_t id : it->second.ids)
            if (slots_[id].alive)
                ids.push_back(id);
        if (ids.size() < 2)
            continue;
        sort(ids.begin(), ids.end(), [&](size_t a, size_t b) {
            const Span &sa = slots_[a].span, &sb = slots_[b].span;
            if (sa.x0 != sb.x0)
                return sa.x0 < sb.x0;
            if (sa.x1 != sb.x1)
                return sa.x1 < sb.x1;
            return sa.y0 < sb.y0;
        });
        size_t i = 0;
        while (i < ids.size()) {
            const Span &first = slots_[ids[i]].span;
            size_t j = i + 1;
            int end_y = first.y1;
            while (j < ids.size()) {
                const Span &next = slots_[ids[j]].span;
                if (next.x0 == first.x0 && next.x1 == first.x1 && next.y0 == end_y) {
                    end_y = next.y1;
                    ++j;
                } else
                    break;
            }
            if (j - i > 1) {
                int bx0 = first.x0, bx1 = first.x1, by0 = first.y0;
                for (size_t k = i; k < j; ++k) {
                    remove_span(ids[k]);
                    ++removed;
                }
                insert_span({bx0, by0, bx1, end_y, c, SpanAxis::box, 0});
                ++added;
            }
            i = j;
        }
    }
}

void SpanIndex::compact_slots() {
    vector<Span> live;
    live.reserve(alive_count_);
    for (const auto &slot : slots_)
        if (slot.alive)
            live.push_back(slot.span);
    slots_.clear();
    free_ids_.clear();
    alive_count_ = 0;
    for (auto &list : tile_spans_)
        list.clear();
    for (int a = 0; a < 3; ++a)
        buckets_[a].clear();
    slots_.reserve(live.size());
    for (const Span &s : live)
        insert_span(s);
}

bool SpanIndex::compact_if_fragmented(const vector<int> &dirty_rows, UpdateStats &stats) {
    bool did_compact = false;
    // Measure fragmentation on dirty rows against minimal horizontal runs.
    size_t row_spans_seen = 0;
    size_t ref_runs = 0;
    unordered_set<size_t> seen_ids;
    for (int y : dirty_rows) {
        int ty = y / tile_size_;
        for (int tx = 0; tx < tiles_x_; ++tx) {
            for (const TileRef &ref : tile_spans_[size_t(ty) * size_t(tiles_x_) + size_t(tx)]) {
                if (!is_live(ref))
                    continue;
                const Span &s = slots_[ref.id].span;
                if (s.y0 <= y && y < s.y1 && seen_ids.insert(ref.id).second)
                    ++row_spans_seen;
            }
        }
        size_t row = size_t(y) * size_t(w_);
        for (int x = 0; x < w_;) {
            Color c = canvas_[row + size_t(x)];
            int end = x + 1;
            while (end < w_ && canvas_[row + size_t(end)] == c)
                ++end;
            if (c)
                ++ref_runs;
            x = end;
        }
    }
    stats.fragmentation_ratio = ref_runs ? double(row_spans_seen) / double(ref_runs) : 1.0;
    stats.dead_slot_ratio = dead_slot_ratio();

    // Bounded anti-fragmentation trigger (02-direct.md): >20% dead slots or >1.10x spans on dirty
    // rows when there are mixed-axis fragmented pieces.
    if (stats.dead_slot_ratio > 0.20 ||
        (ref_runs >= 16 && stats.fragmentation_ratio > 1.10 &&
         buckets_[int(SpanAxis::row)].size() + buckets_[int(SpanAxis::column)].size() +
                 buckets_[int(SpanAxis::box)].size() >
             0)) {
        // Re-merge any mixed row+box/col fragments strictly on the dirty rows when over 1.10x.
        if (ref_runs >= 16 && stats.fragmentation_ratio > 1.10) {
            for (int y : dirty_rows) {
                // Only collapse fragmented row pieces on this scanline if all spans touching y are
                // row spans.
                unordered_set<Color> all_row_colors;
                int ty = y / tile_size_;
                for (int tx = 0; tx < tiles_x_; ++tx) {
                    for (const TileRef &ref :
                         tile_spans_[size_t(ty) * size_t(tiles_x_) + size_t(tx)]) {
                        if (!is_live(ref))
                            continue;
                        const Span &s = slots_[ref.id].span;
                        if (s.axis == SpanAxis::row && s.y0 == y)
                            all_row_colors.insert(s.color);
                    }
                }
                if (!all_row_colors.empty())
                    merge_row_spans(y, all_row_colors, stats.removed_spans, stats.added_spans);
            }
        }
        if (dead_slot_ratio() > 0.20) {
            compact_slots();
            did_compact = true;
        }
        stats.dead_slot_ratio = dead_slot_ratio();
    }
    stats.compacted = did_compact;
    return did_compact;
}

UpdateStats SpanIndex::update(const Image &updated, int rx0, int ry0, int rx1, int ry1) {
    if (rx1 < 0)
        rx1 = w_;
    if (ry1 < 0)
        ry1 = h_;
    rx0 = max(0, rx0);
    ry0 = max(0, ry0);
    rx1 = min(w_, rx1);
    ry1 = min(h_, ry1);
    if (updated.w != w_ || updated.h != h_ || updated.pixels.size() != canvas_.size()) {
        UpdateStats stats;
        stats.tile_size = tile_size_;
        *this = from_image(updated, tile_size_);
        stats.fell_back = true;
        stats.total_spans = alive_count_;
        return stats;
    }
    if (rx0 >= rx1 || ry0 >= ry1) {
        UpdateStats stats;
        stats.tile_size = tile_size_;
        stats.total_spans = alive_count_;
        stats.reused_spans = alive_count_;
        stats.dead_slot_ratio = dead_slot_ratio();
        return stats;
    }
    return update_regions(updated, {{rx0, ry0, rx1 - rx0, ry1 - ry0}});
}

UpdateStats SpanIndex::update_regions(const Image &updated, const vector<SpanRect> &rois) {
    UpdateStats stats;
    stats.tile_size = tile_size_;
    if (updated.w != w_ || updated.h != h_ || updated.pixels.size() != canvas_.size()) {
        *this = from_image(updated, tile_size_);
        stats.fell_back = true;
        stats.total_spans = alive_count_;
        return stats;
    }

    // Clamp and collect non-empty ROIs.
    vector<SpanRect> clipped;
    clipped.reserve(rois.size());
    for (const auto &r : rois) {
        int x0 = max(0, r.x);
        int y0 = max(0, r.y);
        int x1 = min(w_, r.x + r.w);
        int y1 = min(h_, r.y + r.h);
        if (x0 < x1 && y0 < y1)
            clipped.push_back({x0, y0, x1 - x0, y1 - y0});
    }
    if (clipped.empty()) {
        stats.total_spans = alive_count_;
        stats.reused_spans = alive_count_;
        stats.dead_slot_ratio = dead_slot_ratio();
        return stats;
    }

    // Per-dirty-tile local bitmaps only — ZERO full-canvas dirty_mask allocation!
    const size_t total_tiles = size_t(tiles_x_) * size_t(tiles_y_);
    vector<int> tile_slot(total_tiles, -1);
    struct DirtyTile {
        int tx = 0, ty = 0, x0 = 0, y0 = 0, tw = 0, th = 0;
        vector<uint8_t> bits;
    };
    vector<DirtyTile> dirty_tiles;

    // Per-dirty-row exact x-intervals so sparse far-apart ROIs never scan empty space between them.
    unordered_map<int, vector<pair<int, int>>> dirty_row_intervals;
    vector<int> dirty_rows;
    vector<size_t> candidate_spans;
    unordered_set<size_t> seen_spans;
    vector<size_t> dirty_tile_indices;

    auto ensure_tile_bitmap = [&](int tx, int ty) -> DirtyTile & {
        size_t t_idx = size_t(ty) * size_t(tiles_x_) + size_t(tx);
        int &slot = tile_slot[t_idx];
        if (slot < 0) {
            int tx0 = tx * tile_size_;
            int ty0 = ty * tile_size_;
            int tw = min(w_, tx0 + tile_size_) - tx0;
            int th = min(h_, ty0 + tile_size_) - ty0;
            slot = int(dirty_tiles.size());
            DirtyTile dt;
            dt.tx = tx;
            dt.ty = ty;
            dt.x0 = tx0;
            dt.y0 = ty0;
            dt.tw = tw;
            dt.th = th;
            dt.bits.assign(size_t(tw) * size_t(th), 0);
            dirty_tiles.push_back(std::move(dt));
            dirty_tile_indices.push_back(t_idx);
        }
        return dirty_tiles[size_t(slot)];
    };

    auto is_dirty_pixel = [&](int x, int y) -> bool {
        int tx = x / tile_size_;
        int ty = y / tile_size_;
        int slot = tile_slot[size_t(ty) * size_t(tiles_x_) + size_t(tx)];
        if (slot < 0)
            return false;
        const DirtyTile &dt = dirty_tiles[size_t(slot)];
        return dt.bits[size_t(y - dt.y0) * size_t(dt.tw) + size_t(x - dt.x0)] != 0;
    };

    // Always verify pixels directly inside every ROI tile (never trusting tile hash alone,
    // making hash collisions strictly impossible to cause missed edits).
    for (const auto &r : clipped) {
        int rx0 = r.x, ry0 = r.y, rx1 = r.x + r.w, ry1 = r.y + r.h;
        int tx_start = rx0 / tile_size_, tx_end = (rx1 - 1) / tile_size_;
        int ty_start = ry0 / tile_size_, ty_end = (ry1 - 1) / tile_size_;
        for (int ty = ty_start; ty <= ty_end; ++ty) {
            for (int tx = tx_start; tx <= tx_end; ++tx) {
                int x0 = max(rx0, tx * tile_size_), x1 = min(rx1, (tx + 1) * tile_size_);
                int y0 = max(ry0, ty * tile_size_), y1 = min(ry1, (ty + 1) * tile_size_);
                for (int y = y0; y < y1; ++y) {
                    size_t row = size_t(y) * size_t(w_);
                    int run_start = -1;
                    for (int x = x0; x < x1; ++x) {
                        Color nc = normalize_color(updated.pixels[row + size_t(x)]);
                        if (nc != canvas_[row + size_t(x)]) {
                            DirtyTile &dt = ensure_tile_bitmap(tx, ty);
                            size_t local_idx =
                                size_t(y - dt.y0) * size_t(dt.tw) + size_t(x - dt.x0);
                            if (!dt.bits[local_idx]) {
                                dt.bits[local_idx] = 1;
                                ++stats.dirty_pixels;
                            }
                            if (run_start < 0)
                                run_start = x;
                        } else if (run_start >= 0) {
                            dirty_row_intervals[y].emplace_back(run_start, x);
                            run_start = -1;
                        }
                    }
                    if (run_start >= 0)
                        dirty_row_intervals[y].emplace_back(run_start, x1);
                }
            }
        }
    }

    if (stats.dirty_pixels == 0) {
        stats.total_spans = alive_count_;
        stats.reused_spans = alive_count_;
        stats.dead_slot_ratio = dead_slot_ratio();
        return stats;
    }

    // Fault injection point: severing the real geometry writer MUST fail any non-empty edit.
    pw::direct::check_fault("PW_FAULT_BREAK_GEOMETRY_WRITER",
                            "SpanIndex geometry writer disabled by fault injection");

    stats.dirty_tiles = dirty_tiles.size();
    for (const auto &dt : dirty_tiles)
        stats.dirty_bitmap_bytes += dt.bits.size();

    // Gather candidate spans ONLY from dirty tiles, compacting stale tile refs while iterating.
    for (size_t t_idx : dirty_tile_indices) {
        auto &list = tile_spans_[t_idx];
        size_t write = 0;
        for (const TileRef &ref : list) {
            if (!is_live(ref))
                continue;
            list[write++] = ref;
            if (seen_spans.insert(ref.id).second)
                candidate_spans.push_back(ref.id);
        }
        list.resize(write);
    }

    // Normalize per-row dirty intervals.
    dirty_rows.reserve(dirty_row_intervals.size());
    for (auto &[y, ivs] : dirty_row_intervals) {
        dirty_rows.push_back(y);
        sort(ivs.begin(), ivs.end());
        size_t out = 0;
        for (size_t i = 0; i < ivs.size(); ++i) {
            if (out > 0 && ivs[i].first <= ivs[out - 1].second)
                ivs[out - 1].second = max(ivs[out - 1].second, ivs[i].second);
            else
                ivs[out++] = ivs[i];
        }
        ivs.resize(out);
    }
    sort(dirty_rows.begin(), dirty_rows.end());

    const size_t initial_alive = alive_count_;
    unordered_map<int, unordered_set<Color>> row_merge_colors;
    unordered_map<int, unordered_set<Color>> col_merge_colors;
    unordered_set<Color> box_merge_colors;

    // 1. Cut every existing span that overlaps at least one dirty pixel.
    for (size_t id : candidate_spans) {
        if (!slots_[id].alive)
            continue;
        Span s = slots_[id].span;
        // Fast check against tile_slot & dirty_tiles inside span bbox.
        bool touches = false;
        int stx0 = s.x0 / tile_size_, stx1 = (s.x1 - 1) / tile_size_;
        int sty0 = s.y0 / tile_size_, sty1 = (s.y1 - 1) / tile_size_;
        for (int ty = sty0; ty <= sty1 && !touches; ++ty) {
            for (int tx = stx0; tx <= stx1 && !touches; ++tx) {
                int slot = tile_slot[size_t(ty) * size_t(tiles_x_) + size_t(tx)];
                if (slot < 0)
                    continue;
                const DirtyTile &dt = dirty_tiles[size_t(slot)];
                int ix0 = max(s.x0, dt.x0), ix1 = min(s.x1, dt.x0 + dt.tw);
                int iy0 = max(s.y0, dt.y0), iy1 = min(s.y1, dt.y0 + dt.th);
                for (int y = iy0; y < iy1 && !touches; ++y) {
                    const uint8_t *brow = dt.bits.data() + size_t(y - dt.y0) * size_t(dt.tw);
                    for (int x = ix0; x < ix1; ++x)
                        if (brow[size_t(x - dt.x0)]) {
                            touches = true;
                            break;
                        }
                }
            }
        }
        if (!touches)
            continue;

        uint64_t old_uid = s.uid;
        remove_span(id);
        ++stats.removed_spans;
        vector<uint64_t> replacements;

        if (s.axis == SpanAxis::row) {
            int x = s.x0;
            while (x < s.x1) {
                while (x < s.x1 && is_dirty_pixel(x, s.y0))
                    ++x;
                int start = x;
                while (x < s.x1 && !is_dirty_pixel(x, s.y0))
                    ++x;
                if (x > start) {
                    size_t nid = insert_span({start, s.y0, x, s.y1, s.color, SpanAxis::row, 0});
                    replacements.push_back(slots_[nid].span.uid);
                    ++stats.added_spans;
                    row_merge_colors[s.y0].insert(s.color);
                }
            }
        } else if (s.axis == SpanAxis::column) {
            int y = s.y0;
            while (y < s.y1) {
                while (y < s.y1 && is_dirty_pixel(s.x0, y))
                    ++y;
                int start = y;
                while (y < s.y1 && !is_dirty_pixel(s.x0, y))
                    ++y;
                if (y > start) {
                    size_t nid = insert_span({s.x0, start, s.x1, y, s.color, SpanAxis::column, 0});
                    replacements.push_back(slots_[nid].span.uid);
                    ++stats.added_spans;
                    col_merge_colors[s.x0].insert(s.color);
                }
            }
        } else {
            int band_start = -1;
            auto flush_band = [&](int band_end) {
                if (band_start >= 0 && band_end > band_start) {
                    size_t nid =
                        insert_span({s.x0, band_start, s.x1, band_end, s.color, SpanAxis::box, 0});
                    replacements.push_back(slots_[nid].span.uid);
                    ++stats.added_spans;
                    box_merge_colors.insert(s.color);
                }
                band_start = -1;
            };
            for (int y = s.y0; y < s.y1; ++y) {
                bool row_cut = false;
                if (dirty_row_intervals.contains(y)) {
                    for (int x = s.x0; x < s.x1; ++x)
                        if (is_dirty_pixel(x, y)) {
                            row_cut = true;
                            break;
                        }
                }
                if (!row_cut) {
                    if (band_start < 0)
                        band_start = y;
                    continue;
                }
                flush_band(y);
                int x = s.x0;
                while (x < s.x1) {
                    while (x < s.x1 && is_dirty_pixel(x, y))
                        ++x;
                    int start = x;
                    while (x < s.x1 && !is_dirty_pixel(x, y))
                        ++x;
                    if (x > start) {
                        size_t nid = insert_span({start, y, x, y + 1, s.color, SpanAxis::row, 0});
                        replacements.push_back(slots_[nid].span.uid);
                        ++stats.added_spans;
                        row_merge_colors[y].insert(s.color);
                    }
                }
            }
            flush_band(s.y1);
        }

        if (replacements.empty())
            ++stats.deleted_spans;
        else
            ++stats.split_spans;
        if (stats.lineage.size() < 4096)
            stats.lineage.push_back({old_uid, std::move(replacements)});
    }

    stats.reused_spans = initial_alive >= (stats.split_spans + stats.deleted_spans)
                             ? initial_alive - (stats.split_spans + stats.deleted_spans)
                             : 0;

    // 2. Commit new pixel values and emit minimal final row spans strictly across dirty intervals.
    for (int y : dirty_rows) {
        size_t row = size_t(y) * size_t(w_);
        for (auto [ix0, ix1] : dirty_row_intervals.at(y)) {
            int x = ix0;
            while (x < ix1) {
                Color nc = normalize_color(updated.pixels[row + size_t(x)]);
                int start = x;
                while (x < ix1 && normalize_color(updated.pixels[row + size_t(x)]) == nc) {
                    canvas_[row + size_t(x)] = nc;
                    ++x;
                }
                if (nc) {
                    insert_span({start, y, x, y + 1, nc, SpanAxis::row, 0});
                    ++stats.added_spans;
                    row_merge_colors[y].insert(nc);
                }
            }
        }
    }

    // 3. Recompute tile hashes for dirty tiles only.
    for (const auto &dt : dirty_tiles)
        tile_hashes_[size_t(dt.ty) * size_t(tiles_x_) + size_t(dt.tx)] =
            compute_tile_hash(dt.tx, dt.ty, canvas_);

    // 4. Deterministic neighbor merge across rows, columns, and box bands.
    vector<int> merge_ys;
    merge_ys.reserve(row_merge_colors.size());
    for (const auto &[y, _] : row_merge_colors)
        merge_ys.push_back(y);
    sort(merge_ys.begin(), merge_ys.end());
    for (int y : merge_ys)
        merge_row_spans(y, row_merge_colors.at(y), stats.removed_spans, stats.added_spans);

    vector<int> merge_xs;
    merge_xs.reserve(col_merge_colors.size());
    for (const auto &[x, _] : col_merge_colors)
        merge_xs.push_back(x);
    sort(merge_xs.begin(), merge_xs.end());
    for (int x : merge_xs)
        merge_column_spans(x, col_merge_colors.at(x), stats.removed_spans, stats.added_spans);

    if (!box_merge_colors.empty())
        merge_box_bands(box_merge_colors, stats.removed_spans, stats.added_spans);

    // 5. Bounded anti-fragmentation check & compaction.
    compact_if_fragmented(dirty_rows, stats);

    // Count colors that need path regeneration.
    for (int a = 0; a < 3; ++a)
        for (auto &[c, b] : buckets_[a])
            if (b.dirty)
                ++stats.rebuilt_colors;

    stats.total_spans = alive_count_;
    return stats;
}

string SpanIndex::emit_incremental() {
    Image stub{w_, h_, {}};
    string out = header(stub);
    static constexpr SpanAxis axes[3] = {SpanAxis::row, SpanAxis::column, SpanAxis::box};
    for (int a = 0; a < 3; ++a) {
        auto &map_ref = buckets_[a];
        vector<pair<uint32_t, Color>> order;
        order.reserve(map_ref.size());
        for (auto it = map_ref.begin(); it != map_ref.end();) {
            if (it->second.dirty) {
                if (it->second.ids.empty()) {
                    it = map_ref.erase(it);
                    continue;
                }
                rebuild_bucket(a, it->first, it->second);
            }
            if (!it->second.cached_paths.empty())
                order.emplace_back(color_order_key(it->first), it->first);
            ++it;
        }
        if (order.empty())
            continue;
        sort(order.begin(), order.end());
        out += "<g shape-rendering=\"crispEdges\"";
        if (any_of(order.begin(), order.end(),
                   [](auto entry) { return (entry.second >> 24) != 255; }))
            out += composite_alpha;
        if (axes[a] == SpanAxis::row)
            out += " fill=\"none\" transform=\"translate(0 .5)\"";
        else if (axes[a] == SpanAxis::column)
            out += " fill=\"none\" transform=\"translate(.5 0)\"";
        out += ">";
        unsigned alpha = 255;
        for (auto [_, c] : order) {
            if ((c >> 24) != alpha) {
                if (alpha != 255)
                    out += "</g>";
                alpha = c >> 24;
                if (alpha != 255)
                    out += "<g opacity=\"" + opacity(alpha) + "\">";
            }
            out += map_ref.at(c).cached_paths;
        }
        if (alpha != 255)
            out += "</g>";
        out += "</g>";
    }
    out += "</svg>";
    return out;
}

string SpanIndex::emit_canonical_rows() const {
    // Derive canonical row runs purely from live Span geometry (never from PNG pixels
    // or the legacy full-image converter), merging contiguous scanline segments per color.
    unordered_map<Color, vector<Span>> by_color;
    for (const auto &slot : slots_) {
        if (!slot.alive)
            continue;
        const Span &s = slot.span;
        auto &vec = by_color[s.color];
        for (int y = s.y0; y < s.y1; ++y)
            vec.push_back({s.x0, y, s.x1, y + 1, s.color, SpanAxis::row, 0});
    }
    for (auto &[c, runs] : by_color) {
        sort(runs.begin(), runs.end(),
             [](const Span &a, const Span &b) { return a.y0 != b.y0 ? a.y0 < b.y0 : a.x0 < b.x0; });
        size_t w = 0;
        for (size_t i = 0; i < runs.size(); ++i) {
            if (w > 0 && runs[w - 1].y0 == runs[i].y0 && runs[w - 1].x1 == runs[i].x0)
                runs[w - 1].x1 = runs[i].x1;
            else
                runs[w++] = runs[i];
        }
        runs.resize(w);
    }
    return emit_single_axis_svg(w_, h_, SpanAxis::row, by_color);
}

string SpanIndex::emit_canonical_from_geometry(string *layout_out, bool compressed,
                                               Order order) const {
    Scanlines rows(h_);
    for (const auto &slot : slots_) {
        if (!slot.alive)
            continue;
        const auto &s = slot.span;
        for (int y = s.y0; y < s.y1; ++y)
            rows[y].push_back({s.x0, s.x1, s.color});
    }
    return canonical_geometry(std::move(rows), w_, compressed, layout_out, order);
}

vector<uint64_t> SpanIndex::live_uids() const {
    vector<uint64_t> out;
    out.reserve(alive_count_);
    for (const auto &slot : slots_)
        if (slot.alive)
            out.push_back(slot.span.uid);
    sort(out.begin(), out.end());
    return out;
}

bool SpanIndex::verify(string *error) const {
    auto fail = [&](const string &msg) {
        if (error)
            *error = msg;
        return false;
    };
    vector<uint8_t> occ(canvas_.size(), 0);
    size_t counted = 0;
    for (size_t id = 0; id < slots_.size(); ++id) {
        if (!slots_[id].alive)
            continue;
        ++counted;
        const Span &s = slots_[id].span;
        if (!(s.color >> 24))
            return fail("zero-alpha span emitted");
        if (s.x0 < 0 || s.y0 < 0 || s.x1 > w_ || s.y1 > h_ || s.x0 >= s.x1 || s.y0 >= s.y1)
            return fail("out-of-bounds span");
        if (s.axis == SpanAxis::row && s.y1 != s.y0 + 1)
            return fail("row span height != 1");
        if (s.axis == SpanAxis::column && s.x1 != s.x0 + 1)
            return fail("column span width != 1");
        for (int y = s.y0; y < s.y1; ++y) {
            size_t row = size_t(y) * size_t(w_);
            for (int x = s.x0; x < s.x1; ++x) {
                size_t idx = row + size_t(x);
                if (occ[idx])
                    return fail("overdraw at " + to_string(x) + "," + to_string(y));
                if (canvas_[idx] != s.color)
                    return fail("color mismatch at " + to_string(x) + "," + to_string(y));
                occ[idx] = 1;
            }
        }
    }
    if (counted != alive_count_)
        return fail("alive span count mismatch");
    for (size_t i = 0; i < canvas_.size(); ++i)
        if (!occ[i] && (canvas_[i] >> 24))
            return fail("uncovered visible pixel at " + to_string(i % size_t(w_)) + "," +
                        to_string(i / size_t(w_)));
    return true;
}

} // namespace pw::delivery
