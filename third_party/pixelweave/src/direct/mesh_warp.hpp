#pragma once
#include "studio/runtime.hpp"
#include <array>
#include <cstdint>
#include <optional>
#include <stdexcept>
#include <string>
#include <vector>

namespace pw::direct::warp {

struct WarpError : std::runtime_error {
    int exit_code = 3;
    std::string code;
    std::array<double, 2> at{0.0, 0.0};
    WarpError(int exit_c, std::string err_code, const std::string &message, std::array<double, 2> where)
        : std::runtime_error(message), exit_code(exit_c), code(std::move(err_code)), at(where) {}
};

// A regular vertex grid: `cols * rows` vertices in row-major order (row 0 is the first row).
struct Mesh {
    int cols = 0, rows = 0;
    std::vector<std::array<double, 2>> src, dst;
    // Per-cell foreshortening gain (size (cols-1)*(rows-1)), 1.0 = no shading.
    std::vector<float> cell_gain;
};

struct WarpMetrics {
    bool valid = false;
    double max_stretch = 1.0;  // max linear scale or inverse scale across all mesh triangles
    double min_ratio = 1.0;    // min singular value across all mesh triangles
    double min_jacobian = 1.0; // min signed area ratio (dst_area / src_area)
    int at_x = 0, at_y = 0;
    size_t cells = 0;
};

struct GridGuide {
    int cols = 2, rows = 2;
    std::vector<std::array<double, 2>> src, dst;
    double foreshorten_shade = 0.0;
};

struct RibbonGuide {
    std::vector<std::array<double, 2>> src_center, dst_center;
    std::vector<double> src_widths, dst_widths;
    int nu = 48, nv = 16;
    double foreshorten_shade = 0.0;
};

struct PinPoint {
    std::array<double, 2> at{0.0, 0.0};
    double radius = 0.0; // <=0 auto-scales from bounds
};

struct PushHandle {
    std::array<double, 2> at{0.0, 0.0};
    std::array<double, 2> delta{0.0, 0.0};
    double radius = 24.0;
    std::string mode = "push"; // "push" (translation) or "expand" (radial)
    std::optional<double> strength; // optional signed radial strength for mode="expand"
};

struct HandleGuide {
    studio::Rect bounds{0, 0, 0, 0};
    int cols = 24, rows = 24;
    std::vector<PinPoint> pins;
    std::vector<PushHandle> handles;
    double foreshorten_shade = 0.0;
};

// Build and fold-check a mesh. Throws WarpError{WARP_FOLD_INVERTED} on a flipped/self-intersecting
// target cell, reporting the first offending cell's target coordinates.
Mesh build_grid(const GridGuide &guide);
Mesh build_ribbon(const RibbonGuide &guide);
Mesh build_handles(const HandleGuide &guide);

// Exact geometric Jacobian / singular-value distortion metrics for a mesh.
WarpMetrics measure_mesh(const Mesh &mesh);

struct ApplyOptions {
    double feather_px = 4.0;
    bool match_lighting = false;
    bool lock_alpha = true;
    uint32_t seed = 1;
};

// Warp `source` (either the pre-edit frame for sampleSource=original or the current frame) into
// `cur` through the mesh, inside `region ∩ write_mask \ protect`. Every bicubic tap is checked
// against `blocked_read`; a single forbidden tap refuses with FORBIDDEN_SAMPLE.
void apply_mesh(const Mesh &mesh, const studio::Raster &source, studio::Raster &cur,
                const std::vector<uint8_t> &write_mask,
                const std::vector<uint8_t> &protect_mask,
                const std::vector<uint8_t> &blocked_read, studio::Rect region,
                const ApplyOptions &options, std::vector<float> *written = nullptr);

} // namespace pw::direct::warp
