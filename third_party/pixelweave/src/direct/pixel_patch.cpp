#include "pixel_patch.hpp"
#include <algorithm>
#include <array>
#include <cmath>
#include <stdexcept>
#include <string>
#include <string_view>

namespace pw::direct {
namespace {

using namespace std;

constexpr size_t kMaxSparsePixels = 65536;
constexpr size_t kMaxPatchPixels = 1048576; // 1024x1024 max per single compact patch

int b64_val(unsigned char c) {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '+') return 62;
    if (c == '/') return 63;
    return -1;
}

string decode_base64(string_view in) {
    string out;
    out.reserve((in.size() * 3) / 4);
    int val = 0, valb = -8;
    for (unsigned char c : in) {
        if (c == ' ' || c == '\n' || c == '\r' || c == '\t') continue;
        if (c == '=') break;
        int d = b64_val(c);
        if (d < 0)
            throw invalid_argument("pixel_patch: invalid base64 character");
        val = (val << 6) + d;
        valb += 6;
        if (valb >= 0) {
            out.push_back(char((val >> valb) & 0xFF));
            valb -= 8;
        }
    }
    return out;
}

uint16_t u8_to_u16(int v) {
    return uint16_t(clamp(v, 0, 255) * 257);
}

inline uint16_t byte_sample(uint16_t v) {
    return uint16_t(((unsigned(v) + 128u) / 257u) * 257u);
}

inline float srgb8_to_linear_f(uint8_t v) {
    double s = double(v) / 255.0;
    return float(s <= 0.04045 ? s / 12.92 : pow((s + 0.055) / 1.055, 2.4));
}

void write_one_pixel(studio::Raster &target, const vector<uint8_t> &write_mask, int x, int y,
                     uint8_t r8, uint8_t g8, uint8_t b8, uint8_t a8, bool has_alpha,
                     const string &blend, double opacity, bool lock_alpha,
                     PixelPatchStats &stats) {
    stats.requested++;
    if (x < 0 || y < 0 || x >= target.w || y >= target.h) {
        stats.clipped++;
        return;
    }
    const size_t idx = size_t(y) * size_t(target.w) + size_t(x);
    if (idx >= write_mask.size() || !write_mask[idx]) {
        stats.clipped++;
        return;
    }
    auto &dst = target.data[idx];
    const auto prev = dst;

    const uint16_t sr = u8_to_u16(r8);
    const uint16_t sg = u8_to_u16(g8);
    const uint16_t sb = u8_to_u16(b8);
    const uint16_t sa = has_alpha ? u8_to_u16(a8) : 65535u;

    // Fast bit-exact path for full-opacity replace into sRGB raster.
    if (blend == "replace" && opacity >= 0.999999 && !target.linear) {
        dst[0] = sr;
        dst[1] = sg;
        dst[2] = sb;
        if (!lock_alpha)
            dst[3] = sa;
    } else {
        // Physically-accurate premultiplied linear-light compositing (consistent across 8-bit sRGB
        // and 16-bit linear rasters).
        const float lr = srgb8_to_linear_f(r8);
        const float lg = srgb8_to_linear_f(g8);
        const float lb = srgb8_to_linear_f(b8);
        const float sa_f = has_alpha ? (float(a8) / 255.0f) : 1.0f;
        const float t = float(clamp(opacity, 0.0, 1.0));
        const studio::Pixel dst_p = target.pixel(x, y);
        studio::Pixel out_p{};

        if (blend == "replace") {
            const float out_a = lock_alpha ? dst_p.a : (dst_p.a * (1.0f - t) + sa_f * t);
            if (out_a > 1e-7f) {
                const float dr = dst_p.a > 1e-6f ? (dst_p.r / dst_p.a) : 0.0f;
                const float dg = dst_p.a > 1e-6f ? (dst_p.g / dst_p.a) : 0.0f;
                const float db = dst_p.a > 1e-6f ? (dst_p.b / dst_p.a) : 0.0f;
                const float r = dr * (1.0f - t) + lr * t;
                const float g = dg * (1.0f - t) + lg * t;
                const float b = db * (1.0f - t) + lb * t;
                out_p = {r * out_a, g * out_a, b * out_a, out_a};
            }
        } else {
            // Premultiplied linear Porter-Duff source-over
            const float src_a = sa_f * t;
            const float inv = 1.0f - src_a;
            const float out_a = src_a + dst_p.a * inv;
            if (out_a > 1e-7f) {
                float pr = lr * src_a + dst_p.r * inv;
                float pg = lg * src_a + dst_p.g * inv;
                float pb = lb * src_a + dst_p.b * inv;
                if (lock_alpha) {
                    const float scale = dst_p.a / out_a;
                    out_p = {pr * scale, pg * scale, pb * scale, dst_p.a};
                } else {
                    out_p = {pr, pg, pb, out_a};
                }
            }
        }
        studio::Sample encoded = studio::encode(out_p, target.linear);
        if (target.depth == 8) {
            for (int c = 0; c < 4; ++c)
                encoded[c] = byte_sample(encoded[c]);
        }
        if (lock_alpha)
            encoded[3] = prev[3];
        dst = encoded;
    }

    stats.written++;
    if (dst != prev)
        stats.changed++;
}

} // namespace

void validate_pixel_patch_guide(const studio::J &g) {
    if (!g.is_object())
        throw invalid_argument("pixel_patch guide must be a JSON object");
    for (auto it = g.begin(); it != g.end(); ++it) {
        const string &k = it.key();
        if (k != "pixels" && k != "rect" && k != "rgba8" && k != "rgb8" &&
            k != "blend" && k != "opacity" && k != "lockAlpha")
            throw invalid_argument("unknown field in pixel_patch guide: " + k);
    }
    const bool has_pixels = g.contains("pixels");
    const bool has_rect = g.contains("rect");
    if (!has_pixels && !has_rect)
        throw invalid_argument("pixel_patch guide requires pixels[] or rect + rgba8/rgb8");
    if (g.contains("blend")) {
        if (!g.at("blend").is_string() ||
            (g.at("blend") != "replace" && g.at("blend") != "over"))
            throw invalid_argument("pixel_patch blend must be replace or over");
    }
    if (g.contains("opacity")) {
        if (!g.at("opacity").is_number() || g.at("opacity").get<double>() < 0.0 ||
            g.at("opacity").get<double>() > 1.0)
            throw invalid_argument("pixel_patch opacity must be in [0, 1]");
    }
    if (g.contains("lockAlpha") && !g.at("lockAlpha").is_boolean())
        throw invalid_argument("pixel_patch lockAlpha must be boolean");
    if (has_pixels) {
        if (!g.at("pixels").is_array() || g.at("pixels").size() > kMaxSparsePixels)
            throw invalid_argument("pixel_patch pixels must be an array of at most 65536 entries");
        for (const auto &e : g.at("pixels")) {
            if (!e.is_object() || !e.contains("x") || !e.contains("y") ||
                !e.at("x").is_number_integer() || !e.at("y").is_number_integer())
                throw invalid_argument("pixel_patch pixels entry requires integer x and y");
            const bool has_rgba = e.contains("rgba");
            const bool has_rgb = e.contains("rgb");
            if (has_rgba == has_rgb)
                throw invalid_argument("pixel_patch pixels entry requires exactly one of rgba or rgb");
            const auto &c = has_rgba ? e.at("rgba") : e.at("rgb");
            const size_t n = has_rgba ? 4 : 3;
            if (!c.is_array() || c.size() != n)
                throw invalid_argument("pixel_patch color array length mismatch");
            for (const auto &ch : c)
                if (!ch.is_number_integer() || ch.get<int>() < 0 || ch.get<int>() > 255)
                    throw invalid_argument("pixel_patch color channel must be integer in 0..255");
        }
    }
    if (has_rect) {
        const auto &r = g.at("rect");
        if (!r.is_array() || r.size() != 4)
            throw invalid_argument("pixel_patch rect must be [x, y, w, h]");
        for (const auto &v : r)
            if (!v.is_number_integer())
                throw invalid_argument("pixel_patch rect entries must be integers");
        const int64_t rw = r[2].get<int64_t>(), rh = r[3].get<int64_t>();
        if (rw <= 0 || rh <= 0 || uint64_t(rw) * uint64_t(rh) > kMaxPatchPixels)
            throw invalid_argument("pixel_patch rect dimensions invalid or > 1048576 pixels");
        const bool has_rgba8 = g.contains("rgba8");
        const bool has_rgb8 = g.contains("rgb8");
        if (has_rgba8 == has_rgb8)
            throw invalid_argument("pixel_patch rect requires exactly one of rgba8 or rgb8");
        const auto &b64 = has_rgba8 ? g.at("rgba8") : g.at("rgb8");
        if (!b64.is_string())
            throw invalid_argument("pixel_patch rgba8/rgb8 must be a base64 string");
    }
}

PixelPatchStats apply_pixel_patch(studio::Raster &target, const vector<uint8_t> &write_mask,
                                  const studio::J &g, bool lock_alpha) {
    validate_pixel_patch_guide(g);
    const string blend = g.value("blend", string("replace"));
    const double opacity = g.value("opacity", 1.0);
    PixelPatchStats stats;

    if (g.contains("rect")) {
        const auto &r = g.at("rect");
        const int rx = r[0].get<int>(), ry = r[1].get<int>();
        const int rw = r[2].get<int>(), rh = r[3].get<int>();
        const bool is_rgba = g.contains("rgba8");
        const size_t stride = is_rgba ? 4 : 3;
        const string raw = decode_base64(g.at(is_rgba ? "rgba8" : "rgb8").get_ref<const string &>());
        const size_t expected = size_t(rw) * size_t(rh) * stride;
        if (raw.size() != expected)
            throw invalid_argument("pixel_patch decoded buffer size does not match rect dimensions");
        for (int dy = 0; dy < rh; ++dy) {
            for (int dx = 0; dx < rw; ++dx) {
                const size_t off = (size_t(dy) * size_t(rw) + size_t(dx)) * stride;
                const uint8_t r8 = uint8_t(raw[off]);
                const uint8_t g8 = uint8_t(raw[off + 1]);
                const uint8_t b8 = uint8_t(raw[off + 2]);
                const uint8_t a8 = is_rgba ? uint8_t(raw[off + 3]) : 255u;
                write_one_pixel(target, write_mask, rx + dx, ry + dy, r8, g8, b8, a8, is_rgba,
                                blend, opacity, lock_alpha, stats);
            }
        }
    }

    if (g.contains("pixels")) {
        for (const auto &e : g.at("pixels")) {
            const int x = e.at("x").get<int>();
            const int y = e.at("y").get<int>();
            const bool is_rgba = e.contains("rgba");
            const auto &c = is_rgba ? e.at("rgba") : e.at("rgb");
            const uint8_t r8 = uint8_t(c[0].get<int>());
            const uint8_t g8 = uint8_t(c[1].get<int>());
            const uint8_t b8 = uint8_t(c[2].get<int>());
            const uint8_t a8 = is_rgba ? uint8_t(c[3].get<int>()) : 255u;
            write_one_pixel(target, write_mask, x, y, r8, g8, b8, a8, is_rgba,
                            blend, opacity, lock_alpha, stats);
        }
    }

    return stats;
}

} // namespace pw::direct
