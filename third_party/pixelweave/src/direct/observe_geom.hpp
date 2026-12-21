#pragma once
#include "studio/runtime.hpp"
#include <cstdint>
#include <vector>

namespace pw::direct {

// Extracts Sobel-based simplified contours and (when mask is provided) a Chamfer medial-axis
// skeleton (`srcCenterline` + `srcWidths`) inside `roi`, strictly skipping `blocked_read` pixels.
studio::J extract_contour_and_skeleton(const studio::Raster &master, const studio::Rect &roi,
                                       const std::vector<uint8_t> *mask_opt = nullptr,
                                       const std::vector<uint8_t> *blocked_read_opt = nullptr,
                                       double edge_threshold = 0.12, int max_contours = 16);

// Extracts exact sRGB8 [r,g,b,a] pixel matrix inside `roi` (requires roi.w <= 32 && roi.h <= 32).
// Any pixel marked in `blocked_read_opt` is emitted as JSON `null` to enforce zero-leak privacy.
studio::J extract_roi_pixels(const studio::Raster &master, const studio::Rect &roi,
                             const std::vector<uint8_t> *blocked_read_opt = nullptr);

} // namespace pw::direct
