#include "direct/camera_match.hpp"
#include "studio/raster.hpp"
#include <cmath>
#include <iostream>
#include <source_location>
#include <stdexcept>
#include <string>
#include <vector>

using namespace pw;
using namespace pw::direct;
using namespace std;

namespace {

void check(bool ok, const string &msg = {}, source_location loc = source_location::current()) {
    if (!ok)
        throw runtime_error("camera_match failed at line " + to_string(loc.line()) +
                            (msg.empty() ? "" : ": " + msg));
}

studio::Sample solid(int r, int g, int b, int a = 255) {
    return {uint16_t(r * 257), uint16_t(g * 257), uint16_t(b * 257), uint16_t(a * 257)};
}

studio::Raster make_raster(int w, int h, studio::Sample fill) {
    studio::Raster im{w, h, 8, false, {}};
    im.data.assign(size_t(w) * size_t(h), fill);
    return im;
}

// V2-G05 part 1: ROI colour statistics on a known colour chart.
void test_roi_stats_known_chart() {
    studio::Raster im = make_raster(64, 32, solid(10, 20, 30));
    // Right half is a flat mid-grey patch.
    for (int y = 0; y < 32; ++y)
        for (int x = 32; x < 64; ++x)
            im.data[size_t(y) * 64 + size_t(x)] = solid(128, 128, 128);
    auto stats = camera::roi_stats(im, {0, 0, 32, 32}, {}, 4);
    check(stats.valid && stats.pixel_count == 32 * 32, "roi pixel count");
    const double expect[3] = {10.0 / 255.0, 20.0 / 255.0, 30.0 / 255.0};
    for (int c = 0; c < 3; ++c) {
        check(fabs(stats.mean[size_t(c)] - expect[c]) < 1e-6, "mean");
        check(fabs(stats.median[size_t(c)] - expect[c]) < 2e-2, "median");
        check(fabs(stats.p10[size_t(c)] - stats.p90[size_t(c)]) < 2e-2, "flat p10/p90");
    }
    check(!stats.palette.empty(), "palette present");
    check(abs(stats.palette[0][0] - 10) <= 9 && abs(stats.palette[0][1] - 20) <= 9 &&
              abs(stats.palette[0][2] - 30) <= 9,
          "dominant palette entry matches the patch");

    // A blocked pixel must be skipped, so an exclusive ROI reports invalid.
    vector<uint8_t> blocked(size_t(64) * 32, 0);
    blocked[0] = 1;
    auto narrow = camera::roi_stats(im, {0, 0, 1, 1}, blocked, 4);
    check(!narrow.valid && narrow.pixel_count == 0, "blocked ROI is empty");
    auto shifted = camera::roi_stats(im, {30, 0, 8, 8}, {}, 2);
    check(shifted.valid, "mixed ROI valid");
    check(shifted.mean[0] > 0.2 && shifted.mean[0] < 0.45, "mixed mean between patches");
    check(shifted.palette.size() == 2, "two dominant buckets for a two-tone region");
}

// V2-G05 part 2: camera match must keep flat areas within the noise bound and never touch
// pixels that are outside W, protected, blocked, or uncovered.
void test_psf_grain_gated_and_bounded() {
    studio::Raster base = make_raster(48, 48, solid(100, 100, 100));
    for (int y = 0; y < 48; ++y)
        for (int x = 24; x < 48; ++x)
            base.data[size_t(y) * 48 + size_t(x)] = solid(200, 200, 200);
    studio::Raster target = base;
    vector<uint8_t> write(size_t(48) * 48, 1), protect(size_t(48) * 48, 0),
        blocked(size_t(48) * 48, 0);
    vector<float> coverage(size_t(48) * 48, 1.0f);
    protect[size_t(5) * 48 + 5] = 1;
    coverage[size_t(6) * 48 + 6] = 0.0f;
    blocked[size_t(30) * 48 + 30] = 1;

    camera::apply_psf_grain(target, base, write, protect, blocked, coverage, {0, 0, 48, 48}, 1.2,
                            0.02, 2001u);
    check(target.data[size_t(5) * 48 + 5] == base.data[size_t(5) * 48 + 5], "protect untouched");
    check(target.data[size_t(6) * 48 + 6] == base.data[size_t(6) * 48 + 6], "uncovered untouched");

    double sum = 0.0, sum_sq = 0.0;
    int count = 0;
    for (int y = 8; y < 20; ++y)
        for (int x = 2; x < 20; ++x) {
            double v = double(target.data[size_t(y) * 48 + size_t(x)][0]) / 257.0 / 255.0;
            sum += v;
            sum_sq += v * v;
            ++count;
        }
    double mean = sum / count;
    double var = sum_sq / count - mean * mean;
    check(fabs(mean - 100.0 / 255.0) < 0.02, "flat area mean preserved");
    check(var < 0.0009, "grain stays within the deterministic noise bound");

    // The dominant grain must be deterministic for a fixed seed.
    studio::Raster again = base;
    camera::apply_psf_grain(again, base, write, protect, blocked, coverage, {0, 0, 48, 48}, 1.2,
                            0.02, 2001u);
    check(again.data == target.data, "deterministic under a fixed seed");
}

// V2-G05 part 3: scene statistics respond to sharpness/noise and honour keep_light.
void test_scene_stats_sanity() {
    studio::Raster sharp = make_raster(96, 96, solid(120, 120, 120));
    for (int y = 0; y < 96; ++y)
        for (int x = 0; x < 96; ++x)
            if ((x / 6 + y / 6) % 2)
                sharp.data[size_t(y) * 96 + size_t(x)] = solid(20, 20, 20);
    vector<uint8_t> write(size_t(96) * 96, 0);
    for (int y = 40; y < 56; ++y)
        for (int x = 40; x < 56; ++x)
            write[size_t(y) * 96 + size_t(x)] = 1;

    camera::SceneStats stats;
    camera::estimate_scene_stats(sharp, write, {}, stats, false);
    check(stats.psf_sigma >= 0.25 && stats.psf_sigma <= 1.45, "psf sigma in range");
    check(stats.noise_sigma >= 0.001 && stats.noise_sigma <= 0.025, "noise sigma in range");
    double norm = sqrt(double(stats.light_dir[0]) * stats.light_dir[0] +
                       double(stats.light_dir[1]) * stats.light_dir[1] +
                       double(stats.light_dir[2]) * stats.light_dir[2]);
    check(fabs(norm - 1.0) < 1e-3, "light direction is unit length");

    camera::SceneStats kept;
    kept.light_dir = {0.0f, -1.0f, 0.0f};
    camera::estimate_scene_stats(sharp, write, {}, kept, true);
    check(kept.light_dir[1] == -1.0f && kept.light_dir[0] == 0.0f, "keep_light preserved input");

    // An empty write mask still yields usable defaults instead of NaNs.
    vector<uint8_t> none(size_t(96) * 96, 0);
    camera::SceneStats empty;
    camera::estimate_scene_stats(sharp, none, {}, empty, false);
    check(empty.psf_sigma == 0.6 && empty.noise_sigma == 0.008, "empty mask defaults");
}

} // namespace

int main() {
    try {
        test_roi_stats_known_chart();
        test_psf_grain_gated_and_bounded();
        test_scene_stats_sanity();
    } catch (const exception &e) {
        cerr << e.what() << endl;
        return 1;
    }
    cout << "camera_match ok" << endl;
    return 0;
}
