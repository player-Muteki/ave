#pragma once
#include "studio/diagnostics.hpp"
#include "synthesize.hpp"
#include <string>
#include <vector>

namespace pw::direct {

struct Diag19Config {
    int budget_ms = 5000;
    int max_findings = 12;
    unsigned jobs = 1;
    bool has_surface = false;
    bool has_repair = false;
    std::span<const float> reference_light{};
    bool has_vector_b = false;
    bool has_vector = false; // a 2.0 vector/adjust step ran
    bool has_warp = false;   // a 2.0 mesh_warp step ran
    bool allow_unchanged = false;
    // Exact mesh-Jacobian metrics populated by mesh_warp steps when has_warp == true.
    double warp_max_stretch = 0.0;
    double warp_min_ratio = 1.0;
    double warp_min_jacobian = 1.0;
    int warp_at_x = 0;
    int warp_at_y = 0;
    size_t warp_cells = 0;
};

// Run all 8 v0.1.9 diagnostics plus the two 2.0 checks (vector_seam, warp_distortion):
//   core 4: copy, structure, light, detail (via pw::studio::diagnose)
//   new  4: contact, occlusion, material, intent
// Returns a structured JSON report with per-check status in:
//   "passed", "warning", "failed", "not_applicable", "incomplete"
// Any timeout MUST report "incomplete" (never "passed").
studio::J run_diagnostics_v19(const studio::Raster &base, const studio::Raster &cand,
                              const studio::Gate &gate, const std::vector<uint8_t> &write_mask,
                              const std::vector<uint8_t> &protect_mask,
                              const std::vector<uint8_t> &blocked_read,
                              const SynthesizeMeta *synth_meta, const Diag19Config &cfg,
                              const Staging &stage, const std::string &stem, bool &incomplete_out,
                              bool &hard_failed_out);

} // namespace pw::direct
