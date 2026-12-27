#include "direct/camera_match.hpp"
#include "direct/vector_paint.hpp"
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
        throw runtime_error("vector_paint failed at line " + to_string(loc.line()) +
                            (msg.empty() ? "" : ": " + msg));
}

studio::Sample grey8(int v) {
    return {uint16_t(v * 257), uint16_t(v * 257), uint16_t(v * 257), 65535};
}

studio::Raster canvas(int w, int h, int v) {
    studio::Raster im{w, h, 8, false, {}};
    im.data.assign(size_t(w) * size_t(h), grey8(v));
    return im;
}

std::string svg_rect(int cw, int ch, int x, int y, int w, int h, const string &fill,
                     const string &extra = {}) {
    return "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"" + to_string(cw) + "\" height=\"" +
           to_string(ch) + "\"><rect x=\"" + to_string(x) + "\" y=\"" + to_string(y) +
           "\" width=\"" + to_string(w) + "\" height=\"" + to_string(h) + "\" fill=\"" + fill +
           "\"" + extra + "/></svg>";
}

template <class F>
void expect_refusal(F fn, const string &code, int exit_code, const string &what) {
    try {
        fn();
    } catch (const vpaint::PaintError &e) {
        check(e.code == code, what + ": got code " + e.code);
        check(e.exit_code == exit_code, what + ": got exit " + to_string(e.exit_code));
        return;
    }
    throw runtime_error(what + ": expected refusal " + code);
}

void test_svg_whitelist() {
    const int cw = 64, ch = 64;
    string ok = svg_rect(cw, ch, 8, 8, 16, 16, "#ff0000");
    vpaint::validate_svg(ok, cw, ch);
    auto wrap = [&](const string &body) {
        return "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"64\" height=\"64\">" + body +
               "</svg>";
    };
    expect_refusal([&] { vpaint::validate_svg(wrap("<script>alert(1)</script>"), cw, ch); },
                   "SVG_UNSAFE_NODE", 3, "script");
    expect_refusal([&] { vpaint::validate_svg(wrap("<image href=\"x\"/>"), cw, ch); },
                   "SVG_UNSAFE_NODE", 3, "image");
    expect_refusal([&] { vpaint::validate_svg(wrap("<use href=\"#a\"/>"), cw, ch); },
                   "SVG_UNSAFE_NODE", 3, "use");
    expect_refusal([&] { vpaint::validate_svg(wrap("<style>rect{}</style>"), cw, ch); },
                   "SVG_UNSAFE_NODE", 3, "style");
    expect_refusal(
        [&] { vpaint::validate_svg(wrap("<rect width=\"4\" height=\"4\" fill=\"http://x/y\"/>"), cw, ch); },
        "SVG_UNSAFE_NODE", 3, "external url");
    expect_refusal([&] { vpaint::validate_svg(wrap("<!-- note -->"), cw, ch); },
                   "SVG_UNSAFE_NODE", 3, "comment");
    // Canvas mismatch is a parameter error, not a safety refusal.
    expect_refusal([&] { vpaint::validate_svg(svg_rect(32, 32, 1, 1, 4, 4, "#00ff00"), cw, ch); },
                   "INVALID_INPUT", 2, "canvas mismatch");
    // Complexity limits.
    string many;
    for (int i = 0; i < 2100; ++i)
        many += "<rect x=\"0\" y=\"0\" width=\"1\" height=\"1\"/>";
    expect_refusal([&] { vpaint::validate_svg(wrap(many), cw, ch); }, "SVG_COMPLEXITY_LIMIT", 3,
                   "node limit");
    string deep;
    for (int i = 0; i < 40; ++i)
        deep += "<g>";
    for (int i = 0; i < 40; ++i)
        deep += "</g>";
    expect_refusal([&] { vpaint::validate_svg(wrap(deep), cw, ch); }, "SVG_COMPLEXITY_LIMIT", 3,
                   "depth limit");
    string long_path = "<path d=\"M0,0";
    for (int i = 0; i < 40000; ++i)
        long_path += " L1,1";
    long_path += "\"/>";
    expect_refusal([&] { vpaint::validate_svg(wrap(long_path), cw, ch); },
                   "SVG_COMPLEXITY_LIMIT", 3, "path command limit");
    // Regression: attributes before d= or single-quoted d= must not bypass command counting.
    string long_path_id = "<path id=\"p1\" fill=\"#ff0000\" d=\"M0,0";
    for (int i = 0; i < 40000; ++i)
        long_path_id += " L1,1";
    long_path_id += "\"/>";
    expect_refusal([&] { vpaint::validate_svg(wrap(long_path_id), cw, ch); },
                   "SVG_COMPLEXITY_LIMIT", 3, "path command limit with leading id");
    string long_path_sq = "<path id='p2' d='M0,0";
    for (int i = 0; i < 40000; ++i)
        long_path_sq += " L1,1";
    long_path_sq += "'/>";
    expect_refusal([&] { vpaint::validate_svg(wrap(long_path_sq), cw, ch); },
                   "SVG_COMPLEXITY_LIMIT", 3, "path command limit with single quotes");
}

void test_vector_blend_modes() {
    const int w = 48, h = 48;
    studio::Raster base = canvas(w, h, 128);
    studio::Raster cur = base;
    vector<uint8_t> write(size_t(w) * h, 1), protect(size_t(w) * h, 0), blocked(size_t(w) * h, 0);
    camera::SceneStats stats;

    vpaint::VectorGuide guide;
    guide.svg = svg_rect(w, h, 8, 8, 16, 16, "#ff0000");
    guide.blend = vpaint::BlendMode::Normal;
    vpaint::apply_vector(guide, base, cur, write, protect, blocked, {0, 0, w, h}, stats);

    size_t inside = size_t(12) * w + 12, outside = size_t(2) * w + 2;
    check(cur.data[inside] == studio::Sample{65535, 0, 0, 65535}, "normal blend paints the guide");
    check(cur.data[outside] == base.data[outside], "pixels outside the guide are untouched");

    studio::Raster multi = base;
    guide.blend = vpaint::BlendMode::Multiply;
    vpaint::apply_vector(guide, base, multi, write, protect, blocked, {0, 0, w, h}, stats);
    // Multiply with a pure red guide keeps R (x1.0) and kills G and B (x0.0).
    check(double(multi.data[inside][1]) / 65535.0 < 0.02,
          "multiply zeroes the blue/green channels under a red guide");
    check(abs(int(multi.data[inside][0]) - int(base.data[inside][0])) <= 257,
          "multiply keeps the red channel under a red guide");
    check(multi.data[outside] == base.data[outside], "multiply only inside the guide");

    studio::Raster soft = base;
    guide.blend = vpaint::BlendMode::SoftLight;
    vpaint::apply_vector(guide, base, soft, write, protect, blocked, {0, 0, w, h}, stats);
    check(soft.data[inside] != base.data[inside], "soft-light changes the covered pixel");
    check(soft.data[inside][0] > base.data[inside][0], "soft-light lifts the red channel");
    check(soft.data[inside][1] < base.data[inside][1], "soft-light sinks the green channel");

    studio::Raster luma = base;
    guide.blend = vpaint::BlendMode::PreserveLuma;
    vpaint::apply_vector(guide, base, luma, write, protect, blocked, {0, 0, w, h}, stats);
    check(luma.data[inside] != base.data[inside], "preserve-luma shifts chroma");

    // opacity + feather soften the patch, and lockAlpha keeps the backdrop alpha.
    guide.blend = vpaint::BlendMode::Normal;
    guide.opacity = 0.5;
    guide.feather_px = 2.0;
    studio::Raster soft_edge = base;
    vpaint::apply_vector(guide, base, soft_edge, write, protect, blocked, {0, 0, w, h}, stats);
    check(soft_edge.data[inside][3] == 65535, "lockAlpha preserves alpha");
    double centre = double(soft_edge.data[inside][0]) / 65535.0;
    size_t edge = size_t(8) * w + 16;
    double edge_v = double(soft_edge.data[edge][0]) / 65535.0;
    check(centre > 0.7, "core is mostly the guide colour");
    check(edge_v > double(base.data[edge][0]) / 65535.0 && edge_v < centre,
          "feather produces a partial blend at the boundary");
}

void test_vector_gating_and_camera_match() {
    const int w = 48, h = 48;
    studio::Raster base = canvas(w, h, 90);
    studio::Raster cur = base;
    vector<uint8_t> write(size_t(w) * h, 0), protect(size_t(w) * h, 0), blocked(size_t(w) * h, 0);
    for (int y = 8; y < 24; ++y)
        for (int x = 8; x < 24; ++x)
            write[size_t(y) * w + size_t(x)] = 1;
    protect[size_t(10) * w + 10] = 1;
    blocked[size_t(11) * w + 11] = 1;

    vpaint::VectorGuide guide;
    guide.svg = svg_rect(w, h, 8, 8, 16, 16, "#2040ff");
    guide.match_camera = true;
    guide.seed = 4242;
    camera::SceneStats stats;
    stats.psf_sigma = 1.0;
    stats.noise_sigma = 0.01;
    vpaint::apply_vector(guide, base, cur, write, protect, blocked, {0, 0, w, h}, stats);

    check(cur.data[size_t(10) * w + 10] == base.data[size_t(10) * w + 10], "protected pixel kept");
    check(cur.data[size_t(32) * w + 32] == base.data[size_t(32) * w + 32],
          "pixel outside W untouched");
    // blocked_read forbids *reading* a pixel, not writing it: inside W the guide still paints.
    check(cur.data[size_t(11) * w + 11] != base.data[size_t(11) * w + 11],
          "a blocked pixel inside W is still written (blocked_read governs reads)");
    check(cur.data[size_t(16) * w + 16] != base.data[size_t(16) * w + 16],
          "authorized pixel written");

    // Camera matching must be deterministic for a fixed seed.
    studio::Raster again = base;
    vpaint::apply_vector(guide, base, again, write, protect, blocked, {0, 0, w, h}, stats);
    check(again.data == cur.data, "camera match deterministic");
}

void test_feather_no_halo_and_unlocked_alpha_camera_match() {
    // Regression 1: white-on-white with featherPx=6 must produce zero dark halo.
    const int w = 64, h = 64;
    studio::Raster white = canvas(w, h, 255);
    studio::Raster cur = white;
    vector<uint8_t> write(size_t(w) * h, 1), protect(size_t(w) * h, 0), blocked(size_t(w) * h, 0);
    camera::SceneStats stats;
    vpaint::VectorGuide fg;
    fg.svg = svg_rect(w, h, 16, 16, 32, 32, "#ffffff");
    fg.blend = vpaint::BlendMode::Normal;
    fg.feather_px = 6.0;
    vpaint::apply_vector(fg, white, cur, write, protect, blocked, {0, 0, w, h}, stats);
    for (size_t i = 0; i < cur.data.size(); ++i) {
        check(cur.data[i][0] == 65535 && cur.data[i][1] == 65535 && cur.data[i][2] == 65535,
              "white-on-white feathered vector must have zero dark halo");
    }

    // Regression 2: lockAlpha=false + matchCamera=true over transparent backdrop must keep painted alpha.
    studio::Raster clear{w, h, 8, false, vector<studio::Sample>(size_t(w) * h, {0, 0, 0, 0})};
    studio::Raster painted = clear;
    vpaint::VectorGuide alpha_guide;
    alpha_guide.svg = svg_rect(w, h, 16, 16, 32, 32, "#ff4020");
    alpha_guide.blend = vpaint::BlendMode::Normal;
    alpha_guide.lock_alpha = false;
    alpha_guide.match_camera = true;
    alpha_guide.seed = 99;
    stats.psf_sigma = 0.8;
    stats.noise_sigma = 0.01;
    vpaint::apply_vector(alpha_guide, clear, painted, write, protect, blocked, {0, 0, w, h}, stats);
    const size_t mid = size_t(32) * w + 32;
    check(painted.data[mid][3] == 65535,
          "lockAlpha=false + matchCamera=true must preserve painted alpha");
    check(painted.data[mid][0] > 40000, "painted red channel preserved over transparent backdrop");

    // Regression 3: translucent backdrop with lockAlpha=false obeys Porter-Duff source-over.
    studio::Raster semi{w, h, 8, false,
                        vector<studio::Sample>(size_t(w) * h, {0, 0, 65535, uint16_t(128 * 257)})};
    studio::Raster over = semi;
    vpaint::VectorGuide half;
    half.svg = svg_rect(w, h, 16, 16, 32, 32, "#ff0000");
    half.opacity = 0.5;
    half.lock_alpha = false;
    vpaint::apply_vector(half, semi, over, write, protect, blocked, {0, 0, w, h}, stats);
    // a_out = 0.5 + (128/255)*0.5 ≈ 0.751 -> ~192/255
    const int a8 = int(over.data[mid][3] / 257);
    check(abs(a8 - 192) <= 2, "Porter-Duff alpha mismatch on translucent backdrop: " + to_string(a8));
}

void test_adjust_optics() {
    const int w = 32, h = 32;
    studio::Raster base = canvas(w, h, 128);
    vector<uint8_t> write(size_t(w) * h, 1), protect(size_t(w) * h, 0);

    vpaint::AdjustGuide neutral;
    studio::Raster identity = base;
    vpaint::apply_adjust(neutral, identity, write, protect, {0, 0, w, h});
    for (size_t i = 0; i < identity.data.size(); ++i)
        for (int c = 0; c < 3; ++c)
            check(abs(int(identity.data[i][size_t(c)]) - int(base.data[i][size_t(c)])) <= 257,
                  "neutral adjust is an identity within one 8-bit step");

    vpaint::AdjustGuide bright;
    bright.exposure_ev = 1.0;
    studio::Raster lighter = base;
    vpaint::apply_adjust(bright, lighter, write, protect, {0, 0, w, h});
    double before = double(base.data[0][0]) / 65535.0;
    double after = double(lighter.data[0][0]) / 65535.0;
    check(after > before + 0.05, "+1 EV raises the pixel");

    vpaint::AdjustGuide cool;
    cool.temperature = -0.8;
    studio::Raster shifted = base;
    vpaint::apply_adjust(cool, shifted, write, protect, {0, 0, w, h});
    check(shifted.data[0][2] > shifted.data[0][0], "negative temperature cools the image");

    // Protected pixels stay bit-identical.
    protect[0] = 1;
    studio::Raster guarded = base;
    vpaint::apply_adjust(bright, guarded, write, protect, {0, 0, w, h});
    check(guarded.data[0] == base.data[0], "protected pixel never adjusted");
}

} // namespace

int main() {
    try {
        test_svg_whitelist();
        test_vector_blend_modes();
        test_vector_gating_and_camera_match();
        test_feather_no_halo_and_unlocked_alpha_camera_match();
        test_adjust_optics();
    } catch (const exception &e) {
        cerr << e.what() << endl;
        return 1;
    }
    cout << "vector_paint ok" << endl;
    return 0;
}
