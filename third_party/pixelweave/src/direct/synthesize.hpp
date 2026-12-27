#pragma once
#include "studio/runtime.hpp"
#include <array>
#include <cstdint>
#include <string>
#include <vector>

namespace pw::direct {

struct SurfaceParams {
    std::vector<studio::Point> centerline;
    std::vector<double> width_profile;
    std::vector<double> elevation_profile;
    std::vector<studio::Point> contact_curve;
    std::vector<studio::Point> foreground_curve;
    std::vector<studio::Point> lip_gap_curve;
    double thickness_px = 4.0;
    double groove_depth = 0.28;
    double wetness = 0.72;
    double roughness = 0.28;
    double lip_gap_width_px = 5.0;
    double cavity_darkening = 0.78;
    double lower_lip_shift_px = 3.5;
    double shadow_strength = 0.55;
    bool has_base_color = false;
    std::array<float, 3> base_color_srgb{0.83f, 0.46f, 0.50f};
    bool has_light_dir = false;
    std::array<float, 3> light_dir{-0.35f, -0.55f, 0.76f};
    bool match_camera = true;
    std::string material = "wet-soft-tissue";
    uint32_t seed = 19001;
    // 2.0 generalization of the previously hard-coded root treatment. The defaults reproduce the
    // 1.9 flagship byte-for-byte; a 2.0 guide maps rootDarkening in 0..0.9 to these two factors.
    float root_scale = 0.42f;
    float root_ao_floor = 0.38f;
    // 0 = open (1.9 behaviour), 1 = rounded, 2 = tapered. `cap_length` is the cap share of u.
    int cap_mode = 0;
    double cap_length = 0.12;
    // Optional registered donor mask (0..255 coverage per pixel). When set, real high-frequency
    // detail from those permitted pixels modulates the procedural surface instead of pure fbm noise.
    std::vector<uint8_t> texture_mask;
};

struct SynthesizeMeta {
    bool applied_shape = false;
    bool applied_surface = false;
    bool applied_integrate = false;
    size_t written_pixels = 0;
    size_t folded_cells = 0;
    studio::Point root_anchor_target{};
    studio::Point root_anchor_actual{};
    studio::Point tip_anchor{};
    bool foreground_reversed = false;
    bool has_root_anchor = false;
    std::vector<studio::Point> contact_target;
    std::vector<studio::Point> contact_actual;
    std::vector<studio::Point> foreground_boundary;
    std::array<float, 3> estimated_light{0.0f, -0.5f, 0.86f};
    double estimated_psf_sigma = 0.0;
    double estimated_noise_sigma = 0.0;
    std::string material;
    std::string provenance_mode = "procedural-zero-model";
    std::vector<float> surface_coverage; // 0..1 per pixel (size w*h) when surface synthesized
};

// Apply lip-gap / organic cavity opening deformation strictly inside write_mask (size w*h).
// `blocked_read` marks pixels forbidden from being sampled (e.g., redacted/sensitive zones).
void apply_cavity_shape(const studio::Raster &base, studio::Raster &target,
                        const std::vector<uint8_t> &write_mask,
                        const std::vector<uint8_t> &blocked_read, const SurfaceParams &params,
                        unsigned variant, SynthesizeMeta &meta);

// Synthesize a curved 3D ribbon surface with procedural PBR material (zero external models),
// supersampled antialiased inverse mapping, Jacobian fold checking, and optional contact wrap.
void apply_curved_surface(const studio::Raster &base, studio::Raster &target,
                          const std::vector<uint8_t> &write_mask,
                          const std::vector<uint8_t> &blocked_read, const SurfaceParams &params,
                          unsigned variant, SynthesizeMeta &meta);

// Integrate contact shadow, root ambient occlusion, foreground lip/fur occlusion, and
// camera PSF/noise consistency strictly from permitted non-blocked context.
void apply_surface_integrate(const studio::Raster &base, studio::Raster &target,
                             const std::vector<uint8_t> &write_mask,
                             const std::vector<uint8_t> &protect_mask,
                             const std::vector<uint8_t> &blocked_read, const SurfaceParams &params,
                             unsigned variant, SynthesizeMeta &meta);

} // namespace pw::direct
