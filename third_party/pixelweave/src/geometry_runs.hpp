#pragma once
#include "weave.hpp"

namespace pw {
// Half-open intervals on one scanline. Only visible spans are present.
struct ColorRun {
    int begin, end;
    Color color;
};
using Scanlines = std::vector<std::vector<ColorRun>>;
std::string canonical_geometry(Scanlines rows, int width, bool compressed,
                               std::string *layout_name = nullptr, Order order = Order::color);
} // namespace pw
