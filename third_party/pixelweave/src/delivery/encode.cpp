#include "delivery.hpp"
#include "edit.hpp"
#include "workspace/portable.hpp"
#include <cctype>
#include <cmath>

namespace pw::delivery {
using namespace std;
using studio::require;
namespace {
using studio::Sample;
uint16_t byte_sample(uint16_t value) { return uint16_t(((unsigned(value) + 128) / 257) * 257); }
uint16_t to_srgb(uint16_t value) {
    double v = value / 65535.;
    v = v <= .0031308 ? v * 12.92 : 1.055 * pow(v, 1. / 2.4) - .055;
    return uint16_t(lround(v * 255) * 257);
}
uint16_t to_linear(uint16_t value) {
    double v = value / 65535.;
    v = v <= .04045 ? v / 12.92 : pow((v + .055) / 1.055, 2.4);
    return uint16_t(lround(v * 65535));
}
Raster srgb8(const Raster &source, bool derived, size_t &changed) {
    Raster out{source.w, source.h, 8, false, source.data};
    for (size_t i = 0; i < out.data.size(); ++i) {
        auto &s = out.data[i];
        Sample roundtrip{};
        for (int k = 0; k < 4; ++k) {
            bool transfer = source.linear && k < 3;
            s[k] = transfer ? to_srgb(s[k]) : byte_sample(s[k]);
            roundtrip[k] = transfer ? to_linear(s[k]) : s[k];
        }
        if (roundtrip != source.data[i]) {
            ++changed;
            if (!derived)
                throw Refusal("LOSSY_TARGET", "use native PNG or authorize srgb8-derived",
                              int(i % out.w), int(i / out.w));
        }
    }
    return out;
}
Image as_image(const Raster &im) {
    Image result{im.w, im.h, {}};
    result.pixels.reserve(im.data.size());
    for (auto s : im.data) {
        auto byte = [&](int k) { return unsigned(s[k]) / 257; };
        // Zero-alpha RGB must not affect grouping, ordering or public bytes.
        result.pixels.push_back(!s[3] ? 0
                                      : (byte(3) << 24 | byte(0) << 16 | byte(1) << 8 | byte(2)));
    }
    return result;
}
void check_png(const string &data, const Raster &expected) {
    Raster decoded;
    try {
        decoded = studio::decode_png(data);
    } catch (const exception &) {
        throw Refusal("NONCANONICAL_PNG", "invalid PNG");
    }
    if (decoded.w != expected.w || decoded.h != expected.h || decoded.linear != expected.linear ||
        decoded.depth != expected.depth || decoded.data != expected.data)
        throw Refusal("PIXEL_MISMATCH", "PNG samples, transfer function or precision changed");
}
Coverage check_svg(const string &data, bool compressed, const Image &image) {
    if (compressed != data.starts_with("\x1f\x8b"))
        throw Refusal("NONCANONICAL_SVG", "file extension and SVG container disagree");
    if (!compressed)
        return prove(data, image);
    try {
        return prove(unpack_svg(data), image);
    } catch (const invalid_argument &) {
        throw Refusal("NONCANONICAL_SVG", "invalid, oversized or trailing gzip data");
    }
}
} // namespace

string format_of(const fs::path &path) {
    string ext = path.extension().string();
    for (char &c : ext)
        c = char(tolower(static_cast<unsigned char>(c)));
    if (ext == ".png")
        return "png";
    if (ext == ".jpg" || ext == ".jpeg")
        return "jpeg";
    if (ext == ".svg")
        return "svg";
    if (ext == ".svgz")
        return "svgz";
    require(false, "expected .png, .jpg, .jpeg, .svg or .svgz");
    return {};
}
Raster decode(string bytes, const string &format) {
    if (format == "png")
        return studio::decode_png(bytes);
    if (format == "jpeg")
        return studio::decode_jpeg(bytes);
    require(format == "svg" || format == "svgz", "unknown source format");
    auto svg = workspace::Portable::split(unpack_svg(std::move(bytes)));
    auto raster = studio::render_svg(std::move(svg.xml));
    // Cairo has already quantized to premultiplied ARGB8. The studio renderer
    // expands the inverse to 16 bits. Choose a representable straight 8-bit
    // value for checkpoints, preserving the exact premultiplied sample.
    for (auto &sample : raster.data)
        for (int k = 0; k < 3; ++k)
            sample[k] = byte_sample(sample[k]);
    return raster;
}
Artifact build(const Raster &approved, const string &format, string precision,
               const string *candidate, size_t max_bytes, Order order) {
    bool png = format == "png";
    require(png || format == "svg" || format == "svgz", "unknown format");
    if (precision.empty())
        precision = png ? "native" : "srgb8-exact";
    require(precision == "srgb8-exact" || precision == "srgb8-derived" ||
                (precision == "native" && png),
            "invalid precision for this format");
    size_t changed = 0;
    Raster converted;
    if (precision != "native")
        converted = srgb8(approved, precision == "srgb8-derived", changed);
    const auto &target = precision == "native" ? approved : converted;
    Artifact result;
    J &audit = result.audit;
    audit = {{"format", format},
             {"precision", precision},
             {"width", target.w},
             {"height", target.h},
             {"sourceBitDepth", approved.depth},
             {"bitDepth", target.depth},
             {"transfer", target.linear ? "linear" : "srgb"},
             {"quantizedPixels", changed},
             {"history", "none"}};
    if (png) {
        result.bytes = studio::encode_png(target);
        check_png(candidate ? *candidate : result.bytes, target);
        if (candidate && *candidate != result.bytes)
            throw Refusal("NONCANONICAL_PNG", "unexpected PNG chunks or encoding");
        audit["layout"] = "rgba";
        audit["visiblePixels"] =
            count_if(target.data.begin(), target.data.end(), [](auto s) { return s[3] != 0; });
        audit["hiddenRgbPixels"] = count_if(target.data.begin(), target.data.end(),
                                            [](auto s) { return !s[3] && (s[0] || s[1] || s[2]); });
    } else {
        auto image = as_image(target);
        Options opt;
        opt.mode = Mode::single_cover;
        opt.compressed = format == "svgz";
        opt.order = order;
        Coverage c;
        if (candidate) {
            c = check_svg(*candidate, opt.compressed, image);
            if (c.banded_hint)
                opt.order = Order::bands;
        }
        // convert renders the winning document through librsvg/Cairo and
        // compares every premultiplied sample. External bytes must match it
        // exactly, including gzip framing, spelling and path ordering.
        Result selected;
        Order used_order = opt.order;
        try {
            selected = convert(image, opt);
            result.bytes = std::move(selected.data);
            if (candidate && *candidate != result.bytes) {
                if (!c.banded_hint && opt.order == Order::color && image.h > 128) {
                    Options bopt = opt;
                    bopt.order = Order::bands;
                    Result banded = convert(image, bopt);
                    if (*candidate != banded.data)
                        throw Refusal("NONCANONICAL_SVG", "unexpected encoding or container metadata");
                    selected = std::move(banded);
                    result.bytes = std::move(selected.data);
                    used_order = Order::bands;
                } else {
                    throw Refusal("NONCANONICAL_SVG", "unexpected encoding or container metadata");
                }
            }
        } catch (const Refusal &) {
            throw;
        } catch (const runtime_error &e) {
            throw Refusal(string_view(e.what()).starts_with("OUTPUT_LIMIT") ? "OUTPUT_LIMIT"
                                                                            : "RENDER_MISMATCH",
                          e.what());
        }
        if (!candidate)
            c = check_svg(result.bytes, opt.compressed, image);
        audit.update({{"layout", selected.method},
                      {"order", used_order == Order::bands ? "bands" : "color"},
                      {"xmlBytes", selected.svg_size},
                      {"paths", c.paths},
                      {"segments", c.segments},
                      {"groups", c.groups},
                      {"opacityGroups", c.alpha_groups},
                      {"visiblePixels", c.visible},
                      {"missingPixels", 0},
                      {"overdrawPixels", 0},
                      {"hiddenRgbPixels", 0},
                      {"reference", "premultiplied-rgba8"}});
    }
    if (result.bytes.size() > min(max_bytes, byte_limit))
        throw Refusal("OUTPUT_LIMIT", "encoded file exceeds output budget");
    audit.update({{"status", "passed"},
                  {"bytes", result.bytes.size()},
                  {"sha256", studio::hash(result.bytes)},
                  {"changedPixels", 0}});
    return result;
}
void publish(const fs::path &path, const Artifact &artifact) {
    save(path, artifact.bytes, false, [&](const fs::path &tmp) {
        if (studio::read_file(tmp, byte_limit) != artifact.bytes)
            throw Refusal("STALE_INPUT", "file changed after audit");
    });
}
} // namespace pw::delivery
