#pragma once
#include "delivery/delivery.hpp"
#include "delta.hpp"
#include <map>
#include <set>

namespace pw::workspace {
using delivery::Refusal;
using studio::J;
namespace fs = std::filesystem;
constexpr auto schema = "pixelweave/0.2-draft.2";
struct Conflict : std::runtime_error {
    Conflict() : std::runtime_error("stale parent or concurrent project update") {}
};

void persist(const fs::path &dir);
class Store {
    static std::string event_path(size_t number);
    fs::path root;
    std::string last, active, project, original, type;
    size_t sequence = 0;
    struct Branch {
        std::string current;
        std::vector<std::string> redo;
    };
    std::map<std::string, Branch> branches;
    std::map<std::string, std::string> assets;
    std::map<std::string, std::string> parents;
    std::vector<std::string> revisions;
    void replay(const J &body);
    void commit(J body);
    std::set<std::string> closure(const std::vector<std::string> &ids,
                                  std::map<std::string, std::string> &pins) const;

  public:
    explicit Store(const fs::path &directory);
    static J create(const fs::path &directory, const fs::path &source,
                    const std::string &expected = {});
    const fs::path &directory() const { return root; }
    const std::string &id() const { return project; }
    const std::string &current() const { return branches.at(active).current; }
    void check_parent(const std::string &parent) const;
    std::string put(const std::string &data) const;
    std::string get(const std::string &id) const;
    J object(const std::string &id) const;
    J revision(const std::string &id) const;
    Raster frame(const std::string &id) const;
    std::string asset(const std::string &name) const;
    J register_asset(const std::string &name, const fs::path &file,
                     const std::string &expected = {});
    J describe(bool history = false) const;
    J pack(const fs::path &file, const std::string &selected) const;
    static J unpack(const fs::path &file, const fs::path &destination,
                    const std::string &expected = {}, bool rehearsal = false);
    J move(const std::string &action, const std::string &parent, const std::string &name);
    J restore(const std::string &id, const fs::path &file, bool source) const;
    J accept(const std::string &parent, const Raster &before, const Raster &after,
             const J &evidence);
};
} // namespace pw::workspace
