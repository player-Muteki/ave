// Measure persistence of a prepared edit, separately from search and public export.
#include "delivery/span_index.hpp"
#include "workspace/store.hpp"
#include <algorithm>
#include <chrono>
#include <iostream>
#include <random>

using namespace pw;
using namespace pw::workspace;
using namespace std;

int main(int argc, char **argv) try {
    if (argc != 2)
        throw invalid_argument("usage: commit_bench 1254x1254.png");
    auto root = fs::temp_directory_path() / ("pw-bench-" + to_string(random_device{}()));
    if (!fs::create_directory(root))
        throw runtime_error("cannot create temporary workspace");
    struct Cleanup {
        fs::path path;
        ~Cleanup() {
            error_code ec;
            fs::remove_all(path, ec);
        }
    } cleanup{root};
    auto project = root / "private";
    auto info = Store::create(project, argv[1]);
    Store store(project);
    auto frame = store.frame(store.current());
    if (frame.w != 1254 || frame.h != 1254 || frame.linear || frame.depth != 8 ||
        any_of(frame.data.begin(), frame.data.end(), [](auto s) { return s[3] != 65535; }))
        throw invalid_argument("expected 1254x1254 opaque sRGB8 PNG");
    auto image = read_png(argv[1]);
    auto index = delivery::SpanIndex::from_image(image);
    vector<double> times;
    vector<size_t> deltas;
    size_t fallbacks = 0, tiles = 0, checkpoints = 0;
    constexpr int begin = (1254 - 64) / 2, end = begin + 64;
    for (int iteration = 0; iteration <= 31; ++iteration) {
        auto next = frame;
        for (int y = begin; y < end; ++y)
            for (int x = begin; x < end; ++x) {
                int i = y * frame.w + x;
                unsigned mask = unsigned((x * 17 + y * 31 + iteration * 41) % 255 + 1);
                next.data[i][0] ^= uint16_t(mask * 257);
                image.pixels[i] ^= mask << 16;
            }
        auto start = chrono::steady_clock::now();
        auto stats = index.update(image, begin, begin, end, end);
        auto accepted = store.accept(store.current(), frame, next, {{"step", iteration}});
        double ms = chrono::duration<double, milli>(chrono::steady_clock::now() - start).count();
        auto revision = store.revision(accepted.at("revision"));
        if (stats.dirty_pixels != 4096 || revision.at("changed") != 4096)
            throw runtime_error("unexpected edit footprint");
        if (iteration) {
            times.push_back(ms);
            deltas.push_back(revision.at("patchBytes").get<size_t>());
            if (revision.contains("checkpoint"))
                checkpoints += store.get(revision.at("checkpoint")).size();
            tiles += stats.dirty_tiles;
            fallbacks += stats.fell_back;
        }
        frame = std::move(next);
    }
    Store reopened(project);
    if (reopened.frame(reopened.current()).data != frame.data ||
        index.emit_incremental() != header(image) + paths(image, Layout::rows) + "</svg>")
        throw runtime_error("persistent or incremental replay mismatch");
    auto sorted = times;
    sort(sorted.begin(), sorted.end());
    sort(deltas.begin(), deltas.end());
    J result = {{"version", PW_VERSION},
                {"inputSha256", info.at("sourceSha256")},
                {"samplesMs", times},
                {"p50Ms", sorted[15]},
                {"p95Ms", sorted[29]},
                {"medianPatchBytes", deltas[15]},
                {"checkpointBytes", checkpoints},
                {"dirtyTiles", tiles},
                {"fallbacks", fallbacks}};
    cout << result.dump(2) << '\n';
    return 0;
} catch (const exception &e) {
    cerr << e.what() << '\n';
    return 1;
}
