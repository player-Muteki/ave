#pragma once
#include <filesystem>
#include <string>
#include <unordered_set>

namespace pw {
struct Canvas {
    int w, h;
    std::string svg;
    std::unordered_set<std::string> ids;
};
Canvas parse_svg(std::string xml, const std::string &prefix = {});
std::string unpack_svg(std::string bytes);
std::string load_svg(const std::filesystem::path &path);
} // namespace pw
