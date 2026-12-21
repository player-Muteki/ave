#pragma once
#include "repair.hpp"

namespace pw::repair {
using RGB = std::array<float, 3>;
// Linear, premultiplied working space. The coefficient for each channel
// takes an observation to the same lighting as all legal source samples.
struct Lighting {
    std::vector<RGB> shadow, gain, bias;
    std::vector<uint8_t> penumbra;
    J record = J::object();
    studio::Pixel restore(int i, studio::Pixel value) const;
};
Lighting normalize(const Plan &, const Operation &, const std::vector<uint32_t> &,
                   const std::vector<uint8_t> &, std::vector<studio::Pixel> &);
void spatial_match(const Plan &, const Operation &, const std::vector<uint32_t> &,
                   const std::vector<uint8_t> &, std::vector<studio::Pixel> &, Lighting &);
} // namespace pw::repair
