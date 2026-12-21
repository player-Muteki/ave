#include "outline.hpp"
#include <algorithm>

namespace pw {
namespace {
// Extend visible colors into empty space using a two-pass Manhattan distance
// transform. Hidden RGB must never influence a palette or gradient fit.
Image extend(const Image &input) {
    Image rgb = input;
    std::vector<int> dist(rgb.pixels.size());
    for (size_t i = 0; i < dist.size(); ++i) {
        if (!(rgb.pixels[i] >> 24)) {
            dist[i] = input.w + input.h;
            rgb.pixels[i] = 0;
        } else
            rgb.pixels[i] |= 0xff000000;
    }
    auto relax = [&](int i, int j) {
        if (dist[j] + 1 < dist[i]) {
            dist[i] = dist[j] + 1;
            rgb.pixels[i] = rgb.pixels[j];
        }
    };
    int n = int(dist.size());
    for (int i = 0; i < n; ++i) {
        if (i % input.w)
            relax(i, i - 1);
        if (i >= input.w)
            relax(i, i - input.w);
    }
    for (int i = n - 1; i >= 0; --i) {
        if ((i + 1) % input.w)
            relax(i, i + 1);
        if (i + input.w < n)
            relax(i, i + input.w);
    }
    return rgb;
}
std::string paint(const Image &im, const Options &opt) {
    if (opt.mode == Mode::trace)
        return trace(im, opt.palette, opt.simplify);
    return gradients(im, opt.mode == Mode::exact ? 0 : opt.tolerance, opt.tile);
}
} // namespace
std::string layered(const Image &im, const Options &opt) {
    auto visible = [](Color c) { return c >> 24; };
    if (std::all_of(im.pixels.begin(), im.pixels.end(), [](Color c) { return c >> 24 == 255; }))
        return paint(im, opt);
    if (std::none_of(im.pixels.begin(), im.pixels.end(), visible))
        return {};
    auto body = paint(extend(im), opt);
    if (body.empty())
        return {};
    // White shapes work for luminance masks as well as alpha masks.
    Image mask = im;
    for (auto &c : mask.pixels)
        c |= 0xffffff;
    auto coverage = paths(mask, Layout::rectangles);
    auto choose = [&](std::string candidate) {
        if (!candidate.empty() && candidate.size() < coverage.size())
            coverage.swap(candidate);
    };
    choose(paths(mask, Layout::rows));
    if (!opt.fast) {
        choose(paths(mask, Layout::columns));
        choose(flat(mask, 256));
    }
    return "<defs><mask id=\"coverage\" maskUnits=\"userSpaceOnUse\" mask-type=\"alpha\" x=\"0\" "
           "y=\"0\" width=\"" +
           std::to_string(im.w) + "\" height=\"" + std::to_string(im.h) + "\">" + coverage +
           "</mask></defs><g mask=\"url(#coverage)\">" + body + "</g>";
}
} // namespace pw
