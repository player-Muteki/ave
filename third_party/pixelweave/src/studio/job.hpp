#pragma once
#include "raster.hpp"
#include "trimap.hpp"
#include <memory>
#include <optional>

namespace pw::studio {
using Asset = std::shared_ptr<const Raster>;
struct Extraction {
    Asset alpha, background, prior;
    float prior_weight = 1;
    bool trimap = false;
};
struct Gate {
    Rect region;
    Asset mask, protect;
    bool lock_alpha = false;
    Extraction holdout;
    bool allows(int x, int y) const;
};
using Point = std::array<double, 2>;
using Quad = std::array<Point, 4>;
struct Surface {
    std::array<float, 3> black{};
    Asset glare;
};
struct Operation {
    enum Kind { grade, over, replace, shadow };
    Kind kind = grade;
    Asset layer, matte, context, depth, normals, lighting;
    Extraction extract;
    // Model maps are in output space. Smaller depth is closer to the camera.
    std::array<float, 3> direction{0, 0, 1};
    float plane = .5f, softness = 0, ambient = .25f;
    Rect region;
    float ev = 0, opacity = 1, feather = 0, contrast = 1;
    double x = 0, y = 0, scale = 1, angle = 0;
    std::optional<Quad> quad;
    enum Sampling { automatic, area };
    Sampling sampling = automatic;
    std::optional<Surface> surface;
    std::array<float, 3> gain{1, 1, 1}, color{};
    int refine = 0;
};
struct ExtractionStats {
    bool used = false;
    int partial = 0, conflicts = 0;
    float peak = 0;
    SolveStats solver;
    bool review() const { return !solver.converged || peak > .1f || conflicts > partial / 100; }
};
std::vector<Pixel> foreground(const Raster &, const Extraction &, unsigned jobs, ExtractionStats &);
struct Calibration {
    std::array<float, 3> slope{1, 1, 1}, offset{};
    int samples = 0;
};
struct Result {
    Raster image;
    size_t tiles = 0, bytes = 0;
    std::vector<Calibration> fits;
    std::vector<ExtractionStats> extractions;
    ExtractionStats holdout;
};
Result compose(const Raster &, const Gate &, const std::vector<Operation> &, unsigned threads);
struct Audit {
    uint64_t changed = 0, outside = 0, alpha = 0, seams = 0, permitted = 0;
    int peak = 0, protected_peak = 0;
    double seam_peak = 0, seam_mean = 0, rmse = 0;
    Rect bbox{};
    int seam_x = -1, seam_y = -1;
    bool passed(bool lock) const { return !outside && (!lock || !alpha); }
};
Audit verify(const Raster &, const Raster &, const Gate &);
struct Observation {
    Rect crop;
    int zoom = 1, grid = 0, max_side = 1024;
    unsigned jobs = 1;
    float gain = 8;
};
Raster observe(const Raster &, const Raster *, const Observation &, bool diff);
struct MotionFrame {
    int w, h;
    int64_t pts;
    // Premultiplied edit residuals and reference luminance, at native resolution.
    std::vector<Pixel> residual;
    std::vector<float> guide;
    MotionFrame(const Raster &, const Raster &, int64_t);
};
struct Flicker {
    double peak = 0, mean = 0;
    int tested = 0, flagged = 0;
    Rect worst{};
};
Flicker temporal(const MotionFrame &, const MotionFrame &, const MotionFrame &, float threshold);
} // namespace pw::studio
