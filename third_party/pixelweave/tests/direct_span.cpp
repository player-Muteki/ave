#include "delivery/span_index.hpp"
#include "direct/faults.hpp"
#include <cstdlib>
#include <iostream>
#include <random>
#include <source_location>
#include <stdexcept>
#include <string>
#include <vector>

using namespace pw;
using namespace pw::delivery;
using namespace pw::direct;
using namespace std;

namespace {

void check(bool ok, const string &msg = {}, source_location loc = source_location::current()) {
    if (!ok)
        throw runtime_error("direct_span failed at line " + to_string(loc.line()) +
                            (msg.empty() ? "" : ": " + msg));
}

void set_env_var(const char *k, const char *v) {
#ifdef _WIN32
    _putenv_s(k, v ? v : "");
#else
    if (v)
        setenv(k, v, 1);
    else
        unsetenv(k);
#endif
}

struct ScopedEnv {
    const char *key;
    explicit ScopedEnv(const char *k, const char *v) : key(k) { set_env_var(k, v); }
    ~ScopedEnv() { set_env_var(key, nullptr); }
};

void test_black_red_ten_cell_and_delete_red_proof() {
    // 02-direct.md §2 canonical micro-case: 10-cell black strip at y=2, x=[0,10)
    // Paint [4,6) red -> black splits into [0,4) + [6,10), red covers [4,6).
    Image base{10, 5, Pixels(50, 0)};
    for (int x = 0; x < 10; ++x)
        base.pixels[2 * 10 + x] = 0xff000000u;
    string svg0 = header(base) + paths(base, Layout::rows) + "</svg>";

    SpanIndex idx;
    check(SpanIndex::parse_standalone(svg0, idx, 64));
    check(idx.span_count() == 1);
    auto before_uids = idx.live_uids();
    check(before_uids.size() == 1);

    Image edited = base;
    edited.pixels[2 * 10 + 4] = 0xffff0000u;
    edited.pixels[2 * 10 + 5] = 0xffff0000u;

    auto st = idx.update_regions(edited, {{4, 2, 2, 1}});
    check(st.dirty_pixels == 2 && st.split_spans == 1 && st.deleted_spans == 0);
    check(idx.span_count() == 3);
    check(st.lineage.size() == 1 && st.lineage[0].old_uid == before_uids[0] &&
          st.lineage[0].replacement_uids.size() == 2);

    string svg1 = idx.emit_canonical_rows();
    prove(svg1, edited);

    // Delete-red-path transparency test (02-direct.md §2):
    // Removing the red <path> MUST reveal transparency at (4,2) and (5,2), NEVER old black!
    string needle = "<path stroke=\"#f00\"";
    auto pos = svg1.find(needle);
    check(pos != string::npos, "expected red path");
    auto end = svg1.find("/>", pos);
    check(end != string::npos);
    string without_red = svg1.substr(0, pos) + svg1.substr(end + 2);
    Pixels rendered = render(without_red, 10, 5);
    check((rendered[2 * 10 + 4] >> 24) == 0, "old black leaked under deleted red cell (4,2)!");
    check((rendered[2 * 10 + 5] >> 24) == 0, "old black leaked under deleted red cell (5,2)!");
    check(rendered[2 * 10 + 3] == 0xff000000u && rendered[2 * 10 + 6] == 0xff000000u);

    // Erase the two red cells to transparent -> red color bucket disappears cleanly!
    Image erased = edited;
    erased.pixels[2 * 10 + 4] = 0x00abcdefu; // hidden RGB under alpha=0 must vanish!
    erased.pixels[2 * 10 + 5] = 0x00123456u;
    auto st2 = idx.update_regions(erased, {{4, 2, 2, 1}});
    check(st2.dirty_pixels == 2 && st2.deleted_spans == 1 && idx.span_count() == 2);
    string svg2 = idx.emit_canonical_rows();
    check(svg2.find("#f00") == string::npos && svg2.find("abcdef") == string::npos);
    Image erased_norm = erased;
    erased_norm.pixels[2 * 10 + 4] = 0;
    erased_norm.pixels[2 * 10 + 5] = 0;
    prove(svg2, erased_norm);
}

void test_hash_collision_cannot_skip_edits() {
    ScopedEnv env("PW_FAULT_TEST_HASH_COLLISION", "1");
    Image im{96, 96, Pixels(96 * 96, 0xff225588u)};
    SpanIndex idx = SpanIndex::from_image(im, 64);
    check(idx.verify());

    Image next = im;
    next.pixels[10 * 96 + 15] = 0xffeeddccu;
    next.pixels[70 * 96 + 80] = 0xff112233u;
    auto st = idx.update(next);
    check(st.dirty_pixels == 2, "hash collision must NEVER hide pixel modifications");
    check(st.dirty_tiles == 2);
    check(idx.verify());
    check(idx.pixels() == next.pixels);
    prove(idx.emit_canonical_rows(), next);
}

void test_sparse_distant_4k_updates_avoid_full_canvas_mask() {
    // Two 1x1 edits at (0,0) and (4095,4095) on a 4096x4096 canvas:
    // Must touch ONLY 2 tiles and allocate ONLY 2 local 64x64 tile bitmaps (8 KiB, NOT 16 MiB!).
    const int W = 4096, H = 4096;
    Image im{W, H, Pixels(size_t(W) * size_t(H), 0xff334455u)};
    // Build compact box-style SVG with 1 single span covering whole 4096x4096 canvas!
    string one_box = "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"4096\" height=\"4096\" "
                     "viewBox=\"0 0 4096 4096\"><g shape-rendering=\"crispEdges\">"
                     "<path fill=\"#345\" d=\"M0 0h4096v4096h-4096z\"/></g></svg>";
    SpanIndex idx;
    check(SpanIndex::parse_standalone(one_box, idx, 64));
    check(idx.span_count() == 1);

    im.pixels[0] = 0xffff0000u;
    im.pixels[size_t(H - 1) * size_t(W) + size_t(W - 1)] = 0xff00ff00u;
    auto st = idx.update_regions(im, {{0, 0, 1, 1}, {W - 1, H - 1, 1, 1}});
    check(st.dirty_pixels == 2, "expected exactly 2 dirty pixels");
    check(st.dirty_tiles == 2, "expected exactly 2 dirty tiles, not full bbox");
    check(st.dirty_bitmap_bytes == 2u * 64u * 64u, "dirty bitmap should be strictly 2 local tiles");
    check(idx.verify());
    check(idx.pixels() == im.pixels);
}

void test_anti_fragmentation_column_box_merge_and_canonical_determinism() {
    // Mixed column & box input: alternating edits and painting back to base must keep
    // dead slots bounded (<= 20%) and produce byte-identical canonical SVG!
    Image base{80, 64, Pixels(80 * 64, 0xff224466u)};
    for (int y = 0; y < 64; ++y)
        for (int x = 0; x < 40; ++x)
            base.pixels[size_t(y) * 80 + size_t(x)] = 0xff886644u;
    string col_svg = header(base) + paths(base, Layout::columns) + "</svg>";
    string fresh_rows = header(base) + paths(base, Layout::rows) + "</svg>";

    SpanIndex idx;
    check(SpanIndex::parse_standalone(col_svg, idx, 16));
    check(idx.emit_canonical_rows() == fresh_rows);

    Image cur = base;
    for (int step = 0; step < 30; ++step) {
        Color c = (step % 2 == 0) ? (0xff000000u | unsigned((step * 37) & 255) << 16 | 0x4488u)
                                  : 0xff886644u;
        for (int y = 12; y < 28; ++y)
            for (int x = 10; x < 26; ++x)
                cur.pixels[size_t(y) * 80 + size_t(x)] = c;
        auto st = idx.update_regions(cur, {{10, 12, 16, 16}});
        check(idx.verify());
        check(idx.dead_slot_ratio() <= 0.25, "dead slot ratio grew unbounded");
    }
    // Paint back to exact base image -> canonical row output MUST be byte-identical to fresh_rows!
    idx.update(base);
    check(idx.emit_canonical_rows() == fresh_rows);
    string layout_name;
    string geom_canon = idx.emit_canonical_from_geometry(&layout_name);
    prove(geom_canon, base);
    check(!layout_name.empty());
}

void test_live_layouts_match_independent_export() {
    mt19937 rng(19009);
    const Color palette[] = {0, 0xff1b52d9u, 0x70449933u, 0xff334455u, 0xff001122u};
    for (int trial = 0; trial < 40; ++trial) {
        int w = 1 + int(rng() % 54), h = 1 + int(rng() % 40);
        Image im{w, h, Pixels(size_t(w) * h)};
        for (int y = 0; y < h; ++y)
            for (int x = 0; x < w; ++x) {
                auto id = trial % 3 == 0 ? x / 3 : trial % 3 == 1 ? y / 2 : int(rng() % 5);
                im.pixels[y * w + x] = palette[id % 5];
            }
        SpanIndex index = SpanIndex::from_image(im, 16);
        for (int step = 0; step < 3; ++step) {
            int x = int(rng() % w), y = int(rng() % h);
            im.pixels[y * w + x] = palette[step + 1];
            index.update_regions(im, {{x, y, 1, 1}});
            for (bool compressed : {false, true}) {
                Options opt;
                opt.mode = Mode::single_cover;
                opt.jobs = 1;
                opt.compressed = compressed;
                auto expected = convert(im, opt);
                ScopedEnv disable("PW_FAULT_DISABLE_PNG_REENCODER", "1");
                auto xml = index.emit_canonical_from_geometry(nullptr, compressed);
                check((compressed ? gzip(xml) : xml) == expected.data,
                      "live layout differs from reference at trial " + to_string(trial));
            }
        }
    }
}

void test_fault_injection_isolation() {
    Image im{32, 32, Pixels(32 * 32, 0xff112233u)};
    string svg0 = header(im) + paths(im, Layout::rows) + "</svg>";

    // Disable from_image and PNG-to-SVG convert -> direct SpanIndex edit STILL SUCCEEDS!
    {
        ScopedEnv f1("PW_FAULT_DISABLE_FULL_INIT", "1");
        ScopedEnv f2("PW_FAULT_DISABLE_PNG_REENCODER", "1");
        SpanIndex idx;
        check(SpanIndex::parse_standalone(svg0, idx, 16));
        im.pixels[5 * 32 + 5] = 0xffaabbccu;
        auto st = idx.update_regions(im, {{5, 5, 1, 1}});
        check(st.dirty_pixels == 1);
        string svg1 = idx.emit_canonical_rows();
        prove(svg1, im);

        bool threw_init = false;
        try {
            (void)SpanIndex::from_image(im, 16);
        } catch (const FaultInjected &) {
            threw_init = true;
        }
        check(threw_init, "PW_FAULT_DISABLE_FULL_INIT must block from_image");
    }

    // Break geometry writer -> non-empty SpanIndex update MUST throw FaultInjected!
    {
        ScopedEnv f3("PW_FAULT_BREAK_GEOMETRY_WRITER", "1");
        SpanIndex idx;
        check(SpanIndex::parse_standalone(svg0, idx, 16));
        Image im2 = im;
        im2.pixels[0] = 0xff998877u;
        bool threw_writer = false;
        try {
            (void)idx.update_regions(im2, {{0, 0, 1, 1}});
        } catch (const FaultInjected &) {
            threw_writer = true;
        }
        check(threw_writer, "PW_FAULT_BREAK_GEOMETRY_WRITER must abort non-empty edit");
    }
}

void test_boundary_dimensions_and_all_256_alphas() {
    // 1x1 canvas
    Image one{1, 1, {0xffaabbccu}};
    SpanIndex i1 = SpanIndex::from_image(one, 8);
    check(i1.verify());
    prove(i1.emit_canonical_rows(), one);

    // 256 alpha levels (0..255) in a 256x2 strip
    Image astrip{256, 2, Pixels(512, 0)};
    for (int a = 0; a < 256; ++a) {
        astrip.pixels[size_t(a)] = (unsigned(a) << 24) | 0x33aa55u;
        astrip.pixels[256 + size_t(a)] = (unsigned(a) << 24) | 0xdd4422u;
    }
    string asvg = header(astrip) + paths(astrip, Layout::rows) + "</svg>";
    SpanIndex ia;
    check(SpanIndex::parse_standalone(asvg, ia, 16));
    check(ia.verify());
    Image anorm = astrip;
    anorm.pixels[0] = 0;
    anorm.pixels[256] = 0;
    check(ia.pixels() == anorm.pixels);
    prove(ia.emit_canonical_rows(), anorm);

    // 1x32767 extreme strip dimension
    Image tall{1, 32767, Pixels(32767, 0xff446688u)};
    tall.pixels[16384] = 0xffff2211u;
    SpanIndex itall = SpanIndex::from_image(tall, 64);
    check(itall.verify());
    tall.pixels[16384] = 0xff00cc44u;
    auto st = itall.update_regions(tall, {{0, 16384, 1, 1}});
    check(st.dirty_pixels == 1 && st.dirty_tiles == 1 && itall.verify());
    prove(itall.emit_canonical_rows(), tall);
}

} // namespace

int main() try {
    test_black_red_ten_cell_and_delete_red_proof();
    test_hash_collision_cannot_skip_edits();
    test_sparse_distant_4k_updates_avoid_full_canvas_mask();
    test_anti_fragmentation_column_box_merge_and_canonical_determinism();
    test_live_layouts_match_independent_export();
    test_fault_injection_isolation();
    test_boundary_dimensions_and_all_256_alphas();
    cout << "direct_span: all G03 Class A direct-geometry, hash-collision, 4K sparse, "
            "anti-fragmentation, and fault-injection tests passed\n";
    return 0;
} catch (const exception &e) {
    cerr << e.what() << '\n';
    return 1;
}
