#pragma once
#include "studio/raster.hpp"

namespace pw::workspace {
using studio::Raster;
std::string pixel_id(const Raster &raster);
struct Patch {
    std::string bytes;
    size_t samples = 0, expanded = 0, runs = 0;
};
// Both endpoints are verified by the immutable revision records. Changed
// samples use XOR so the same checked stream can move in either direction.
Patch difference(const Raster &before, const Raster &after);
void apply_patch(Raster &image, const std::string &patch);
} // namespace pw::workspace
