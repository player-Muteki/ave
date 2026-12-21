#pragma once
#include "studio/runtime.hpp"
#include <array>
#include <cstdint>
#include <vector>

namespace pw::direct::camera {

// Estimated optical properties of the host photograph, sampled strictly from permitted pixels
// (outside the authorized write mask and never inside `blocked_read`).
struct SceneStats {
    std::array<float, 3> light_dir{-0.35f, -0.55f, 0.76f};
    double psf_sigma = 0.5;
    double noise_sigma = 0.004;
};

// Colour statistics of a region of interest, used by `observe` so an agent can sample real
// colours instead of guessing them.
struct RoiStats {
    bool valid = false;
    int pixel_count = 0;
    std::array<double, 3> mean{};
    std::array<double, 3> median{};
    std::array<double, 3> p10{};
    std::array<double, 3> p90{};
    std::vector<std::array<int, 3>> palette; // up to max_palette sRGB8 entries, most common first
};

// Light direction, optical PSF sigma and sensor noise sigma of the host scene.
void estimate_scene_stats(const studio::Raster &base, const std::vector<uint8_t> &write_mask,
                          const std::vector<uint8_t> &blocked_read, SceneStats &out,
                          bool keep_light);

// Same estimates restricted to an explicit region (used by `observe` ROI sampling where no write
// mask exists yet).
void estimate_region_stats(const studio::Raster &base, studio::Rect region,
                           const std::vector<uint8_t> &blocked_read, SceneStats &out);

// Match the host camera on already-written pixels: optical PSF blur plus deterministic zero-mean
// sensor grain. Gated by `write_mask`, `protect_mask`, `blocked_read` and per-pixel `coverage`
// (either full-canvas or `region`-local sized).
void apply_psf_grain(studio::Raster &target, const studio::Raster &base,
                     const std::vector<uint8_t> &write_mask,
                     const std::vector<uint8_t> &protect_mask,
                     const std::vector<uint8_t> &blocked_read,
                     const std::vector<float> &coverage, studio::Rect region, double psf_sigma,
                     double noise_sigma, uint32_t seed, bool keep_alpha = true);

// sRGB8 statistics of `roi`, skipping pixels listed in `blocked_read`.
RoiStats roi_stats(const studio::Raster &base, studio::Rect roi,
                   const std::vector<uint8_t> &blocked_read, int max_palette = 8);

inline float srgb_to_linear(float v) {
    v = std::clamp(v, 0.0f, 1.0f);
    return v <= 0.04045f ? v / 12.92f : std::pow((v + 0.055f) / 1.055f, 2.4f);
}

inline float linear_to_srgb(float v) {
    v = std::clamp(v, 0.0f, 1.0f);
    return v <= 0.0031308f ? v * 12.92f : 1.055f * std::pow(v, 1.0f / 2.4f) - 0.055f;
}

} // namespace pw::direct::camera
