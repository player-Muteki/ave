#include "direct/diffusion_curves.hpp"
#include "direct/sculpt.hpp"
#include <cassert>
#include <cmath>
#include <iostream>
#include <vector>

using namespace pw::direct;
using pw::studio::J;
using pw::studio::Pixel;
using pw::studio::Raster;
using pw::studio::Rect;

namespace {
Raster make_linear_from_srgb(const Raster &srgb) {
    Raster lin{srgb.w, srgb.h, 16, true, std::vector<pw::studio::Sample>(srgb.data.size())};
    for (int y = 0; y < srgb.h; ++y)
        for (int x = 0; x < srgb.w; ++x)
            lin.data[size_t(y) * size_t(srgb.w) + size_t(x)] =
                pw::studio::encode(srgb.pixel(x, y), true);
    return lin;
}

float max_linear_diff(const Raster &a, const Raster &b) {
    float md = 0.0f;
    for (int y = 0; y < a.h; ++y) {
        for (int x = 0; x < a.w; ++x) {
            Pixel pa = a.pixel(x, y);
            Pixel pb = b.pixel(x, y);
            md = std::max(md, std::fabs(pa.r - pb.r));
            md = std::max(md, std::fabs(pa.g - pb.g));
            md = std::max(md, std::fabs(pa.b - pb.b));
            md = std::max(md, std::fabs(pa.a - pb.a));
        }
    }
    return md;
}
} // namespace

int main() {
    // 1. Diffusion curves: red on left side, blue on right side -> smooth linear-light gradient!
    Raster dc;
    dc.w = 32;
    dc.h = 32;
    dc.depth = 8;
    dc.linear = false;
    dc.data.assign(32 * 32, {128 * 257, 128 * 257, 128 * 257, 65535});
    Raster dc_lin = make_linear_from_srgb(dc);
    std::vector<uint8_t> wmask(32 * 32, 0);
    for (int y = 4; y < 28; ++y)
        for (int x = 4; x < 28; ++x)
            wmask[size_t(y) * 32 + size_t(x)] = 1;

    J dcg = {{"curves", J::array({
                 {{"points", J::array({{6, 6}, {6, 26}})}, {"color", {255, 0, 0}}},
                 {{"points", J::array({{25, 6}, {25, 26}})}, {"color", {0, 0, 255}}}
             })},
             {"boundaryMode", "curves"},
             {"iterations", 32}};
    size_t dc_chg = apply_diffusion_curves(dc, Rect{4, 4, 24, 24}, wmask, dcg, true);
    size_t dc_lin_chg = apply_diffusion_curves(dc_lin, Rect{4, 4, 24, 24}, wmask, dcg, true);
    assert(dc_chg > 100 && dc_lin_chg > 100);
    auto left_px = dc.data[16 * 32 + 8];
    auto right_px = dc.data[16 * 32 + 23];
    assert(left_px[0] > left_px[2]);
    assert(right_px[2] > right_px[0]);
    assert(dc.data[0][0] == 128 * 257);
    // Physical linear-light parity between sRGB8 and 16-bit linear rasters!
    assert(max_linear_diff(dc, dc_lin) < 0.01f);

    // 1b. 256x256 AMG convergence test: red at x=4, blue at x=251, full harmonic propagation!
    {
        const int S = 256;
        Raster big{S, S, 8, false, std::vector<pw::studio::Sample>(size_t(S) * S, {0, 255 * 257, 0, 65535})};
        std::vector<uint8_t> bm(size_t(S) * S, 1);
        J big_g = {{"curves", J::array({
                       {{"points", J::array({{4, 0}, {4, 255}})}, {"color", {255, 0, 0}}},
                       {{"points", J::array({{251, 0}, {251, 255}})}, {"color", {0, 0, 255}}}
                   })},
                   {"boundaryMode", "curves"}};
        size_t ch = apply_diffusion_curves(big, Rect{0, 0, S, S}, bm, big_g, true);
        assert(ch > 60000);
        // At center x=127..128, green (initial value 1.0) must vanish (< 0.01) and red/blue must
        // meet at linear 0.50 (+/- 0.02)! Single-grid 120-iter SOR completely fails this!
        Pixel mid = big.pixel(128, 128);
        assert(mid.g < 0.01f);
        assert(std::fabs(mid.r - 0.5f) < 0.025f);
        assert(std::fabs(mid.b - 0.5f) < 0.025f);
    }

    // 2. Sculpt 2.5D dome: top-left lit brighter than bottom-right shadow + linear parity
    Raster sc;
    sc.w = 32;
    sc.h = 32;
    sc.depth = 8;
    sc.linear = false;
    sc.data.assign(32 * 32, {100 * 257, 100 * 257, 100 * 257, 65535});
    Raster sc_lin = make_linear_from_srgb(sc);
    J scg = {{"shapes", J::array({
                 {{"type", "dome"}, {"points", J::array({{16, 16}})}, {"radius", 10.0}, {"height", 8.0}}
             })},
             {"albedo", {200, 160, 140}},
             {"lightDir", {-0.6, -0.6, 0.52}},
             {"wrapSss", 0.35},
             {"creviceAo", 0.3}};
    size_t sc_chg = apply_sculpt(sc, Rect{4, 4, 24, 24}, wmask, scg, true);
    size_t sc_lin_chg = apply_sculpt(sc_lin, Rect{4, 4, 24, 24}, wmask, scg, true);
    assert(sc_chg > 100 && sc_lin_chg > 100);
    assert(sc.data[12 * 32 + 12][0] > sc.data[20 * 32 + 20][0]);
    assert(max_linear_diff(sc, sc_lin) < 0.01f);

    // 3. Texture transfer: noisy donor transfers high-frequency variance onto flat target + linear parity
    Raster src;
    src.w = 32;
    src.h = 32;
    src.depth = 8;
    src.linear = false;
    src.data.assign(32 * 32, {120 * 257, 120 * 257, 120 * 257, 65535});
    for (int y = 0; y < 8; ++y)
        for (int x = 0; x < 8; ++x)
            src.data[size_t(y) * 32 + size_t(x)] = {
                    uint16_t(((x + y) & 1 ? 150 : 90) * 257),
                    uint16_t(((x + y) & 1 ? 150 : 90) * 257),
                    uint16_t(((x + y) & 1 ? 150 : 90) * 257), 65535};
    Raster dst = src;
    for (int y = 8; y < 24; ++y)
        for (int x = 8; x < 24; ++x)
            dst.data[size_t(y) * 32 + size_t(x)] = {120 * 257, 120 * 257, 120 * 257, 65535};
    Raster src_lin = make_linear_from_srgb(src);
    Raster dst_lin = make_linear_from_srgb(dst);
    J ttg = {{"donorRect", {0, 0, 8, 8}}, {"strength", 1.0}, {"blurRadius", 2}};
    size_t tt_chg = apply_texture_transfer(dst, src, Rect{8, 8, 16, 16}, wmask, nullptr, ttg, true);
    size_t tt_lin_chg = apply_texture_transfer(dst_lin, src_lin, Rect{8, 8, 16, 16}, wmask, nullptr, ttg, true);
    assert(tt_chg > 100 && tt_lin_chg > 100);
    assert(dst.data[10 * 32 + 10][0] != dst.data[10 * 32 + 11][0]);
    assert(max_linear_diff(dst, dst_lin) < 0.01f);

    std::cout << "creative_primitives_test: ALL PASSED\n";
    return 0;
}
