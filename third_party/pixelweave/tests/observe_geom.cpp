#include "direct/observe_geom.hpp"
#include <cassert>
#include <iostream>
#include <vector>

using namespace pw::direct;
using pw::studio::Raster;
using pw::studio::Rect;

int main() {
    // 64x64 canvas with a bright 32x12 horizontal bar in the middle
    Raster r;
    r.w = 64;
    r.h = 64;
    r.depth = 8;
    r.linear = false;
    r.data.assign(64 * 64, {20 * 257, 20 * 257, 20 * 257, 65535});
    std::vector<uint8_t> mask(64 * 64, 0);
    for (int y = 26; y < 38; ++y) {
        for (int x = 16; x < 48; ++x) {
            r.data[size_t(y) * 64 + size_t(x)] = {240 * 257, 240 * 257, 240 * 257, 65535};
            mask[size_t(y) * 64 + size_t(x)] = 1;
        }
    }

    // 1. Contour + Chamfer skeleton extraction
    auto g = extract_contour_and_skeleton(r, Rect{0, 0, 64, 64}, &mask);
    assert(g.contains("contours") && !g["contours"].empty());
    assert(g.contains("skeleton"));
    assert(g["skeleton"]["srcCenterline"].size() >= 3);
    assert(g["skeleton"]["srcWidths"].size() == g["skeleton"]["srcCenterline"].size());
    // Half-width of a 12px tall bar should be around 5..7px
    double mid_w = g["skeleton"]["srcWidths"][g["skeleton"]["srcWidths"].size() / 2].get<double>();
    assert(mid_w >= 4.0 && mid_w <= 7.5);

    // 2. includePixels with blocked_read privacy enforcement
    std::vector<uint8_t> blocked(64 * 64, 0);
    blocked[27 * 64 + 17] = 1;
    auto px = extract_roi_pixels(r, Rect{16, 26, 4, 4}, &blocked);
    assert(px["rows"].size() == 4 && px["rows"][0].size() == 4);
    assert(px["rows"][0][0][0].get<int>() == 240);
    assert(px["rows"][1][1].is_null()); // blocked pixel MUST be null!

    std::cout << "observe_geom_test: ALL PASSED\n";
    return 0;
}
