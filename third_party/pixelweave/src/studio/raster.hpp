#pragma once
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <string>
#include <vector>

namespace pw::studio {
struct Rect {
    int x, y, w, h;
    bool has(int u, int v) const { return u >= x && v >= y && u < x + w && v < y + h; }
    Rect intersect(Rect b) const {
        int l = std::max(x, b.x), t = std::max(y, b.y);
        return {l, t, std::max(0, std::min(x + w, b.x + b.w) - l),
                std::max(0, std::min(y + h, b.y + b.h) - t)};
    }
};
// Untouched samples stay in their original transfer function, including hidden RGB.
using Sample = std::array<uint16_t, 4>;
struct Pixel {
    float r = 0, g = 0, b = 0, a = 0;
    Pixel operator+(Pixel p) const { return {r + p.r, g + p.g, b + p.b, a + p.a}; }
    Pixel operator*(float f) const { return {r * f, g * f, b * f, a * f}; }
};
inline float unit(float x) { return std::clamp(x, 0.f, 1.f); }
inline float luminance(Pixel p) { return .2126f * p.r + .7152f * p.g + .0722f * p.b; }
inline Pixel mix(Pixel a, Pixel b, float t) { return a * (1 - t) + b * t; }
struct Raster {
    int w = 0, h = 0, depth = 16;
    bool linear = false;
    std::vector<Sample> data;
    Rect bounds() const { return {0, 0, w, h}; }
    Sample at(int x, int y) const { return data[y * w + x]; }
    Pixel pixel(int x, int y) const;
};
Sample encode(Pixel p, bool linear);
Raster decode_png(const std::string &bytes, bool mask = false);
Raster decode_jpeg(const std::string &bytes);
Raster decode_array(const std::string &bytes, bool alpha);
std::string encode_png(const Raster &im);
Raster render_svg(std::string bytes);
// Rasterize only `view` of the document so large canvases never allocate at full size.
Raster render_svg_region(std::string bytes, Rect view);
std::string hash(const std::string &bytes);
} // namespace pw::studio
