#pragma once
#include "project.hpp"
#include "canonical_json.hpp"
#include "direct/faults.hpp"
#include "edit.hpp"
#include "mesh_warp.hpp"
#include "synthesize.hpp"
#include "vector_paint.hpp"
#include "weave.hpp"
#include "workspace/delta.hpp"
#include "workspace/portable.hpp"
#include "workspace/store.hpp"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <filesystem>
#include <initializer_list>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace pw::direct::detail {

namespace fs = std::filesystem;
using studio::J;
using studio::Raster;
using studio::Sample;

inline bool is_sha256(std::string_view s) {
    return s.size() == 64 && s.find_first_not_of("0123456789abcdef") == std::string_view::npos;
}

inline uint16_t byte_sample(uint16_t value) {
    return uint16_t(((unsigned(value) + 128u) / 257u) * 257u);
}

inline uint16_t to_srgb16(uint16_t value) {
    double v = value / 65535.0;
    v = v <= 0.0031308 ? v * 12.92 : 1.055 * std::pow(v, 1.0 / 2.4) - 0.055;
    return uint16_t(std::lround(std::clamp(v, 0.0, 1.0) * 255.0) * 257);
}

inline uint16_t to_linear16(uint16_t value) {
    double v = value / 65535.0;
    v = v <= 0.04045 ? v / 12.92 : std::pow((v + 0.055) / 1.055, 2.4);
    return uint16_t(std::lround(std::clamp(v, 0.0, 1.0) * 65535.0));
}

Raster to_srgb8_raster(const Raster &src, bool allow_lossy, size_t &quantized_out);
Image raster_to_image_clean(const Raster &r);
Raster image_to_srgb8_raster(const Image &im);
Raster strip_hidden_rgb(const Raster &src);
std::string encode_master_png(const Raster &r);

void checked_write_exclusive(const fs::path &file, const std::string &bytes);
void checked_write_replace(const fs::path &file, const std::string &bytes);
std::string format_alias(size_t index);
std::string target_id(const fs::path &p);

void require_direct_id(const J &val, const std::string &field_name);
void check_allowed_fields(const J &obj, std::initializer_list<std::string_view> allowed,
                          const std::string &context);
void validate_base(const J &base);
bool request_is_v4(const J &req);
bool request_is_v2(const J &req);
std::string report_schema_for_req(const J &req);
bool draft_marker_exists(const fs::path &root, const std::string &request_id);

Raster crop_raster(const Raster &src, studio::Rect r);
Raster zoom_raster(const Raster &src, int zoom);
std::string base64_png(const std::string &bytes);

// Request / guide validation & loaders (implemented in direct_validate.cpp)
bool validate_edit_request(const J &req, bool draft_phase);
void load_surface_guide(const J &g, SurfaceParams &sp, const std::string &mat_override);
bool step_locks_alpha(const std::string &kind, const J &g);
vpaint::VectorGuide load_vector_guide(const J &g);
vpaint::AdjustGuide load_adjust_guide(const J &g);
warp::Mesh load_mesh_guide(const J &g, studio::Rect default_bounds);

struct WorkWindow {
    studio::Rect roi{0, 0, 0, 0};
    bool localized = false;
};
WorkWindow compute_work_window(const J &request,
                               const std::vector<std::pair<std::string, J>> &change_guides,
                               studio::Rect bounds, studio::Rect preview_roi, bool want_steps,
                               int cw, int ch);
std::vector<uint8_t> slice_mask(const std::vector<uint8_t> &full, int full_w, studio::Rect r);
J translate_guide_coords(const std::string &kind, const J &g, int ox, int oy);
Raster build_context_thumbnail(const Raster &src, studio::Rect roi);
Raster build_compare_roi_image(const Raster &base_crop, const Raster &cand_crop, int min_zoom,
                               int &zoom_out);
Raster make_counterfactual_base(const Raster &base_master, const std::vector<uint8_t> &sensitive_mask,
                                int pattern);
J encode_preview_artifact(const std::string &name, const Raster &img, const fs::path &preview_dir,
                          Staging *preview_stage, bool inline_img, size_t max_bytes, int zoom_meta = 0);
void dilate_sensitive_mask(const Raster &sens_raster, int margin_px, int w, int h,
                           const std::vector<uint8_t> &write_mask,
                           std::vector<uint8_t> &sensitive_mask,
                           std::vector<uint8_t> &blocked_read);

// Delivery validation & audit (implemented in direct_delivery.cpp)
void validate_commit_request(const J &req);
void require_removal_proof(const J &candidate, const std::string &digest);
J independent_audit_bytes(const std::string &bytes, const Raster &approved,
                          const std::string &format, const std::string &precision,
                          const std::string &privacy, size_t max_bytes);

} // namespace pw::direct::detail
