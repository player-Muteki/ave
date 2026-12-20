#pragma once
#include "studio/runtime.hpp"
#include "weave.hpp"
#include <stdexcept>

namespace pw::delivery {
using studio::J;
using studio::Raster;
namespace fs = std::filesystem;
constexpr size_t byte_limit = 256u << 20;
struct Refusal : std::runtime_error {
    std::string reason;
    int x, y;
    Refusal(std::string code, const std::string &message, int u = -1, int v = -1)
        : std::runtime_error(message), reason(std::move(code)), x(u), y(v) {}
};

struct Coverage {
    size_t visible = 0, paths = 0, segments = 0, groups = 0, alpha_groups = 0;
    bool banded_hint = false;
};
Coverage prove(std::string_view xml, const Image &expected);
struct Artifact {
    std::string bytes;
    J audit;
};
Raster decode(std::string bytes, const std::string &format);
std::string format_of(const fs::path &path);
// Supplying a candidate enables independent audit against the approved raster.
// No raw input bytes, previous revisions or source names enter the encoder.
Artifact build(const Raster &approved, const std::string &format, std::string precision,
               const std::string *candidate = nullptr, size_t max_bytes = byte_limit,
               Order order = Order::color);
void publish(const fs::path &path, const Artifact &artifact);
} // namespace pw::delivery
