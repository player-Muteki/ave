#include "delivery/span_index.hpp"
#include "workspace/store.hpp"
#include <algorithm>
#include <chrono>
#include <filesystem>
#include <iostream>
#include <random>
#include <source_location>
#include <vector>

using namespace pw;
using namespace pw::delivery;
using namespace pw::workspace;
using namespace std;
using Clock = chrono::steady_clock;

namespace {
void verify(bool condition, const string &detail = {},
            source_location loc = source_location::current()) {
    if (!condition)
        throw runtime_error("span_index assertion failed on line " + to_string(loc.line()) +
                            (detail.empty() ? "" : ": " + detail));
}

Image normalize_image(const Image &im) {
    Image out = im;
    for (Color &c : out.pixels)
        if (!(c >> 24))
            c = 0;
    return out;
}

Raster image_to_raster(const Image &im) {
    Raster r{im.w, im.h, 8, false, vector<studio::Sample>(im.pixels.size())};
    for (size_t i = 0; i < im.pixels.size(); ++i) {
        Color c = im.pixels[i];
        r.data[i] = {uint16_t(((c >> 16) & 255) * 257), uint16_t(((c >> 8) & 255) * 257),
                     uint16_t((c & 255) * 257), uint16_t(((c >> 24) & 255) * 257)};
    }
    return r;
}

void test_canonical_cut_merge_and_fallback() {
    // 1. Textbook interval split & merge: row [100, 120) minus [105, 110) -> [100, 105) + [110,
    // 120)
    Image im{160, 16, Pixels(160 * 16, 0)};
    Color blue = 0xff224488u, red = 0xffcc2211u;
    for (int x = 100; x < 120; ++x)
        im.pixels[5 * 160 + x] = blue;
    string svg0 = header(im) + paths(im, Layout::rows) + "</svg>";
    SpanIndex idx;
    verify(SpanIndex::parse(svg0, im, idx, 64));
    verify(idx.span_count() == 1);

    Image im1 = im;
    for (int x = 105; x < 110; ++x)
        im1.pixels[5 * 160 + x] = red;
    auto st1 = idx.update(im1);
    verify(st1.dirty_pixels == 5 && idx.span_count() == 3);
    string err;
    verify(idx.verify(&err), err);
    string svg1 = idx.emit_incremental();
    verify(svg1 == header(im1) + paths(im1, Layout::rows) + "</svg>");
    prove(svg1, im1);

    // Restoring [105, 110) back to blue must merge globally back into 1 span [100, 120).
    auto st2 = idx.update(im);
    verify(st2.dirty_pixels == 5 && idx.span_count() == 1);
    verify(idx.emit_incremental() == svg0);

    // 2. Hidden RGB under alpha=0 must produce 0 spans and never leak.
    Image im_trans = im;
    for (int x = 100; x < 120; ++x)
        im_trans.pixels[5 * 160 + x] = 0x00abcdefu;
    idx.update(im_trans);
    verify(idx.span_count() == 0);
    string svg_empty = idx.emit_incremental();
    verify(svg_empty.find("abcdef") == string::npos);
    prove(svg_empty, normalize_image(im_trans));

    // 3. > 4096 runs of one color must split cleanly across multiple <path> elements.
    Image checker{128, 128, Pixels(128 * 128, 0)};
    for (int y = 0; y < 128; ++y)
        for (int x = 0; x < 128; ++x)
            if ((x + y) % 2 == 0)
                checker.pixels[y * 128 + x] = 0xff112233u;
    SpanIndex cidx = SpanIndex::from_image(checker, 64);
    verify(cidx.span_count() == 8192);
    string csvg = cidx.emit_incremental();
    auto cov = prove(csvg, checker);
    verify(cov.paths == 2 && cov.segments == 8192 && cov.visible == 8192);
    verify(csvg == header(checker) + paths(checker, Layout::rows) + "</svg>");

    // 4. Unknown / non-canonical SVG syntax must cleanly fail parse so fallback triggers.
    SpanIndex dummy;
    Image tiny{4, 4, Pixels(16, 0xff000000u)};
    verify(!SpanIndex::parse(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"4\" height=\"4\" viewBox=\"0 0 4 4\">"
        "<rect width=\"4\" height=\"4\" fill=\"#000\"/></svg>",
        tiny, dummy));
    verify(!SpanIndex::parse(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"4\" height=\"4\" viewBox=\"0 0 4 4\">"
        "<desc>private</desc></svg>",
        tiny, dummy));
}

void test_ten_thousand_random_oracle_cases() {
    mt19937 rng(18062026);
    static constexpr Layout layouts[6] = {Layout::rows,  Layout::columns,    Layout::spatial,
                                          Layout::mixed, Layout::rectangles, Layout::adaptive};
    static constexpr Color palette[10] = {
        0x00000000u, 0x00fedcbau, // transparent (with & without hidden RGB)
        0x40aa2211u, 0x8022aa55u, // semi-transparent
        0xc01133ccu, 0xff112233u, 0xff445566u, 0xffcc9933u, 0xffeeeeddu, 0xff000000u};

    int total_cases = 0;
    // 1,000 random canvases x 10 sequential edits each = 10,000 randomized incremental oracle
    // checks.
    for (int canvas_id = 0; canvas_id < 1000; ++canvas_id) {
        int w = 4 + int(rng() % 36);
        int h = 4 + int(rng() % 36);
        int tile = (canvas_id % 3 == 0) ? 8 : (canvas_id % 3 == 1) ? 16 : 64;
        Layout layout = layouts[canvas_id % 6];

        Image im{w, h, Pixels(size_t(w) * size_t(h), 0)};
        // Paint random structured rectangles & stripes so rows/cols/boxes all occur naturally.
        int strokes = 2 + int(rng() % 8);
        for (int s = 0; s < strokes; ++s) {
            int x0 = int(rng() % w), y0 = int(rng() % h);
            int rw = 1 + int(rng() % max(1, w - x0));
            int rh = 1 + int(rng() % max(1, h - y0));
            Color c = palette[rng() % 10];
            for (int y = y0; y < y0 + rh; ++y)
                for (int x = x0; x < x0 + rw; ++x)
                    im.pixels[size_t(y) * size_t(w) + size_t(x)] = c;
        }
        Image norm0 = normalize_image(im);
        string init_svg = header(norm0) + paths(norm0, layout) + "</svg>";
        SpanIndex idx;
        verify(SpanIndex::parse(init_svg, norm0, idx, tile),
               "parse failed for layout " + to_string(int(layout)));

        for (int step = 0; step < 10; ++step) {
            int rx0 = int(rng() % w), ry0 = int(rng() % h);
            int rw = 1 + int(rng() % max(1, min(14, w - rx0)));
            int rh = 1 + int(rng() % max(1, min(14, h - ry0)));
            bool scatter = (rng() % 4 == 0);
            Color fill = palette[rng() % 10];
            for (int y = ry0; y < ry0 + rh; ++y)
                for (int x = rx0; x < rx0 + rw; ++x) {
                    if (scatter && (rng() % 2 == 0))
                        continue;
                    Color c = scatter ? palette[rng() % 10] : fill;
                    im.pixels[size_t(y) * size_t(w) + size_t(x)] = c;
                }
            Image norm = normalize_image(im);
            bool bounded_roi = (step % 2 == 0);
            if (bounded_roi)
                idx.update(im, rx0, ry0, rx0 + rw, ry0 + rh);
            else
                idx.update(im);

            verify(idx.pixels() == norm.pixels, "oracle pixel mismatch");
            string err;
            verify(idx.verify(&err), err);

            string inc_svg = idx.emit_incremental();
            prove(inc_svg, norm);

            // Row-layout incremental SVG must be byte-identical to full row re-encode.
            if (layout == Layout::rows) {
                string fresh = header(norm) + paths(norm, Layout::rows) + "</svg>";
                verify(inc_svg == fresh, "incremental row SVG diverged from fresh encode");
            }
            // Canonical public emission must always be byte-identical regardless of edit history.
            if (step == 9) {
                string canon = idx.emit_canonical_rows();
                string fresh = header(norm) + paths(norm, Layout::rows) + "</svg>";
                verify(canon == fresh, "canonical public SVG diverged from fresh encode");
            }
            ++total_cases;
        }
    }
    verify(total_cases == 10000);
}

void test_hundred_step_growth_and_tiles() {
    // 1254x1254 canvas matching flagship dimensions, 100 local 64x64 edits with
    // undo/redo/branch verification and tile-size comparison (64 vs 128 vs 256).
    const int w = 1254, h = 1254;
    Image base{w, h, Pixels(size_t(w) * size_t(h))};
    for (int y = 0; y < h; ++y)
        for (int x = 0; x < w; ++x) {
            unsigned r = unsigned((x / 16 * 13 + y / 16 * 7) % 180 + 40);
            unsigned g = unsigned((x / 32 * 11 + y / 8 * 5) % 160 + 50);
            unsigned b = unsigned((y / 16 * 17) % 140 + 60);
            base.pixels[size_t(y) * size_t(w) + size_t(x)] = 0xff000000u | (r << 16) | (g << 8) | b;
        }

    // Compare incremental update times across tile sizes 64, 128, 256 for 10 64x64 edits.
    Image cur = base;
    for (int tile_size : {64, 128, 256}) {
        SpanIndex idx = SpanIndex::from_image(base, tile_size);
        (void)idx.emit_incremental();
        Image tmp = base;
        auto t0 = Clock::now();
        for (int k = 0; k < 10; ++k) {
            int ox = 100 + k * 90, oy = 120 + k * 80;
            Color c = 0xff200000u | (unsigned(k * 23) << 8) | unsigned(180 - k * 11);
            for (int y = oy; y < oy + 64; ++y)
                for (int x = ox; x < ox + 64; ++x)
                    tmp.pixels[size_t(y) * size_t(w) + size_t(x)] = c;
            auto st = idx.update(tmp, ox, oy, ox + 64, oy + 64);
            verify(st.dirty_pixels == 64 * 64);
            string inc = idx.emit_incremental();
            verify(!inc.empty());
        }
        auto ms = chrono::duration_cast<chrono::milliseconds>(Clock::now() - t0).count();
        verify(idx.emit_canonical_rows() == header(tmp) + paths(tmp, Layout::rows) + "</svg>");
        cout << "tile=" << tile_size << " 10x(64x64) incremental_ms=" << ms << '\n';
    }

    // Full 100-step history growth curve in Store (64x64 edits on 1254x1254 canvas).
    auto root = fs::temp_directory_path() / ("pw-span-growth-" + to_string(random_device{}()));
    verify(fs::create_directory(root));
    struct Cleanup {
        fs::path p;
        ~Cleanup() {
            error_code ec;
            fs::remove_all(p, ec);
        }
    } cleanup{root};

    auto src_png = root / "base.png";
    Raster base_raster = image_to_raster(base);
    save(src_png, studio::encode_png(base_raster), false);
    auto proj_dir = root / "proj";
    Store::create(proj_dir, src_png);

    SpanIndex live = SpanIndex::from_image(base, 64);
    Raster prev_r = base_raster;
    vector<size_t> delta_sizes;
    size_t checkpoints = 0;
    mt19937 rng(20261214);

    for (int step = 0; step < 100; ++step) {
        int ox = int(rng() % (w - 64));
        int oy = int(rng() % (h - 64));
        Raster next_r = prev_r;
        for (int y = oy; y < oy + 64; ++y)
            for (int x = ox; x < ox + 64; ++x) {
                uint8_t rv = uint8_t((x + step * 7) & 255);
                uint8_t gv = uint8_t((y + step * 11) & 255);
                uint8_t bv = uint8_t((step * 29 + ((x ^ y) & 15)) & 255);
                size_t i = size_t(y) * size_t(w) + size_t(x);
                cur.pixels[i] = 0xff000000u | (unsigned(rv) << 16) | (unsigned(gv) << 8) | bv;
                next_r.data[i] = {uint16_t(rv * 257), uint16_t(gv * 257), uint16_t(bv * 257),
                                  65535};
            }
        live.update(cur, ox, oy, ox + 64, oy + 64);
        Store store(proj_dir);
        auto res = store.accept(store.current(), prev_r, next_r, {{"step", step}});
        auto node = store.revision(res.at("revision"));
        delta_sizes.push_back(node.at("patchBytes").get<size_t>());
        if (node.contains("checkpoint"))
            ++checkpoints;
        prev_r = std::move(next_r);
    }

    sort(delta_sizes.begin(), delta_sizes.end());
    size_t median_delta = delta_sizes[delta_sizes.size() / 2];
    size_t max_delta = delta_sizes.back();
    verify(median_delta <= 256u * 1024u, "median delta exceeded 256 KiB");
    verify(checkpoints >= 5, "expected checkpoint cadence every <=20 steps");

    // Branch, undo 5 steps, redo 5 steps, verify identical public SVG bytes regardless of history!
    {
        Store store(proj_dir);
        string tip = store.current();
        store.move("branch", tip, "alt");
        for (int i = 0; i < 5; ++i)
            store.move("undo", store.current(), "");
        for (int i = 0; i < 5; ++i)
            store.move("redo", store.current(), "");
        verify(store.current() == tip);
        Raster restored = store.frame(tip);
        verify(restored.data == prev_r.data);
    }

    string inc_final = live.emit_incremental();
    string fresh_final = header(cur) + paths(cur, Layout::rows) + "</svg>";
    verify(inc_final == fresh_final, "100-step incremental SVG must match fresh full encode");
    verify(live.emit_canonical_rows() == fresh_final);
    prove(inc_final, cur);

    cout << "100-step 1254x1254 growth: median_delta=" << median_delta
         << "B max_delta=" << max_delta << "B checkpoints=" << checkpoints
         << " final_svg_bytes=" << inc_final.size() << '\n';
}

} // namespace

int main() try {
    test_canonical_cut_merge_and_fallback();
    test_ten_thousand_random_oracle_cases();
    test_hundred_step_growth_and_tiles();
    cout << "span_index: canonical cut/merge, 10000 randomized oracle cases, and 100-step "
            "1254x1254 growth passed\n";
    return 0;
} catch (const exception &e) {
    cerr << e.what() << '\n';
    return 1;
}
