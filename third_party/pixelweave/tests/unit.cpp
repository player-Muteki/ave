#include "delivery/delivery.hpp"
#include "outline.hpp"
#include <algorithm>
#include <cmath>
#include <iostream>
#include <random>
#include <stdexcept>
using namespace pw;
using namespace std;
void require(bool ok, const string &why) {
    if (!ok)
        throw runtime_error(why);
}
void check(const Image &im) {
    for (auto layout : {Layout::rows, Layout::columns, Layout::mixed, Layout::rectangles,
                        Layout::spatial, Layout::adaptive}) {
        string doc = header(im) + paths(im, layout) + "</svg>";
        auto coverage = delivery::prove(doc, im);
        auto expected =
            count_if(im.pixels.begin(), im.pixels.end(), [](Color c) { return (c >> 24) != 0; });
        require(coverage.visible == size_t(expected), "single coverage check");
        auto raster = render(doc, im.w, im.h);
        auto e = compare(im, raster);
        if (e.changed) {
            for (size_t i = 0; i < raster.size(); ++i)
                if (raster[i] != premultiply(im.pixels[i])) {
                    cerr << "layout=" << int(layout) << " i=" << i << " " << hex << im.pixels[i]
                         << " expected " << premultiply(im.pixels[i]) << " got " << raster[i] << dec
                         << '\n';
                    break;
                }
            throw runtime_error("layout changed pixels");
        }
    }
}
int main() try {
    mt19937 rng(20261213);
    for (int i = 0; i < 60; ++i) {
        Image im{1 + int(rng() % 31), 1 + int(rng() % 25), {}};
        for (int j = 0; j < im.w * im.h; ++j)
            im.pixels.push_back(0xff000000u | (rng() % 6) * 0x252525u);
        check(im);
        auto doc = header(im) + trace(im, 6, 0) + "</svg>";
        require(compare(im, render(doc, im.w, im.h)).maximum == 0, "contour topology");
    }
    for (int k = 0; k < 8; ++k) {
        Image random_alpha{17, 19, Pixels(17 * 19)};
        for (auto &c : random_alpha.pixels)
            c = rng();
        check(random_alpha);
    }
    for (auto dims : {pair{1, 137}, pair{139, 1}, pair{37, 41}, pair{64, 65}}) {
        Image noise{dims.first, dims.second, Pixels(dims.first * dims.second)};
        for (auto &c : noise.pixels)
            c = rng() | 0xff000000u;
        for (int tolerance : {1, 4, 8, 24, 63, 128, 255}) {
            auto body = gradients(noise, tolerance, 7);
            auto actual = render(header(noise) + body + "</svg>", noise.w, noise.h);
            require(compare(noise, actual).maximum <= tolerance, "residual bound");
            require(all_of(actual.begin(), actual.end(), [](Color c) { return (c >> 24) == 255; }),
                    "coverage");
        }
    }
    Image tiny{2, 2, {0xff000000, 0xffffffff, 0xffffffff, 0xff000000}};
    require(compare(tiny, render(header(tiny) + trace(tiny, 2, 1) + "</svg>", 2, 2)).maximum == 0,
            "icon");
    for (auto [w, h] : {pair{65, 1}, pair{1, 65}, pair{65, 65}}) {
        Image line{w, h, Pixels(w * h, 0xffffffff)};
        for (int i = 10; i < 35; ++i)
            line.pixels[w == 1 ? i : (h / 2) * w + i] = 0xff000000;
        auto doc = header(line) + trace(line, 2, 1) + "</svg>";
        require(compare(line, render(doc, w, h)).changed == 0, "thin stroke erased");
    }
    check({1, 1, {0x00ffffff}});
    check({1, 1, {0xffffffff}});
    check({201, 200, Pixels(40200, 0xff112233)});
    Image stripes{4097, 5, Pixels(4097 * 5)};
    for (size_t i = 0; i < stripes.pixels.size(); i += 2)
        stripes.pixels[i] = 0xff123456;
    check(stripes);
    Image grad{128, 64, {}};
    for (int y = 0; y < grad.h; ++y)
        for (int x = 0; x < grad.w; ++x)
            grad.pixels.push_back(0xff000000u + (2 * x + 1) * 0x010101u);
    for (int tol : {0, 1, 8}) {
        auto body = gradients(grad, tol, 16);
        require(body.find("linearGradient") != string::npos, "linear gradient missing");
        require(compare(grad, render(header(grad) + body + "</svg>", 128, 64)).maximum <= tol,
                "gradient error");
    }
    for (int y = 0; y < grad.h; ++y)
        for (int x = 0; x < grad.w; ++x)
            grad.pixels[y * 128 + x] = 0xff000000u + int(2 * hypot(x - 63.5, y - 31.5)) * 0x010101u;
    require(gradients(grad, 4, 8).find("radialGradient") != string::npos,
            "radial gradient missing");
    Image alpha{256, 4, {}};
    for (unsigned c : {0xffffff, 0x123456, 0x010203, 0xff007f})
        for (unsigned a = 0; a < 256; ++a)
            alpha.pixels.push_back((a << 24) | c);
    check(alpha);
    // Two colors occupying the same five-bit sRGB bin must stay distinct.
    const Color palette[] = {0xff124170, 0xff124275, 0x00112233, 0xfe67a21b, 0x60403020};
    for (int k = 0; k < 32; ++k) {
        Image indexed{37, 43, Pixels(37 * 43)};
        for (auto &c : indexed.pixels)
            c = palette[rng() % 5];
        auto geometry = flat(indexed, 5);
        require(!geometry.empty() && flat(indexed, 4).empty(), "palette budget");
        auto actual = render(header(indexed) + geometry + "</svg>", 37, 43);
        require(compare(indexed, actual).changed == 0, "flat RGBA topology");
    }
    for (auto mode : {Mode::trace, Mode::gradient}) {
        Options o;
        o.mode = mode;
        o.fast = true;
        Image transparent{49, 41, Pixels(49 * 41)};
        for (size_t i = 0; i < transparent.pixels.size(); ++i)
            transparent.pixels[i] = (i % 4 == 0) ? 0 : Color(rng());
        auto original = convert(transparent, o);
        for (auto &c : transparent.pixels)
            if (!(c >> 24))
                c = 0x00ff00ff;
        require(original.data == convert(transparent, o).data, "hidden RGB leaked into output");
        for (auto &c : transparent.pixels)
            c = (c & 0xff000000) | 0x124170;
        auto solid = convert(transparent, o);
        require(solid.error.maximum == 0, "single hue alpha preservation");
    }
    cout << "All geometry and raster checks passed\n";
} catch (const exception &e) {
    cerr << e.what() << '\n';
    return 1;
}
