#pragma once
#include "job.hpp"

namespace pw::studio {
void validate(const Quad &from, const Quad &to);
struct EdgeFit {
    int samples = 0, inliers = 0;
    double rms = 0;
};
struct Location {
    std::optional<Quad> quad;
    std::array<EdgeFit, 4> edges{};
};
Location locate(const Raster &, const Quad &, int radius);
// The support includes the bilinear half-texel halo where appropriate.
Rect support(const Operation &);
struct Reduction;
struct Sampler {
    const Operation &op;
    Sampler(const Operation &, unsigned jobs, ExtractionStats &);
    ~Sampler();
    Pixel operator()(int x, int y) const;
    Pixel texel(int x, int y) const {
        return cutout.empty() ? op.layer->pixel(x, y) : cutout[y * op.layer->w + x];
    }

  private:
    std::vector<Pixel> cutout;
    double c, s;
    Point du{}, dv{}, dq{};
    std::unique_ptr<Reduction> reduction;
};
} // namespace pw::studio
