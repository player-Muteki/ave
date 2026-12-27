#pragma once
#include "job.hpp"
#include "publish.hpp"
#include <array>
#include <chrono>
#include <cstdint>
#include <optional>
#include <span>
#include <string>
#include <vector>

namespace pw::studio {

enum class DiagnosticIntent { repair, composite, grade, replace, unspecified };
enum class DiagnosticCheck { copy, structure, light, detail };
enum class CheckStatus { clean, flagged, insufficient_evidence, not_applicable, budget_exceeded };
enum class Severity { info, warn, high };
enum class Reliability { low, medium, high };

struct DiagnosticConfig {
    DiagnosticIntent intent = DiagnosticIntent::unspecified;
    std::vector<DiagnosticCheck> checks;
    int max_findings = 6;
    size_t preview_bytes = 0;
    int budget_ms = 1500;
    bool ignore_regular_pattern = false;
    Asset exclude;
    unsigned jobs = 1;
    // Empty for ordinary verification. Zero marks non-donor exterior.
    std::span<const float> reference_light{};
};

struct Footprint {
    uint64_t exact_changed = 0;
    uint64_t visible_changed = 0;
    uint64_t components = 0;
    Rect bbox{};
    double interior_ratio = 1.0;
};

struct CheckSummary {
    DiagnosticCheck check = DiagnosticCheck::copy;
    CheckStatus status = CheckStatus::clean;
    std::string reason = "ok";
    uint64_t effective_samples = 0;
    double elapsed_ms = 0;
    std::vector<std::string> limitations;
};

struct InspectHint {
    Rect crop{};
    int zoom = 1;
    int grid = 32;
};

struct ProfilePoint {
    int x = 0;
    int y = 0;
    double source = 0;
    double candidate = 0;
};

struct Evidence {
    std::string metric;
    double measured = 0;
    double reference = 0;
    std::string unit;
    uint64_t effective_samples = 0;
    Reliability reliability = Reliability::medium;
    std::optional<uint64_t> connected_pixels;
    std::optional<uint64_t> votes;
    std::optional<double> source_self_match_ratio;
    std::vector<ProfilePoint> profile;
};

struct Finding {
    std::string id;
    DiagnosticCheck check = DiagnosticCheck::copy;
    std::string code;
    Severity severity = Severity::warn;
    Rect target_rect{};
    std::optional<Rect> source_rect;
    std::optional<std::array<int, 2>> offset;
    InspectHint inspect;
    Evidence evidence;
    std::vector<std::string> limitations;
    std::vector<std::string> hints;
    double sort_score = 0;
};

struct DiagnosticPreview {
    std::string file;
    int width = 0;
    int height = 0;
    size_t bytes = 0;
    std::string sha256;
    Rect source_rect{};
    std::string kind;
    std::vector<std::string> finding_ids;
};

struct DiagnosticResult {
    DiagnosticIntent intent = DiagnosticIntent::unspecified;
    double elapsed_ms = 0;
    bool budget_exceeded = false;
    bool review_required = false;
    uint64_t truncated_findings = 0;
    Footprint footprint;
    std::vector<CheckSummary> checks;
    std::vector<Finding> findings;
    std::vector<DiagnosticPreview> previews;
};

const char *label(DiagnosticIntent);
const char *label(DiagnosticCheck);
const char *label(CheckStatus);
const char *label(Severity);
const char *label(Reliability);

DiagnosticResult diagnose(const Raster &base, const Raster &cand, const Gate &gate,
                          const DiagnosticConfig &cfg, const Staging &out, const std::string &stem);

namespace diag_detail {

using Clock = std::chrono::steady_clock;

inline constexpr uint8_t kFlagExact = 1u << 0;
inline constexpr uint8_t kFlagVis = 1u << 1;
inline constexpr uint8_t kFlagExcl = 1u << 2;
inline constexpr uint8_t kFlagClosed = 1u << 3;
inline constexpr uint8_t kFlagVisited = 1u << 4;

struct Component {
    int id = 0;
    uint64_t pixels = 0;
    Rect bbox{};
};

struct RoiBands {
    Rect roi{};
    int rw = 0;
    int rh = 0;
    std::vector<uint8_t> in_comp;
    std::vector<uint8_t> dist_in;
    std::vector<uint8_t> dist_out;
    std::vector<float> y_base;
    std::vector<float> y_cand;
    std::vector<uint8_t> opaque;
};

struct Context {
    const Raster &base;
    const Raster &cand;
    const Gate &gate;
    const DiagnosticConfig &cfg;
    // Compact 1 B/px bitflags (exact/vis/excl/closed/visited) across the canvas.
    std::vector<uint8_t> flags;
    // Component IDs allocated strictly over footprint bbox (2 B/px on bbox only).
    Rect comp_box{};
    std::vector<int16_t> comp_id;
    std::vector<Component> components;
    Footprint footprint;
    Clock::time_point start;
    Clock::time_point deadline;
    bool timed_out() const { return Clock::now() >= deadline; }
    bool is_exact(size_t i) const { return (flags[i] & kFlagExact) != 0; }
    bool is_vis(size_t i) const { return (flags[i] & kFlagVis) != 0; }
    bool is_excl(size_t i) const { return (flags[i] & kFlagExcl) != 0; }
    int comp_at(int x, int y) const {
        if (!comp_box.has(x, y))
            return -1;
        return int(comp_id[size_t(y - comp_box.y) * size_t(comp_box.w) + size_t(x - comp_box.x)]);
    }
};

Rect expand_rect(Rect r, int pad, int w, int h);
InspectHint make_inspect(Rect target, int w, int h);
RoiBands build_roi_bands(const Context &ctx, const Component &comp, int margin = 40);

void run_copy_check(const Context &ctx, CheckSummary &summary, std::vector<Finding> &findings,
                    bool &budget_hit);
void run_structure_check(const Context &ctx, CheckSummary &summary, std::vector<Finding> &findings,
                         bool &budget_hit);
void run_light_check(const Context &ctx, CheckSummary &summary, std::vector<Finding> &findings,
                     bool &budget_hit);
void run_detail_check(const Context &ctx, CheckSummary &summary, std::vector<Finding> &findings,
                      bool &budget_hit);
void render_diagnostic_previews(const Context &ctx, const DiagnosticResult &result,
                                const Staging &out, const std::string &stem,
                                std::vector<DiagnosticPreview> &previews);

} // namespace diag_detail
} // namespace pw::studio
