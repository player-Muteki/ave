#pragma once
#include <filesystem>
#include <string>
#include <string_view>

namespace pw {
// The Windows entry point supplies UTF-8 independent of the active ANSI
// code page. Preserve native path bytes unmodified on POSIX.
inline std::filesystem::path argument_path(std::string_view value) {
#ifdef _WIN32
    return std::filesystem::path(std::u8string(value.begin(), value.end()));
#else
    return std::filesystem::path(value);
#endif
}
} // namespace pw
