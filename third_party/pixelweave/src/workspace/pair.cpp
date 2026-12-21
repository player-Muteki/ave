#include "pair.hpp"
#include "store.hpp"
#include <optional>
#ifdef _WIN32
#include <windows.h>
#else
#include <fcntl.h>
#include <sys/file.h>
#include <unistd.h>
#endif

namespace pw::workspace {
using namespace std;
namespace {
string identity(const fs::path &file) {
    auto utf = fs::weakly_canonical(fs::absolute(file)).generic_u8string();
    return studio::hash(string(utf.begin(), utf.end()));
}
// Lock the two parent directories, including across cooperating processes.
// These kernel locks disappear on process termination. Never block a CLI.
struct Lock {
#ifdef _WIN32
    HANDLE handle;
    explicit Lock(const fs::path &dir) {
        auto key = "Local\\PixelweavePair-" + identity(dir);
        handle = CreateMutexA(nullptr, TRUE, key.c_str());
        if (!handle)
            throw runtime_error("cannot acquire output lock");
        if (GetLastError() == ERROR_ALREADY_EXISTS) {
            CloseHandle(handle);
            throw Conflict();
        }
    }
    ~Lock() {
        ReleaseMutex(handle);
        CloseHandle(handle);
    }
#else
    int fd;
    explicit Lock(const fs::path &dir) {
        fd = open(dir.c_str(), O_RDONLY | O_DIRECTORY);
        if (fd < 0)
            throw system_error(errno, generic_category(), "open pair directory");
        if (flock(fd, LOCK_EX | LOCK_NB)) {
            close(fd);
            throw Conflict();
        }
    }
    ~Lock() { close(fd); }
#endif
    Lock(const Lock &) = delete;
    Lock &operator=(const Lock &) = delete;
};
string data_at(const fs::path &path) {
    studio::require(fs::is_regular_file(leaf_status(path)) &&
                        fs::file_size(path) <= delivery::byte_limit,
                    "expected a regular file up to 256 MiB");
    if (fs::file_size(path) == 0)
        return {};
    return studio::read_file(path, delivery::byte_limit);
}
string state(const fs::path &file) {
    if (!fs::exists(leaf_status(file)))
        return "-";
    return studio::hash(data_at(file));
}
void guarded(bool valid) {
    if (!valid)
        throw Refusal("INCOMPLETE_TRANSACTION",
                      "INCOMPLETE_TRANSACTION: unexpected files or damaged pair journal");
}
struct Pair {
    fs::path main, side, journal;
    Lock first;
    optional<Lock> other;
    Pair(const fs::path &a, const fs::path &b)
        : main(fs::absolute(a)), side(fs::absolute(b)),
          journal(main.parent_path() / (".pixelweave-pair-" + identity(main) + ".journal")),
          first(main.parent_path()) {
        if (!fs::equivalent(main.parent_path(), side.parent_path()))
            other.emplace(side.parent_path());
        auto svg = [](const fs::path &p) {
            return p.extension() == ".svg" || p.extension() == ".svgz";
        };
        studio::require(svg(main) && svg(side) && identity(main) != identity(side),
                        "expected distinct SVG/SVGZ destinations");
    }
    void clear() const {
        guarded(fs::remove(journal));
        persist(main.parent_path());
    }
    string recover() const {
        auto data = studio::read_file(journal, delivery::byte_limit + 8192);
        auto end = data.find('\n', 65);
        guarded(end != string::npos && end < 8192 && data[64] == '\n' &&
                data.substr(0, 64) == studio::hash(data.substr(65)));
        auto doc = studio::parse_request(data.substr(65, end - 65));
        guarded(doc.at("schema") == "pixelweave.pair/1" && doc.at("main") == identity(main) &&
                doc.at("side") == identity(side));
        auto old = data.substr(end + 1);
        guarded(doc.at("oldSide") == "-" ? old.empty() : doc.at("oldSide") == studio::hash(old));
        auto a = state(main), b = state(side);
        // The main move is the commit point. Never overwrite an unrelated
        // change that appeared after an interrupted transaction.
        if (doc.at("newMain") == a && doc.at("newSide") == b) {
            clear();
            return "committed";
        }
        guarded(doc.at("oldMain") == a);
        if (doc.at("oldSide") != b) {
            guarded(doc.at("newSide") == b);
            if (doc.at("oldSide") == "-")
                guarded(fs::remove(side));
            else
                save(side, old, true);
            persist(side.parent_path());
            guarded(doc.at("oldSide") == state(side));
        }
        clear();
        return "rolled-back";
    }
};
} // namespace
string recover_pair(const fs::path &primary, const fs::path &sidecar) {
    return Pair(primary, sidecar).recover();
}
void save_pair(const fs::path &primary, const string &data, const fs::path &sidecar,
               const string &history, bool force, const function<void(int)> &checkpoint) {
    Pair pair(primary, sidecar);
    auto a = state(pair.main), b = state(pair.side);
    studio::require(force || (a == "-" && b == "-"), "pair output exists");
    studio::require(!fs::exists(leaf_status(pair.journal)), "pending transaction, use recover");
    auto backup = b == "-" ? string{} : data_at(pair.side);
    if (b != "-")
        guarded(studio::hash(backup) == b);
    J doc = {{"schema", "pixelweave.pair/1"},
             {"main", identity(pair.main)},
             {"side", identity(pair.side)},
             {"oldMain", a},
             {"oldSide", b},
             {"newMain", studio::hash(data)},
             {"newSide", studio::hash(history)}};
    auto payload = doc.dump() + "\n" + backup;
    auto journal = studio::hash(payload) + "\n" + payload;
    save(pair.journal, journal, false, [&](const fs::path &tmp) {
        guarded(studio::read_file(tmp, delivery::byte_limit + 8192) == journal);
    });
    persist(pair.main.parent_path());
    try {
        if (checkpoint)
            checkpoint(0);
        guarded(state(pair.side) == b);
        save(pair.side, history, force,
             [&](const fs::path &tmp) { guarded(data_at(tmp) == history); });
        persist(pair.side.parent_path());
        if (checkpoint)
            checkpoint(1);
        guarded(state(pair.main) == a && doc.at("newSide") == state(pair.side));
        save(pair.main, data, force, [&](const fs::path &tmp) { guarded(data_at(tmp) == data); });
        persist(pair.main.parent_path());
        if (checkpoint)
            checkpoint(2);
    } catch (...) {
        if (pair.recover() == "committed")
            return;
        throw;
    }
    pair.clear();
}
} // namespace pw::workspace
