#pragma once
#include "studio/runtime.hpp"
#include <cstdint>
#include <string>
#include <vector>

namespace pw::direct {

struct PixelPatchStats {
    size_t requested = 0;
    size_t written = 0;
    size_t clipped = 0;
    size_t changed = 0;
};

// Validates a `pixel_patch` guide JSON object (throws std::invalid_argument on schema violation).
void validate_pixel_patch_guide(const studio::J &guide);

// Applies an atomic pixel-level patch (sparse `pixels[]` and/or compact `rect` + `rgba8`/`rgb8`)
// directly onto `target`, strictly hard-clipped to `write_mask` (W_k = bounds ∩ mask_k \ protect).
// Pixels outside `write_mask` or canvas bounds are never modified and are counted in `clipped`.
PixelPatchStats apply_pixel_patch(studio::Raster &target, const std::vector<uint8_t> &write_mask,
                                  const studio::J &guide, bool lock_alpha);

} // namespace pw::direct
