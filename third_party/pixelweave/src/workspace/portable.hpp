#pragma once
#include <string>
#include <vector>
namespace pw::workspace {
struct Portable {
    std::string xml;
    std::vector<std::string> entries;
    std::string wrap() const;
    static Portable split(std::string xml);
    std::string push(std::string child, const std::string &mode, int pad, size_t depth,
                     bool allow_snapshot);
    std::string undo(bool exact);
};
} // namespace pw::workspace
