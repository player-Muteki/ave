#include "direct/mesh_warp.hpp"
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
        throw runtime_error("mesh_warp failed at line " + to_string(loc.line()) +
                            (msg.empty() ? "" : ": " + msg));
}

// A deterministic textured canvas: a 3 px checkerboard modulate so texture fidelity is visible.
studio::Raster textured(int w, int h) {
    studio::Raster im{w, h, 8, false, {}};
    im.data.resize(size_t(w) * size_t(h));
    for (int y = 0; y < h; ++y)
        for (int x = 0; x < w; ++x) {
            int v = ((x / 3 + y / 3) % 2 ? 180 : 90) + (x % 3) * 5;
            im.data[size_t(y) * w + size_t(x)] = {uint16_t(v * 257), uint16_t((255 - v) * 257),
                                                 uint16_t(((v + y) % 256) * 257), 65535};
        }
    return im;
}

template <class F>
void expect_refusal(F fn, const string &code, int exit_code, const string &what) {
    try {
        fn();
    } catch (const warp::WarpError &e) {
        check(e.code == code, what + ": got " + e.code);
        check(e.exit_code == exit_code, what + ": got exit " + to_string(e.exit_code));
        return;
    }
    throw runtime_error(what + ": expected refusal " + code);
}

void test_grid_translation_is_exact() {
    const int w = 80, h = 80;
    studio::Raster source = textured(w, h);
    studio::Raster cur = source;
    vector<uint8_t> write(size_t(w) * h, 0), protect(size_t(w) * h, 0), blocked(size_t(w) * h, 0);
    for (int y = 20; y < 60; ++y)
        for (int x = 20; x < 60; ++x)
            write[size_t(y) * w + size_t(x)] = 1;

    warp::GridGuide guide;
    guide.cols = 2;
    guide.rows = 2;
    guide.src = {{16.0, 16.0}, {64.0, 16.0}, {16.0, 64.0}, {64.0, 64.0}};
    guide.dst = {{22.0, 16.0}, {70.0, 16.0}, {22.0, 64.0}, {70.0, 64.0}};
    auto mesh = warp::build_grid(guide);

    warp::ApplyOptions opts;
    opts.feather_px = 0.0;
    opts.lock_alpha = true;
    warp::apply_mesh(mesh, source, cur, write, protect, blocked, {0, 0, w, h}, opts);

    // Source x = target x - 6 for the interior, so colours must match exactly.
    size_t dst = size_t(40) * w + 40, src = size_t(40) * w + 34;
    check(cur.data[dst] == source.data[src], "grid translation samples the exact source pixel");
    check(cur.data[size_t(5) * w + 5] == source.data[size_t(5) * w + 5],
          "pixels outside W are untouched");
}

void test_grid_fold_and_privacy() {
    const int w = 64, h = 64;
    studio::Raster source = textured(w, h);
    studio::Raster cur = source;
    vector<uint8_t> write(size_t(w) * h, 1), protect(size_t(w) * h, 0), blocked(size_t(w) * h, 0);

    warp::GridGuide flipped;
    flipped.cols = 2;
    flipped.rows = 2;
    flipped.src = {{10.0, 10.0}, {50.0, 10.0}, {10.0, 50.0}, {50.0, 50.0}};
    flipped.dst = {{50.0, 10.0}, {10.0, 10.0}, {10.0, 50.0}, {50.0, 50.0}};
    expect_refusal([&] { warp::build_grid(flipped); }, "WARP_FOLD_INVERTED", 4, "flipped cell");

    warp::GridGuide degenerate;
    degenerate.cols = 2;
    degenerate.rows = 2;
    degenerate.src = flipped.src;
    degenerate.dst = {{10.0, 10.0}, {10.0, 10.0}, {10.0, 50.0}, {50.0, 50.0}};
    expect_refusal([&] { warp::build_grid(degenerate); }, "WARP_FOLD_INVERTED", 4, "collapsed cell");

    // An identity grid must copy through, and any tap into blocked_read must refuse.
    warp::GridGuide identity;
    identity.cols = 2;
    identity.rows = 2;
    identity.src = {{8.0, 8.0}, {56.0, 8.0}, {8.0, 56.0}, {56.0, 56.0}};
    identity.dst = identity.src;
    auto mesh = warp::build_grid(identity);
    warp::ApplyOptions opts;
    opts.feather_px = 0.0;
    warp::apply_mesh(mesh, source, cur, write, protect, blocked, {0, 0, w, h}, opts);
    check(cur.data == source.data, "identity grid is a bit-exact copy");

    blocked[size_t(30) * w + 30] = 1;
    expect_refusal(
        [&] { warp::apply_mesh(mesh, source, cur, write, protect, blocked, {0, 0, w, h}, opts); },
        "FORBIDDEN_SAMPLE", 3, "blocked tap");

    // The refusal must name the offending source pixel.
    blocked.assign(size_t(w) * h, 0);
    blocked[size_t(31) * w + 32] = 1;
    try {
        warp::apply_mesh(mesh, source, cur, write, protect, blocked, {0, 0, w, h}, opts);
        throw runtime_error("expected FORBIDDEN_SAMPLE");
    } catch (const warp::WarpError &e) {
        check(e.code == "FORBIDDEN_SAMPLE", "blocked tap code");
        check(int(e.at[0]) == 32 && int(e.at[1]) == 31, "refusal reports the blocked source pixel");
    }
}

void test_ribbon_curve_keeps_texture() {
    const int w = 96, h = 96;
    studio::Raster source = textured(w, h);
    studio::Raster cur = source;
    vector<uint8_t> write(size_t(w) * h, 1), protect(size_t(w) * h, 0), blocked(size_t(w) * h, 0);

    warp::RibbonGuide guide;
    guide.src_center = {{20.0, 30.0}, {48.0, 30.0}, {76.0, 30.0}};
    guide.dst_center = {{20.0, 40.0}, {48.0, 52.0}, {76.0, 40.0}};
    guide.src_widths = {18.0, 18.0, 18.0};
    guide.dst_widths = {18.0, 18.0, 18.0};
    guide.nu = 24;
    guide.nv = 8;
    guide.foreshorten_shade = 0.2;
    auto mesh = warp::build_ribbon(guide);
    check(mesh.cols == 24 && mesh.rows == 8, "ribbon grid dimensions");
    check(mesh.dst.size() == size_t(24) * 8, "ribbon vertex count");

    warp::ApplyOptions opts;
    opts.feather_px = 2.0;
    opts.match_lighting = true;
    warp::apply_mesh(mesh, source, cur, write, protect, blocked, {0, 0, w, h}, opts);

    int changed = 0;
    for (size_t i = 0; i < cur.data.size(); ++i)
        changed += cur.data[i] != source.data[i];
    check(changed > 400, "ribbon actually rewrites a band, changed=" + to_string(changed));

    // The warped band must keep texture variety instead of a flat fill.
    int distinct = 0;
    for (int y = 34; y < 40; ++y) {
        for (int x = 24; x < 40; ++x) {
            distinct += cur.data[size_t(y) * w + size_t(x)][0] != cur.data[size_t(34) * w + 24][0];
        }
    }
    check(distinct > 8, "warped band retains source texture detail, distinct=" + to_string(distinct));

    // A ribbon folded back on itself must refuse.
    warp::RibbonGuide folded = guide;
    folded.dst_center = {{20.0, 40.0}, {20.0, 40.0}, {20.0, 40.0}};
    expect_refusal([&] { warp::build_ribbon(folded); }, "WARP_FOLD_INVERTED", 4,
                   "degenerate ribbon");
}

void test_sample_source_choice() {
    const int w = 64, h = 64;
    studio::Raster original = textured(w, h);
    studio::Raster current = original;
    // Simulate a previous step that erased the source band.
    for (int y = 24; y < 44; ++y)
        for (int x = 16; x < 48; ++x)
            current.data[size_t(y) * w + size_t(x)] = {0, 0, 0, 65535};
    vector<uint8_t> write(size_t(w) * h, 1), protect(size_t(w) * h, 0), blocked(size_t(w) * h, 0);

    warp::GridGuide guide;
    guide.cols = 2;
    guide.rows = 2;
    guide.src = {{16.0, 24.0}, {48.0, 24.0}, {16.0, 44.0}, {48.0, 44.0}};
    guide.dst = {{16.0, 44.0}, {48.0, 44.0}, {16.0, 60.0}, {48.0, 60.0}};
    auto mesh = warp::build_grid(guide);
    warp::ApplyOptions opts;
    opts.feather_px = 0.0;

    studio::Raster from_original = current;
    warp::apply_mesh(mesh, original, from_original, write, protect, blocked, {0, 0, w, h}, opts);
    studio::Raster from_current = current;
    warp::apply_mesh(mesh, current, from_current, write, protect, blocked, {0, 0, w, h}, opts);
    check(from_original.data[size_t(50) * w + 30] != from_current.data[size_t(50) * w + 30],
          "sampleSource original differs from current after an earlier erase");
    check(from_original.data[size_t(50) * w + 30] != studio::Sample{0, 0, 0, 65535},
          "original sampling recovers real texture");
}

void test_inward_feather_smooth_and_jacobian_metrics() {
    // Regression 1: featherPx > 0 must ramp inward smoothly from ~0 at the boundary (no 50% hard step).
    const int w = 64, h = 64;
    studio::Raster src{w, h, 8, false, vector<studio::Sample>(size_t(w) * h, {0, 0, 0, 65535})};
    for (int y = 0; y < 24; ++y)
        for (int x = 0; x < 24; ++x)
            src.data[size_t(y) * w + size_t(x)] = {65535, 65535, 65535, 65535};
    studio::Raster cur = src;
    vector<uint8_t> write(size_t(w) * h, 1), protect(size_t(w) * h, 0), blocked(size_t(w) * h, 0);

    warp::GridGuide g;
    g.cols = 2;
    g.rows = 2;
    g.src = {{2.0, 2.0}, {22.0, 2.0}, {2.0, 22.0}, {22.0, 22.0}};
    g.dst = {{32.0, 32.0}, {52.0, 32.0}, {32.0, 52.0}, {52.0, 52.0}};
    auto mesh = warp::build_grid(g);

    warp::ApplyOptions opts;
    opts.feather_px = 6.0;
    opts.match_lighting = false;
    warp::apply_mesh(mesh, src, cur, write, protect, blocked, {0, 0, w, h}, opts);

    // Outer boundary pixel (32, 42) must be near background (~0), NOT jumping to >= 50% (128).
    const int edge8 = int(cur.data[size_t(42) * w + 32][0] / 257);
    const int mid8 = int(cur.data[size_t(42) * w + 42][0] / 257);
    check(edge8 < 40, "mesh_warp featherPx=6 had a hard boundary cliff: edge8=" + to_string(edge8));
    check(mid8 > 240, "mesh_warp interior must reach full coverage: mid8=" + to_string(mid8));

    // Regression 2: measure_mesh reports true geometric Jacobian stretch ratio.
    auto id_m = warp::measure_mesh(mesh);
    check(id_m.cells == 2 && fabs(id_m.max_stretch - 1.0) < 1e-3 && id_m.min_jacobian > 0.99,
          "translation mesh must have unit Jacobian");

    warp::GridGuide stretched = g;
    stretched.dst = {{10.0, 10.0}, {110.0, 10.0}, {10.0, 30.0}, {110.0, 30.0}}; // 5x horizontal
    auto st_mesh = warp::build_grid(stretched);
    auto st_m = warp::measure_mesh(st_mesh);
    check(st_m.cells == 2 && fabs(st_m.max_stretch - 5.0) < 0.05 &&
              fabs(st_m.min_ratio - 1.0) < 0.05,
          "5x stretched mesh Jacobian mismatch: max=" + to_string(st_m.max_stretch));
}


void test_handle_guide_push_expand_pins_and_fold() {
    const int w = 96, h = 96;
    studio::Raster src = textured(w, h);
    studio::Raster cur = src;
    vector<uint8_t> write(size_t(w) * h, 1), protect(size_t(w) * h, 0), blocked(size_t(w) * h, 0);

    // 1. Push + Pin: pin point stays invariant (0 displacement), handle center moves smoothly.
    warp::HandleGuide hg;
    hg.bounds = {8, 8, 80, 80};
    hg.cols = 21;
    hg.rows = 21;
    hg.pins.push_back({{48.0, 28.0}, 16.0});
    hg.handles.push_back({{48.0, 56.0}, {0.0, 8.0}, 28.0, "push"});
    auto mesh = warp::build_handles(hg);
    auto m = warp::measure_mesh(mesh);
    check(m.valid && m.min_jacobian > 0.25, "handle push mesh must stay well-conditioned");

    // Verify vertex at pin (48, 28) has near-zero displacement, while handle (48, 56) shifts by ~+8y.
    double pin_disp = 1e9, handle_dy = 0.0;
    for (size_t i = 0; i < mesh.src.size(); ++i) {
        if (hypot(mesh.src[i][0] - 48.0, mesh.src[i][1] - 28.0) < 0.5)
            pin_disp = hypot(mesh.dst[i][0] - mesh.src[i][0], mesh.dst[i][1] - mesh.src[i][1]);
        if (hypot(mesh.src[i][0] - 48.0, mesh.src[i][1] - 56.0) < 0.5)
            handle_dy = mesh.dst[i][1] - mesh.src[i][1];
    }
    check(pin_disp < 1e-6, "pin vertex must have exact zero displacement, got " + to_string(pin_disp));
    check(handle_dy > 6.5 && handle_dy <= 8.05, "handle center must move smoothly downward, got " + to_string(handle_dy));

    warp::ApplyOptions opts;
    opts.feather_px = 2.0;
    warp::apply_mesh(mesh, src, cur, write, protect, blocked, hg.bounds, opts);
    // Pixels outside bounds must be 100% untouched.
    for (int y = 0; y < h; ++y)
        for (int x = 0; x < w; ++x)
            if (x < 8 || x >= 88 || y < 8 || y >= 88)
                check(cur.data[size_t(y) * w + x] == src.data[size_t(y) * w + x],
                      "outside bounds must remain bit-exact");

    // 2. Expand mode: radial outward push preserves positive Jacobian.
    warp::HandleGuide eg;
    eg.bounds = {8, 8, 80, 80};
    eg.cols = 21;
    eg.rows = 21;
    eg.foreshorten_shade = 0.5;
    eg.handles.push_back({{48.0, 48.0}, {6.0, 0.0}, 24.0, "expand", nullopt});
    auto emesh = warp::build_handles(eg);
    auto em = warp::measure_mesh(emesh);
    check(em.valid && em.min_jacobian > 0.2, "expand mesh must stay valid");
    // Stretched cells must NEVER brighten above 1.0 (consistent with grid/ribbon darkening-only semantics).
    for (float g : emesh.cell_gain)
        check(g <= 1.0001f && g > 0.0f, "foreshorten_shade must not brighten stretched cells");

    // 2b. Negative expand via delta=[0, -6] or strength=-6 pinches inward symmetrically!
    warp::HandleGuide pinch_y = eg;
    pinch_y.handles[0].delta = {0.0, -6.0};
    auto pmesh_y = warp::build_handles(pinch_y);
    warp::HandleGuide pinch_s = eg;
    pinch_s.handles[0].delta = {0.0, 0.0};
    pinch_s.handles[0].strength = -6.0;
    auto pmesh_s = warp::build_handles(pinch_s);
    check(pmesh_y.dst == pmesh_s.dst, "delta=[0,-6] and strength=-6 must produce identical pinch");
    // Verify a vertex near (56, 48) moves INWARD (dst.x < src.x) under negative expand, OUTWARD under +6!
    for (size_t i = 0; i < emesh.src.size(); ++i) {
        if (fabs(emesh.src[i][0] - 56.0) < 0.5 && fabs(emesh.src[i][1] - 48.0) < 0.5) {
            check(emesh.dst[i][0] > emesh.src[i][0] + 0.1, "positive expand must move outward");
            check(pmesh_y.dst[i][0] < pmesh_y.src[i][0] - 0.1, "negative expand must pinch inward");
        }
    }

    // 2c. Near-edge push (3px right next to bounds edge) smoothly tapers via C2 quintic window without folding!
    warp::HandleGuide edge_g;
    edge_g.bounds = {8, 8, 80, 80};
    edge_g.cols = 24;
    edge_g.rows = 24;
    edge_g.handles.push_back({{12.0, 48.0}, {-3.0, 0.0}, 16.0, "push", nullopt});
    auto edge_mesh = warp::build_handles(edge_g);
    auto edge_m = warp::measure_mesh(edge_mesh);
    check(edge_m.valid && edge_m.min_jacobian > 0.2,
          "near-edge 3px push must not fold, min_jacobian=" + to_string(edge_m.min_jacobian));

    // 3. Extreme push causing fold must be refused with WARP_FOLD_INVERTED.
    warp::HandleGuide bad = hg;
    bad.handles[0].delta = {0.0, 60.0};
    expect_refusal([&] { warp::build_handles(bad); }, "WARP_FOLD_INVERTED", 4,
                   "extreme handle push must trigger Jacobian fold refusal");
}

} // namespace

int main() {
    const char *names[] = {"grid_translation", "grid_fold_and_privacy", "ribbon_curve",
                           "sample_source", "inward_feather_and_jacobian", "handle_guide_push_expand_pins_and_fold"};
    int step = 0;
    try {
        for (auto fn : {test_grid_translation_is_exact, test_grid_fold_and_privacy,
                        test_ribbon_curve_keeps_texture, test_sample_source_choice,
                        test_inward_feather_smooth_and_jacobian_metrics, test_handle_guide_push_expand_pins_and_fold}) {
            fn();
            ++step;
        }
    } catch (const exception &e) {
        cerr << "failed in " << names[step] << ": " << e.what() << endl;
        return 1;
    }
    cout << "mesh_warp ok" << endl;
    return 0;
}
