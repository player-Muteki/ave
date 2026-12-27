#pragma once
#include "raster.hpp"

namespace pw::studio {
inline constexpr float background_seed = .001f, foreground_seed = .999f;
inline float coverage(Sample s) {
    if (s[0] == s[1] && s[1] == s[2])
        return (s[0] / 65535.f) * (s[3] / 65535.f);
    return unit((.2126f * s[0] + .7152f * s[1] + .0722f * s[2]) * (s[3] / (65535.f * 65535.f)));
}

struct SolveStats {
    int unknown = 0, iterations = 0, system_size = 0, levels = 0;
    double rms = 0;
    bool converged = true;
};
void solve_alpha(const Raster &photo, std::vector<float> &labels, unsigned jobs, SolveStats &stats,
                 const std::vector<float> &prior, float strength);
} // namespace pw::studio
