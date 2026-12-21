#include "publish.hpp"
#include <atomic>
#include <fstream>
#include <iostream>
#include <iterator>
#include <memory>
#include <random>
#include <stdexcept>
#include <thread>
#include <vector>

namespace fs = std::filesystem;
using namespace std;
using pw::save;
using pw::Staging;

namespace {
void require(bool condition, const char *message) {
    if (!condition)
        throw runtime_error(message);
}
string read(const fs::path &file) {
    ifstream stream(file, ios::binary);
    require(bool(stream), "missing published file");
    return {istreambuf_iterator<char>(stream), istreambuf_iterator<char>()};
}
template <class F> void reject(F call) {
    try {
        call();
    } catch (const exception &) {
        return;
    }
    throw runtime_error("publication unexpectedly succeeded");
}
void run(const fs::path &root) {
    auto file = root / u8"蓝色 图片.svg";
    save(file, "first", false);
    reject([&] { save(file, "collision", false); });
    require(read(file) == "first", "overwrote existing file");
    save(file, "second", true);
    require(read(file) == "second", "forced replacement failed");
    bool checked = false;
    reject([&] {
        save(file, "unverified", true, [&](const fs::path &tmp) {
            checked = read(tmp) == "unverified" && read(file) == "second";
            throw runtime_error("simulated readback mismatch");
        });
    });
    require(checked && read(file) == "second", "staged audit was bypassed");
    auto out = root / "result";
    {
        Staging job(out);
        save(job.path() / "file", "abandoned", false);
        require(!fs::exists(out), "uncommitted directory visible");
    }
    require(!fs::exists(out), "rollback left output behind");
    {
        Staging job(out);
        fs::remove(job.path());
        reject([&] { job.publish(); });
        require(!fs::exists(out), "failed publication left a reservation");
    }
    {
        Staging job(out);
        save(job.path() / "file", "late", false);
        fs::create_directory(out);
        reject([&] { job.publish(); });
        require(fs::is_empty(out), "published over empty directory");
    }
    reject([&] { Staging conflict(out); });
    reject([&] { Staging conflict(file); });
    save(out / "owner", "winner", false);
    reject([&] { Staging conflict(out); });
    require(read(out / "owner") == "winner", "changed existing directory");
#ifndef _WIN32
    auto link = root / "dangling";
    {
        Staging job(link);
        fs::create_symlink(root / "missing", link);
        reject([&] { job.publish(); });
    }
    reject([&] { Staging conflict(link); });
    reject([&] { save(link, "bad", true); });
    require(fs::is_symlink(link), "overwrote a symlink");
#endif
    // Every contender has a complete private result before any move begins.
    auto race = root / "race";
    constexpr int writers = 12;
    vector<unique_ptr<Staging>> jobs;
    for (int i = 0; i < writers; ++i) {
        auto &job = jobs.emplace_back(make_unique<Staging>(race));
        save(job->path() / "a", to_string(i), false);
        save(job->path() / "b", to_string(i), false);
    }
    atomic<int> winners{}, owner{-1};
    vector<jthread> threads;
    for (int i = 0; i < writers; ++i) {
        threads.emplace_back([&, i] {
            try {
                jobs[i]->publish();
                ++winners;
                owner = i;
            } catch (const exception &) {
            }
        });
    }
    threads.clear();
    jobs.clear();
    require(winners == 1, "more or fewer than one winner");
    require(read(race / "a") == to_string(owner) && read(race / "b") == to_string(owner),
            "mixed job files");
    for (auto &entry : fs::directory_iterator(root))
        require(!entry.path().filename().u8string().starts_with(u8".pixelweave"),
                "orphan staging file");
}
} // namespace

int main() try {
    auto root = fs::temp_directory_path() / ("pw-test-" + to_string(random_device{}()));
    require(fs::create_directory(root), "could not create test directory");
    struct Cleanup {
        fs::path root;
        ~Cleanup() {
            error_code ec;
            fs::remove_all(root, ec);
        }
    } cleanup{root};
    run(root);
    cout << "publication and rollback ok\n";
    return 0;
} catch (const exception &e) {
    cerr << e.what() << '\n';
    return 1;
}
