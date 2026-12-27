#include "workspace/store.hpp"
#include <atomic>
#include <iostream>
#include <random>
#include <source_location>
#include <thread>

using namespace pw::workspace;
using namespace std;
namespace {
void verify(bool condition, source_location location = source_location::current()) {
    if (!condition)
        throw runtime_error("history assertion failed on line " + to_string(location.line()));
}
void deltas() {
    mt19937 rng(4738);
    for (int run = 0; run < 10000; ++run) {
        int w = 1 + rng() % 30, h = 1 + rng() % 17;
        Raster a{w, h, 16, bool(run % 2), vector<pw::studio::Sample>(w * h)};
        for (auto &s : a.data)
            for (auto &k : s)
                k = rng();
        auto b = a;
        int changed = 0;
        for (auto &s : b.data) {
            if (rng() % 11 < unsigned(run % 12)) {
                s[rng() % 4] ^= 1u << (rng() % 16);
                ++changed;
            }
        }
        auto patch = difference(a, b);
        verify(patch.samples == size_t(changed));
        auto restored = a;
        apply_patch(restored, patch.bytes);
        verify(restored.data == b.data);
        apply_patch(restored, patch.bytes);
        verify(restored.data == a.data);
        bool rejected = false;
        try {
            apply_patch(restored, patch.bytes + "x");
        } catch (const runtime_error &) {
            rejected = true;
        }
        verify(rejected);
    }
}
void read_during_publish(const fs::path &dir) {
    // Worker progress replaces state.json while other clients poll it. Readers
    // must see one complete version, including when the new report grows.
    auto path = dir / "state.json";
    string small = R"({"stage":"search"})", large = R"({"result":")" + string(65536, 'x') + "\"}";
    pw::save(path, small, false);
    atomic<size_t> reads = 0;
    exception_ptr error;
    jthread reader([&](stop_token stop) {
        try {
            do {
                auto snapshot = pw::studio::read_file(path, large.size());
                verify(snapshot == small || snapshot == large);
                ++reads;
            } while (!stop.stop_requested());
        } catch (...) {
            error = current_exception();
        }
    });
    for (int i = 0; i < 200; ++i)
        pw::save(path, i % 2 ? small : large, true);
    reader.request_stop();
    reader.join();
    if (error)
        rethrow_exception(error);
    verify(reads > 0);
}
void history(const fs::path &dir) {
    Raster a{79, 64, 16, true, vector<pw::studio::Sample>(79 * 64, {0, 2345, 65535, 0})};
    auto file = dir / "original.png", project = dir / "local";
    pw::save(file, pw::studio::encode_png(a), false);
    Store::create(project, file);
    vector<Raster> states{a};
    vector<string> ids{Store(project).current()};
    for (int i = 0; i < 100; ++i) {
        Store store(project);
        auto b = states.back();
        b.data[(i * 53) % b.data.size()][i % 4] ^= uint16_t(i + 1);
        auto r = store.accept(ids.back(), states.back(), b, {{"i", i}});
        ids.push_back(r.at("revision"));
        states.push_back(b);
        auto node = store.revision(ids.back());
        verify(node.contains("checkpoint") == ((i + 1) % 20 == 0));
        verify(node.at("patchBytes") < 128);
    }
    for (int i = 100; i > 0; --i) {
        Store store(project);
        verify(store.current() == ids[i]);
        store.move("undo", ids[i], "");
        verify(store.frame(store.current()).data == states[i - 1].data);
    }
    for (int i = 0; i < 100; ++i) {
        Store store(project);
        verify(store.current() == ids[i]);
        store.move("redo", ids[i], "");
        verify(store.frame(store.current()).data == states[i + 1].data);
    }
    Store store(project);
    store.move("branch", ids.back(), "fork");
    store.move("undo", ids.back(), "");
    store.move("checkout", ids[99], "main");
    verify(store.current() == ids.back());
    store.move("checkout", ids.back(), "fork");
    verify(store.current() == ids[99]);
    vector<Store> writers(12, store);
    atomic<int> won = 0, lost = 0;
    vector<jthread> threads;
    for (size_t i = 0; i < writers.size(); ++i)
        threads.emplace_back([&, i] {
            auto b = states[99];
            b.data[4][0] = uint16_t(i + 1);
            try {
                writers[i].accept(ids[99], states[99], b, {{"writer", i}});
                ++won;
            } catch (const Conflict &) {
                ++lost;
            }
        });
    threads.clear();
    verify(won == 1 && lost == 11);
    Store after(project);
    verify(after.current() != ids[99] && !after.describe().at("canRedo").get<bool>());
    auto node = after.revision(after.current());
    auto evidence = after.object(node.at("evidence"));
    verify(after.frame(after.current()).data[4][0] == 1 + evidence.at("writer").get<int>());
    auto broken = project / "objects" / node.at("patch").get<string>();
    pw::save(broken, "corrupt", true);
    bool rejected = false;
    try {
        after.frame(after.current());
    } catch (const Refusal &e) {
        rejected = e.reason == "STALE_INPUT";
    }
    verify(rejected);
    verify(after.frame(ids[99]).data == states[99].data);
}
} // namespace
int main() try {
    deltas();
    auto root = fs::temp_directory_path() / ("pw-history-" + to_string(random_device{}()));
    verify(fs::create_directory(root));
    struct Cleanup {
        fs::path root;
        ~Cleanup() {
            error_code ec;
            fs::remove_all(root, ec);
        }
    } cleanup{root};
    read_during_publish(root);
    history(root);
    cout << "10000 deltas, 100 revisions, 12 competing writers and damage detection passed\n";
    return 0;
} catch (const exception &e) {
    cerr << e.what() << '\n';
    return 1;
}
