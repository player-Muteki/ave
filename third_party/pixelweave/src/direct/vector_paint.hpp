#pragma once
#include "camera_match.hpp"
#include "studio/runtime.hpp"
#include <cstdint>
#include <stdexcept>
#include <string>
#include <string>
#include <vector>

namespace pw::direct::vpaint {

// A primitive-level refusal. Translated into DirectError by the caller so this module stays free
// of the project ledger.
struct PaintError : std::runtime_error {
    int exit_code = 3;
    std::string code;
    PaintError(int exit_c, std::string err_code, const std::string &message)
        : std::runtime_error(message), exit_code(exit_c), code(std::move(err_code)) {}
};

enum class BlendMode { Normal, Multiply, SoftLight, PreserveLuma };

struct VectorGuide {
    std::string svg;
    BlendMode blend = BlendMode::Normal;
    double opacity = 1.0;
    double feather_px = 0.0;
    bool match_camera = false;
    bool lock_alpha = true;
    uint32_t seed = 1;
};

struct AdjustGuide {
    double exposure_ev = 0.0;
    double temperature = 0.0;
    double tint = 0.0;
    double saturation = 1.0;
    double contrast = 1.0;
    double gamma = 1.0;
    double feather_px = 0.0;
    bool lock_alpha = true;
};

struct Limits {
    size_t max_svg_bytes = 512u << 10;
    size_t max_nodes = 2048;
    size_t max_path_commands = 32768;
    int max_depth = 32;
};

// Whitelist + complexity check on an inline vector guide. Throws PaintError on refusal.
void validate_svg(const std::string &svg, int canvas_w, int canvas_h, const Limits &limits = {});

// Composite a whitelisted SVG inside `region ∩ write_mask \ protect`, in linear RGB, honouring the
// blend mode, opacity, alpha feather, and optional camera match. Reads only permitted pixels.
// `written` (optional) accumulates the per-pixel source coverage for diagnostics.
void apply_vector(const VectorGuide &guide, const studio::Raster &base, studio::Raster &cur,
                  const std::vector<uint8_t> &write_mask,
                  const std::vector<uint8_t> &protect_mask,
                  const std::vector<uint8_t> &blocked_read, studio::Rect region,
                  const camera::SceneStats &stats, std::vector<float> *written = nullptr,
                  const Limits &limits = {});

// Local optical shaping in linear RGB; keeps the host texture and honours lockAlpha.
void apply_adjust(const AdjustGuide &guide, studio::Raster &cur,
                  const std::vector<uint8_t> &write_mask,
                  const std::vector<uint8_t> &protect_mask, studio::Rect region);

} // namespace pw::direct::vpaint
