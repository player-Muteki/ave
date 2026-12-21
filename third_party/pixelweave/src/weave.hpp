#pragma once
#include "publish.hpp"
#include <array>
#include <cstdint>
#include <filesystem>
#include <string>
#include <vector>

namespace pw {
using Color = uint32_t; // straight 0xAARRGGBB, unless explicitly premultiplied
using Pixels = std::vector<Color>;
struct Image {
    int w, h;
    Pixels pixels;
    Color at(int x, int y) const { return pixels[y * w + x]; }
};
struct Error {
    size_t changed = 0;
    int maximum = 0;
    double rmse = 0;
};
enum class Mode { exact, gradient, trace, single_cover };
enum class Order { color, bands };
struct Options {
    Mode mode = Mode::exact;
    int tolerance = 8, palette = 32, tile = 16;
    unsigned jobs = 0; // zero selects automatic SVGZ compression concurrency
    double simplify = 1.0;
    Order order = Order::color;
    bool fast = false, compressed = false, verbose = false;
};
struct Result {
    std::string data, method;
    Error error;
    size_t svg_size = 0;
};
enum class Layout { rows, columns, spatial, mixed, rectangles, adaptive, hybrid };
Image read_png(const std::filesystem::path &);
Image read_image(const std::filesystem::path &);
Pixels render(const std::string &, int w, int h);
Pixels render_region(const std::string &, int canvas_w, int canvas_h, int x, int y, int w, int h);
Color premultiply(Color);
int difference(Color, Color);
Error compare(const Image &, const Pixels &);
std::string color(Color);
std::string number(double);
std::string opacity(unsigned);
std::string header(const Image &);
std::string gzip(const std::string &);
std::string paths(const Image &, Layout, Order = Order::color);
std::string gradients(const Image &, int tolerance, int tile);
std::string trace(const Image &, int palette, double simplify);
std::string layered(const Image &, const Options &);
Result convert(const Image &, const Options &);
} // namespace pw
