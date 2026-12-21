#pragma once
#include <filesystem>
#include <functional>
#include <string>

namespace pw {
// Like symlink_status, treating Windows reparse points as links, including
// junctions that some C++ libraries classify as ordinary directories.
std::filesystem::file_status leaf_status(const std::filesystem::path &);

// A complete job is published by a single same-parent move. Destruction
// removes only this instance's unpublished staging directory.
class Staging {
    std::filesystem::path destination, temporary;

  public:
    explicit Staging(std::filesystem::path out);
    ~Staging();
    Staging(const Staging &) = delete;
    Staging &operator=(const Staging &) = delete;
    const std::filesystem::path &path() const { return temporary; }
    void publish();
    void publish_file(const std::filesystem::path &leaf);
};

using CheckStaged = std::function<void(const std::filesystem::path &)>;
void save(const std::filesystem::path &, const std::string &, bool force,
          const CheckStaged &check = {});
} // namespace pw
