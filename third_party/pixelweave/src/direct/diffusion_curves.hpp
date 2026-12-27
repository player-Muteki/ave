#pragma once
#include "studio/runtime.hpp"
#include <cstdint>
#include <vector>

namespace pw::direct {

void validate_diffusion_curves_guide(const studio::J &guide);

// Solves Orzan-style Diffusion Curves (Dirichlet left/right color constraints + multi-level
// screened harmonic relaxation) strictly inside `bounds` & `write_mask`.
size_t apply_diffusion_curves(studio::Raster &target, const studio::Rect &bounds,
                              const std::vector<uint8_t> &write_mask, const studio::J &guide,
                              bool lock_alpha);

} // namespace pw::direct
