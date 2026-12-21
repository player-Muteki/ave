#include "direct/pixel_patch.hpp"
#include <cassert>
#include <iostream>
#include <vector>

using namespace pw::direct;
using pw::studio::J;
using pw::studio::Raster;

namespace {

Raster make_canvas(int w, int h, uint16_t r, uint16_t g, uint16_t b, uint16_t a) {
    Raster im;
    im.w = w;
    im.h = h;
    im.depth = 8;
    im.linear = false;
    im.data.assign(size_t(w) * size_t(h), {r, g, b, a});
    return im;
}

} // namespace

int main() {
    // 1. Sparse pixel writes strictly hard-clipped to W_k
    auto img = make_canvas(16, 16, 10 * 257, 20 * 257, 30 * 257, 200 * 257);
    std::vector<uint8_t> wmask(16 * 16, 0);
    for (int y = 4; y < 12; ++y)
        for (int x = 4; x < 12; ++x)
            wmask[size_t(y) * 16 + size_t(x)] = 1;

    J g1 = {{"pixels", J::array({
                {{"x", 5}, {"y", 5}, {"rgba", {255, 0, 128, 255}}},
                {{"x", 2}, {"y", 2}, {"rgba", {255, 255, 255, 255}}}, // outside mask -> clipped!
                {{"x", 100}, {"y", 100}, {"rgb", {1, 2, 3}}}           // outside canvas -> clipped!
            })}};
    auto s1 = apply_pixel_patch(img, wmask, g1, false);
    assert(s1.requested == 3);
    assert(s1.written == 1);
    assert(s1.clipped == 2);
    assert(s1.changed == 1);
    // Inside mask pixel changed exactly
    assert(img.data[5 * 16 + 5][0] == 255 * 257);
    assert(img.data[5 * 16 + 5][1] == 0);
    assert(img.data[5 * 16 + 5][2] == 128 * 257);
    assert(img.data[5 * 16 + 5][3] == 255 * 257);
    // Outside mask pixel completely untouched
    assert(img.data[2 * 16 + 2][0] == 10 * 257);
    assert(img.data[2 * 16 + 2][3] == 200 * 257);

    // 2. lockAlpha preserves original alpha channel
    J g2 = {{"pixels", J::array({{{"x", 6}, {"y", 6}, {"rgba", {100, 150, 200, 50}}}})},
            {"lockAlpha", true}};
    auto s2 = apply_pixel_patch(img, wmask, g2, true);
    assert(s2.written == 1 && s2.changed == 1);
    assert(img.data[6 * 16 + 6][0] == 100 * 257);
    assert(img.data[6 * 16 + 6][3] == 200 * 257); // alpha preserved!

    // 3. Compact rect + base64 rgba8 (2x1 patch: [255,0,0,255] and [0,255,0,255])
    // bytes: FF 00 00 FF 00 FF 00 FF -> base64: /wAA/wD/AP8=
    J g3 = {{"rect", {7, 7, 2, 1}}, {"rgba8", "/wAA/wD/AP8="}};
    auto s3 = apply_pixel_patch(img, wmask, g3, false);
    assert(s3.written == 2 && s3.clipped == 0);
    assert(img.data[7 * 16 + 7][0] == 255 * 257 && img.data[7 * 16 + 7][1] == 0);
    assert(img.data[7 * 16 + 8][0] == 0 && img.data[7 * 16 + 8][1] == 255 * 257);

    // 4. Blend "over" with opacity 0.5 in physically-accurate linear light:
    // linear 0.5*(1,0,0) + 0.5*(0,0,1) = (0.5,0,0.5) linear -> ~188/255 sRGB (no dark seam!)
    J g4 = {{"pixels", J::array({{{"x", 7}, {"y", 7}, {"rgba", {0, 0, 255, 255}}}})},
            {"blend", "over"}, {"opacity", 0.5}};
    auto s4 = apply_pixel_patch(img, wmask, g4, false);
    assert(s4.written == 1);
    assert(img.data[7 * 16 + 7][0] > 183 * 257 && img.data[7 * 16 + 7][0] < 192 * 257);
    assert(img.data[7 * 16 + 7][2] > 183 * 257 && img.data[7 * 16 + 7][2] < 192 * 257);

    // 5. Parity on 16-bit linear raster
    Raster lin{16, 16, 16, true, std::vector<pw::studio::Sample>(16 * 16, {65535, 0, 0, 65535})};
    auto s5 = apply_pixel_patch(lin, wmask, g4, false);
    assert(s5.written == 1);
    auto p_srgb = img.pixel(7, 7);
    auto p_lin = lin.pixel(7, 7);
    assert(std::abs(p_srgb.r - p_lin.r) < 0.01f && std::abs(p_srgb.b - p_lin.b) < 0.01f);

    std::cout << "pixel_patch_test: ALL PASSED\n";
    return 0;
}
