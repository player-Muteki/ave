#pragma once
#include "lighting.hpp"

namespace pw::repair {
struct Blend {
    const Plan &plan;
    const Operation &op;
    const std::vector<uint32_t> &region;
    const std::vector<uint8_t> &legal, &radius;
    const std::vector<int> &order, &from;
    const std::vector<studio::Pixel> &colors;
    const std::vector<uint16_t> &fractions;
    const Lighting &light;
    const Raster &previous;

    std::vector<studio::Pixel> compose(J &statistics) const;
};
} // namespace pw::repair
