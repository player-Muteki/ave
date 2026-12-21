#pragma once
#include "repair.hpp"

namespace pw::repair {
studio::Pixel sample(const std::vector<studio::Pixel> &colors, int w, int source,
                     uint16_t fraction);
struct Phase {
    float distance = 1e6, arc = 0;
    int line = -1;
};
struct Texture {
    const Plan &plan;
    const Operation &op;
    unsigned variant;
    const std::vector<uint32_t> &region;
    const std::vector<uint8_t> &eligible, &radius;
    const std::vector<studio::Pixel> &colors;
    const std::vector<int> &order;
    const std::vector<Phase> &phase;
    std::vector<int> &from, &uses;
    J pyramid();
    J seams();
    J propagate(std::vector<uint16_t> &fractions);
};
inline uint32_t scramble(uint32_t x) {
    x ^= x >> 16;
    x *= 0x7feb352d;
    x ^= x >> 15;
    x *= 0x846ca68b;
    return x ^ (x >> 16);
}
inline float error(studio::Pixel a, studio::Pixel b) {
    auto sq = [](float x) { return x * x; };
    return sq(a.r - b.r) + sq(a.g - b.g) + sq(a.b - b.b) + sq(a.a - b.a);
}
} // namespace pw::repair
