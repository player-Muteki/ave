#pragma once
#include "weave.hpp"
namespace pw {
struct Palette {
    std::vector<Color> colors;
    std::vector<int> labels;
};
std::string outlines(const Image &, const Palette &, double simplify);
// Empty when the input exceeds the palette budget.
std::string flat(const Image &, int limit);
} // namespace pw
