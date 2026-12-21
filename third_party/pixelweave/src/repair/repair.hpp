#pragma once
#include "studio/runtime.hpp"
#include <functional>

namespace pw::repair {
using studio::Asset;
using studio::Gate;
using studio::J;
using studio::Point;
using studio::Raster;
using Lookup = std::function<Asset(const std::string &)>;
struct Guide {
    std::string type;
    std::vector<Point> points;
    double period = 0;
    Point lit{};
    std::array<double, 3> ratio{};
    double penumbra = 0;
    bool manual = false, extend = false;
};
struct Operation {
    Asset mask, core, donor, exclude;
    std::string illumination = "none", match = "none", blend = "feather";
    unsigned variants = 1;
    uint32_t seed = 0;
    std::vector<Guide> guides;
    bool preview = false;
};
struct Plan {
    Gate gate;
    int w, h;
    unsigned variants = 1, threads = 1;
    std::vector<Operation> operations;
    std::vector<uint8_t> blocked, sensitive;
    std::optional<studio::Sample> solid;
    bool preview = false;
};
struct Output {
    Raster raster;
    std::vector<Raster> sources;
    J statistics = J::array();
};
Plan compile(const Raster &base, const J &request, const Lookup &lookup);
Output solve(const Raster &base, const Plan &plan, unsigned variant,
             std::vector<float> *reference_light = nullptr);
void verify_sources(const Raster &base, const Plan &plan, const std::vector<Raster> &sources);
std::vector<uint32_t> materials(const Plan &, const Operation &);
float weight(const Plan &, const Operation &, int i);
bool donor(const Plan &, const Operation &, const Raster &, int i);
} // namespace pw::repair
