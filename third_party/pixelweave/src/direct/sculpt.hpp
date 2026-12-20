#pragma once
#include "studio/runtime.hpp"
#include <cstdint>
#include <vector>

namespace pw::direct {

void validate_sculpt_guide(const studio::J &guide);

// 2.5D heightfield/normal sculpting with Wrap-diffuse Subsurface Scattering (SSS),
// Blinn-Phong specular, and curvature crevice AO — strictly hard-clipped to `write_mask`.
size_t apply_sculpt(studio::Raster &target, const studio::Rect &bounds,
                    const std::vector<uint8_t> &write_mask, const studio::J &guide,
                    bool lock_alpha);

void validate_texture_transfer_guide(const studio::J &guide);

// Frequency-separation high-frequency grain/micro-texture transfer from `donorRect` into
// `write_mask`, skipping any `blocked_read` pixels to enforce zero-leak privacy.
size_t apply_texture_transfer(studio::Raster &target, const studio::Raster &source,
                              const studio::Rect &bounds, const std::vector<uint8_t> &write_mask,
                              const std::vector<uint8_t> *blocked_read_opt, const studio::J &guide,
                              bool lock_alpha);

} // namespace pw::direct
