#pragma once
#include "store.hpp"

namespace pw::workspace {
struct Review : std::runtime_error {
    std::string reason;
    int x, y;
    Review(std::string code, const std::string &message, int u = -1, int v = -1)
        : std::runtime_error(message), reason(std::move(code)), x(u), y(v) {}
};
J work(Store &, const std::string &action, const J &request, const fs::path &out);
J decide(Store &, const std::string &parent, const std::string &candidate, const J &decision);
J prove_privacy(const Store &, const std::string &revision, const J &removal);
J approve_frame(const Store &, const std::string &revision, const Raster &image);
J package(Store &, const J &request, const fs::path &out, const fs::path &input = {});
} // namespace pw::workspace
