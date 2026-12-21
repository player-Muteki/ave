#include "cli_path.hpp"
#include "delivery/delivery.hpp"
#include "direct/command.hpp"
#include "weave.hpp"
#include <charconv>
#include <cmath>
#include <iostream>
#include <stdexcept>
#include <string_view>
#include <vector>

namespace {
using namespace std;
constexpr auto usage = "pixelweave " PW_VERSION R"( | Unified native pixel & vector SVG editor
Usage:
  pixelweave convert [options] INPUT.png|jpg OUTPUT.svg[z]
  pixelweave render INPUT.svg[z] OUTPUT.png [--force]
  pixelweave edit REQUEST.json [--root DIR] [--deliver FILE] [--deliver-dir DIR] [--preview-dir DIR] [--max-bytes N]
  pixelweave serve --stdio --root DIR [--protocol mcp|rpc|direct-edit] [--host-policy-auto]
  pixelweave import|migrate SOURCE --project DIR [--name NAME] [--allow-derived]
  pixelweave mask PNG --project DIR --name NAME
  pixelweave guide GUIDE.json --project DIR --name NAME
  pixelweave authorize --project DIR --prepared ID --candidate ID --decision-ref ID --reason TEXT
  pixelweave deliver-bundle --project DIR --output DIR [--revision REV] [--compress]
  pixelweave show|history|observe|audit|undo|redo|branch|checkout|restore|pack|unpack|gc --project DIR ...

PNG conversion options (also accepted directly as `pixelweave [options] INPUT.png OUTPUT.svg[z]`):
  --mode exact|gradient|trace    default: exact (native-size verification)
  --order color|bands            exact SVG emission order (default: color; bands=128px progressive)
  --tolerance N                  gradient: max channel error 0..255 (default 8)
  --tile N                       gradient: minimum split scale 2..1024 (default 16)
  --colors N                     trace: palette limit 2..256 (default 32)
  --simplify X                   trace: contour tolerance 0..64 (default 1)
  --jobs N                       SVGZ compression workers 1..6 (default: auto)
  --fast                         reduce candidate search
  --force                        replace existing output atomically
  --verbose                      show candidate sizes and error checks
  --help, --version              show help or version
)";

template <class T> T parse(string_view s, T lo, T hi) {
    T value{};
    auto [end, ec] = from_chars(s.data(), s.data() + s.size(), value);
    if (ec != errc{} || end != s.data() + s.size() || !isfinite(value) || value < lo || value > hi)
        throw invalid_argument("out of range or invalid number: " + string(s));
    return value;
}

bool is_flat_direct_subcommand(string_view v) {
    return v == "import" || v == "migrate" || v == "mask" || v == "guide" ||
           v == "authorize" || v == "show" || v == "history" || v == "observe" || v == "audit" ||
           v == "undo" || v == "redo" || v == "branch" || v == "checkout" || v == "restore" ||
           v == "pack" || v == "unpack" || v == "gc" || v == "deliver-bundle";
}
} // namespace

#ifdef _WIN32
int wmain(int argc, wchar_t **wide) try {
    std::vector<std::string> utf8;
    std::vector<char *> pointers;
    utf8.reserve(argc);
    for (int i = 0; i < argc; ++i) {
        auto value = std::filesystem::path(wide[i]).u8string();
        utf8.emplace_back(value.begin(), value.end());
        pointers.push_back(utf8.back().data());
    }
    pointers.push_back(nullptr);
    char **argv = pointers.data();
#else
int main(int argc, char **argv) try {
#endif
    using namespace std;
    namespace fs = filesystem;

    if (argc > 1) {
        string_view verb(argv[1]);
        if (verb == "--help" || verb == "-h") {
            cout << usage;
            return 0;
        }
        if (verb == "--version") {
            cout << "pixelweave " PW_VERSION "\n";
            return 0;
        }
        if (verb == "serve" || verb == "--stdio")
            return pw::direct::serve_cli(argc, argv);
        if (verb == "render")
            return pw::direct::render_cli(argc, argv);
        if (verb == "edit") {
            if (argc == 3 && (string_view(argv[2]) == "--help" || string_view(argv[2]) == "-h")) {
                cout << usage;
                return 0;
            }
            return pw::direct::edit_cli(argc, argv);
        }
        if (verb == "direct") {
            if (argc == 3 && (string_view(argv[2]) == "--help" || string_view(argv[2]) == "-h")) {
                cout << usage;
                return 0;
            }
            return pw::direct::direct_cli(argc, argv);
        }
        if (is_flat_direct_subcommand(verb)) {
            if (argc == 3 && (string_view(argv[2]) == "--help" || string_view(argv[2]) == "-h")) {
                cout << usage;
                return 0;
            }
            // Synthesize argv with "direct" prefix so flat CLI and `direct <subcmd>` share one path.
            char direct_lit[] = "direct";
            vector<char *> shifted;
            shifted.reserve(size_t(argc) + 2);
            shifted.push_back(argv[0]);
            shifted.push_back(direct_lit);
            for (int i = 1; i < argc; ++i)
                shifted.push_back(argv[i]);
            shifted.push_back(nullptr);
            return pw::direct::direct_cli(argc + 1, shifted.data());
        }
    }

    int start_idx = (argc > 1 && string_view(argv[1]) == "convert") ? 2 : 1;
    pw::Options opt;
    bool force = false, gradient = false, trace = false, spans = false, flags = true;
    vector<fs::path> files;
    for (int i = start_idx; i < argc; ++i) {
        string_view a = argv[i];
        auto arg = [&]() -> string_view {
            if (++i == argc)
                throw invalid_argument("missing value for " + string(a));
            return argv[i];
        };
        if (!flags || !a.starts_with('-'))
            files.push_back(pw::argument_path(a));
        else if (a == "--")
            flags = false;
        else if (a == "--help" || a == "-h") {
            cout << usage;
            return 0;
        } else if (a == "--version") {
            cout << "pixelweave " PW_VERSION "\n";
            return 0;
        } else if (a == "-o" || a == "--output")
            files.push_back(pw::argument_path(arg()));
        else if (a == "--force")
            force = true;
        else if (a == "--fast")
            opt.fast = true;
        else if (a == "--verbose")
            opt.verbose = true;
        else if (a == "--order") {
            auto ord = arg();
            if (ord == "color")
                opt.order = pw::Order::color;
            else if (ord == "bands")
                opt.order = pw::Order::bands;
            else
                throw invalid_argument("unknown order (expected color or bands): " + string(ord));
        } else if (a == "--jobs")
            opt.jobs = parse(arg(), 1u, 6u);
        else if (a == "--mode") {
            auto m = arg();
            if (m == "gradient")
                opt.mode = pw::Mode::gradient;
            else if (m == "trace")
                opt.mode = pw::Mode::trace;
            else if (m == "exact")
                opt.mode = pw::Mode::exact;
            else if (m == "spans" || m == "flat-exact") {
                opt.mode = pw::Mode::exact;
                spans = true;
            } else
                throw invalid_argument("unknown mode: " + string(m));
        } else if (a == "--colors") {
            trace = true;
            opt.palette = parse(arg(), 2, 256);
        } else if (a == "--simplify") {
            trace = true;
            opt.simplify = parse(arg(), 0., 64.);
        } else if (a == "--tolerance") {
            gradient = true;
            opt.tolerance = parse(arg(), 0, 255);
        } else if (a == "--tile") {
            gradient = true;
            opt.tile = parse(arg(), 2, 1024);
        } else
            throw invalid_argument("unknown option: " + string(a));
    }
    if (files.size() != 2)
        throw invalid_argument("expected input and output paths");
    if ((gradient && opt.mode != pw::Mode::gradient) || (trace && opt.mode != pw::Mode::trace))
        throw invalid_argument("options do not match mode");
    auto ext = files[1].extension();
    opt.compressed = ext == ".svgz";
    if (!opt.compressed && ext != ".svg")
        throw invalid_argument("expected .svg or .svgz output");
    auto destination = pw::leaf_status(files[1]);
    if (fs::exists(destination)) {
        if (!fs::is_regular_file(destination))
            throw invalid_argument("destination must be a regular file");
        if (fs::equivalent(files[0], files[1]))
            throw invalid_argument("same input and output");
        if (!force)
            throw invalid_argument("destination exists, use --force to replace");
    }
    if (!fs::is_regular_file(files[0]))
        throw runtime_error("input must be a regular PNG or JPEG file");
    if (spans) {
        auto raw = pw::studio::read_file(files[0], pw::delivery::byte_limit);
        const bool is_jpeg = raw.size() >= 2 && static_cast<unsigned char>(raw[0]) == 0xFF &&
                             static_cast<unsigned char>(raw[1]) == 0xD8;
        auto raster = pw::delivery::decode(std::move(raw), is_jpeg ? "jpeg" : "png");
        auto art = pw::delivery::build(raster, opt.compressed ? "svgz" : "svg", "srgb8-exact",
                                       nullptr, pw::delivery::byte_limit, opt.order);
        pw::save(files[1], art.bytes, force);
        cout << "width=" << raster.w << " height=" << raster.h << " method=flat-exact"
             << " bytes=" << art.bytes.size()
             << " svg_bytes=" << art.audit.value("xmlBytes", art.bytes.size())
             << " max_error=0 changed=0 rmse=0\n";
        return 0;
    }
    auto im = pw::read_image(files[0]);
    auto result = pw::convert(im, opt);
    pw::save(files[1], result.data, force);
    cout << "width=" << im.w << " height=" << im.h << " method=" << result.method
         << " bytes=" << result.data.size() << " svg_bytes=" << result.svg_size
         << " max_error=" << result.error.maximum << " changed=" << result.error.changed
         << " rmse=" << result.error.rmse << '\n';
    return 0;
} catch (const std::invalid_argument &e) {
    std::cerr << "pixelweave: " << e.what() << " (see --help)\n";
    return 2;
} catch (const std::exception &e) {
    std::cerr << "pixelweave: " << e.what() << '\n';
    return 1;
}
