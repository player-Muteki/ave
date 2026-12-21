#pragma once
#include <filesystem>
#include <functional>
#include <string>

namespace pw::workspace {
void save_pair(const std::filesystem::path &primary, const std::string &data,
               const std::filesystem::path &sidecar, const std::string &history, bool force,
               const std::function<void(int)> &checkpoint = {});
std::string recover_pair(const std::filesystem::path &primary,
                         const std::filesystem::path &sidecar);
} // namespace pw::workspace
