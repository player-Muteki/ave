#include "delivery.hpp"
#include "opacity.hpp"
#include <charconv>
#include <unordered_map>

namespace pw::delivery {
namespace {
using namespace std;

// Restricted byte grammar, deliberately independent of both the XML reader
// for editable artwork and the encoder's run enumeration. No entity expansion,
// ignored whitespace, foreign attributes, inherited defaults or arbitrary nesting.
class Scanner {
    string_view text;
    const Image &target;
    vector<bool> occupied;
    Coverage counts;
    uint8_t seen_axes = 0;
    int last_axis_rank = -1;
    enum class Axis { row, column, box };

    [[noreturn]] static void invalid() {
        throw Refusal("NONCANONICAL_SVG", "unexpected SVG structure or geometry");
    }
    bool take(string_view token) {
        if (!text.starts_with(token))
            return false;
        text.remove_prefix(token.size());
        return true;
    }
    void expect(string_view token) {
        if (!take(token))
            invalid();
    }
    int number() {
        int value;
        auto [end, error] = from_chars(text.data(), text.data() + text.size(), value);
        if (error != errc{} || value < -32767 || value > 32767)
            invalid();
        text.remove_prefix(end - text.data());
        return value;
    }
    unsigned alpha() {
        static const auto levels = [] {
            unordered_map<string, unsigned> values;
            for (unsigned a = 1; a < 255; ++a)
                values.emplace(opacity(a), a);
            return values;
        }();
        auto end = text.find('"');
        if (end > 8)
            invalid();
        auto it = levels.find(string(text.substr(0, end)));
        if (it == levels.end())
            invalid();
        text.remove_prefix(end);
        expect("\">");
        return it->second;
    }
    Color ink(unsigned a) {
        expect("#");
        auto end = text.find('"');
        if (end != 3 && end != 6)
            invalid();
        Color rgb = 0;
        for (char c : text.substr(0, end)) {
            if (c >= '0' && c <= '9')
                rgb = rgb * 16 + c - '0';
            else if (c >= 'a' && c <= 'f')
                rgb = rgb * 16 + c - 'a' + 10;
            else
                invalid();
        }
        text.remove_prefix(end);
        if (end == 3)
            rgb = ((rgb & 0xf00) << 8 | (rgb & 0xf0) << 4 | (rgb & 15)) * 17;
        return (a << 24) | rgb;
    }
    void paint(int x, int y, int w, int h, Color c) {
        if (x < 0 || y < 0 || w < 1 || h < 1 || x + w > target.w || y + h > target.h)
            throw Refusal("NONCANONICAL_SVG", "geometry outside canvas or empty", x, y);
        for (int v = y; v < y + h; ++v)
            for (int u = x; u < x + w; ++u) {
                auto index = v * target.w + u;
                if (occupied[index])
                    throw Refusal("OVERDRAW", "pixel painted twice", u, v);
                if (target.pixels[index] != c)
                    throw Refusal("PIXEL_MISMATCH", "unapproved paint or opacity", u, v);
                occupied[index] = true;
                ++counts.visible;
            }
        ++counts.segments;
    }
    void path(Axis axis, unsigned a) {
        expect(axis == Axis::box ? "<path fill=\"" : "<path stroke=\"");
        Color color = ink(a);
        expect("\" d=\"");
        int u = 0, v = 0, segments = 0;
        do {
            if (++segments > 4096)
                invalid();
            bool relative = take("m");
            if (!relative)
                expect("M");
            int x = number() + (relative ? u : 0);
            if (!text.starts_with("-"))
                expect(" ");
            int y = number() + (relative ? v : 0);
            u = x;
            v = y;
            if (axis == Axis::column) {
                expect("v");
                int height = number();
                paint(x, y, 1, height, color);
                v += height;
            } else {
                expect("h");
                int width = number();
                if (axis == Axis::box) {
                    expect("v");
                    int height = number();
                    expect("h");
                    if (number() != -width)
                        invalid();
                    expect("z");
                    paint(x, y, width, height, color);
                    // A closepath resets the current point to this subpath's start.
                } else {
                    paint(x, y, width, 1, color);
                    u += width;
                }
            }
        } while (!take("\"/>"));
        ++counts.paths;
    }
    void group() {
        expect("<g shape-rendering=\"crispEdges\"");
        bool composite = take(composite_alpha);
        size_t start = counts.alpha_groups;
        Axis axis = Axis::box;
        if (!take(">")) {
            expect(" fill=\"none\" transform=\"translate(");
            if (take("0 .5)\">"))
                axis = Axis::row;
            else {
                expect(".5 0)\">");
                axis = Axis::column;
            }
        }
        int axis_rank = axis == Axis::box ? 0 : (axis == Axis::row ? 1 : 2);
        if ((seen_axes & uint8_t(1u << axis_rank)) || axis_rank < last_axis_rank)
            counts.banded_hint = true;
        seen_axes |= uint8_t(1u << axis_rank);
        last_axis_rank = axis_rank;
        do {
            if (take("<g opacity=\"")) {
                unsigned a = alpha();
                do {
                    path(axis, a);
                } while (!take("</g>"));
                ++counts.alpha_groups;
            } else
                path(axis, 255);
        } while (!take("</g>"));
        if (composite != (counts.alpha_groups != start))
            invalid();
        ++counts.groups;
    }

  public:
    Scanner(string_view svg, const Image &im) : text(svg), target(im), occupied(im.pixels.size()) {}
    Coverage run() {
        if (text.find("<desc") != string_view::npos || text.find("<metadata") != string_view::npos)
            throw Refusal("HISTORY_PRESENT", "descriptions and metadata are private");
        auto width = to_string(target.w), height = to_string(target.h);
        expect("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"" + width + "\" height=\"" +
               height + "\" viewBox=\"0 0 " + width + " " + height + "\">");
        while (!take("</svg>"))
            group();
        if (!text.empty())
            invalid();
        for (size_t i = 0; i < occupied.size(); ++i)
            if (!occupied[i] && (target.pixels[i] >> 24))
                throw Refusal("MISSING_PAINT", "visible pixel uncovered", int(i % target.w),
                              int(i / target.w));
        return counts;
    }
};
} // namespace

Coverage prove(std::string_view xml, const Image &expected) {
    if (xml.size() > byte_limit)
        throw Refusal("OUTPUT_LIMIT", "XML exceeds 256 MiB");
    return Scanner(xml, expected).run();
}
} // namespace pw::delivery
