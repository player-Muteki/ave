#include "deflate.hpp"
#include "studio/runtime.hpp"
#include "weave.hpp"
#include <algorithm>
#include <cctype>
#include <charconv>
#include <cmath>
#include <cstdio>
#include <fstream>
#include <librsvg/rsvg.h>
#include <memory>
#include <png.h>
#include <stdexcept>
#include <zlib.h>
namespace pw {
using namespace std;
Image read_png(const filesystem::path &path) {
    png_image png{};
    png.version = PNG_IMAGE_VERSION;
    unique_ptr<png_image, decltype(&png_image_free)> guard(&png, png_image_free);
#ifdef _WIN32
    unique_ptr<FILE, decltype(&fclose)> file(_wfopen(path.c_str(), L"rb"), fclose);
    if (!file)
        throw runtime_error("could not open PNG");
    if (!png_image_begin_read_from_stdio(&png, file.get()))
#else
    if (!png_image_begin_read_from_file(&png, path.c_str()))
#endif
        throw runtime_error("PNG: " + string(png.message));
    // Keep Cairo dimensions and all intermediate offsets bounded.
    if (png.width > 32767 || png.height > 32767 || uint64_t(png.width) * png.height > 16777216)
        throw runtime_error("PNG exceeds 32767 per side or 16,777,216 pixels");
    png.format = PNG_FORMAT_RGBA;
    Image im{int(png.width), int(png.height), Pixels(png.width * png.height)};
    if (!png_image_finish_read(&png, nullptr, im.pixels.data(), 0, nullptr))
        throw runtime_error("PNG: " + string(png.message));
    for (auto &p : im.pixels) {
        auto b = reinterpret_cast<unsigned char *>(&p);
        p = (Color(b[3]) << 24) | (b[0] << 16) | (b[1] << 8) | b[2];
    }
    return im;
}
Image read_image(const filesystem::path &path) {
    string ext = path.extension().string();
    for (char &c : ext)
        c = char(tolower(static_cast<unsigned char>(c)));
    bool is_jpeg = (ext == ".jpg" || ext == ".jpeg");
    if (!is_jpeg) {
        ifstream fp(path, ios::binary);
        char magic[2]{};
        if (fp.read(magic, 2) && static_cast<unsigned char>(magic[0]) == 0xFF &&
            static_cast<unsigned char>(magic[1]) == 0xD8)
            is_jpeg = true;
    }
    if (is_jpeg) {
        string raw = studio::read_file(path, 256u << 20);
        auto r = studio::decode_jpeg(raw);
        Image im{r.w, r.h, Pixels(r.data.size())};
        for (size_t i = 0; i < r.data.size(); ++i) {
            const auto &s = r.data[i];
            unsigned r8 = (unsigned(s[0]) + 128u) / 257u;
            unsigned g8 = (unsigned(s[1]) + 128u) / 257u;
            unsigned b8 = (unsigned(s[2]) + 128u) / 257u;
            unsigned a8 = (unsigned(s[3]) + 128u) / 257u;
            im.pixels[i] = (a8 << 24) | (r8 << 16) | (g8 << 8) | b8;
        }
        return im;
    }
    return read_png(path);
}
Color premultiply(Color p) {
    unsigned a = p >> 24;
    if (a == 255)
        return p;
    Color out = a << 24;
    for (int k : {0, 8, 16})
        out |= ((((p >> k) & 255) * a + 127) / 255) << k;
    return out;
}
int difference(Color a, Color b) {
    int d = 0;
    for (int k : {0, 8, 16, 24})
        d = max(d, abs(int((a >> k) & 255) - int((b >> k) & 255)));
    return d;
}
Error compare(const Image &im, const Pixels &pixels) {
    if (im.pixels.size() != pixels.size())
        throw runtime_error("size mismatch");
    Error e;
    uint64_t sum = 0;
    for (size_t i = 0; i < pixels.size(); ++i) {
        Color ref = premultiply(im.pixels[i]);
        int d = difference(ref, pixels[i]);
        e.changed += d != 0;
        e.maximum = max(e.maximum, d);
        for (int k : {0, 8, 16, 24}) {
            int delta = int((ref >> k) & 255) - int((pixels[i] >> k) & 255);
            sum += delta * delta;
        }
    }
    e.rmse = sqrt(double(sum) / (4 * pixels.size()));
    return e;
}
Pixels render(const string &svg, int w, int h) {
    return render_region(svg, w, h, 0, 0, w, h);
}
Pixels render_region(const string &svg, int canvas_w, int canvas_h, int x, int y, int w, int h) {
    GError *err = nullptr;
    auto fail = [&]() {
        string why = err ? err->message : "unknown rendering failure";
        g_clear_error(&err);
        throw runtime_error("librsvg: " + why);
    };
    unique_ptr<RsvgHandle, decltype(&g_object_unref)> doc(
        rsvg_handle_new_from_data(reinterpret_cast<const guint8 *>(svg.data()), svg.size(), &err),
        g_object_unref);
    if (!doc)
        fail();
    Pixels pixels(size_t(w) * size_t(h));
    unique_ptr<cairo_surface_t, decltype(&cairo_surface_destroy)> surface(
        cairo_image_surface_create_for_data(reinterpret_cast<unsigned char *>(pixels.data()),
                                            CAIRO_FORMAT_ARGB32, w, h, w * 4),
        cairo_surface_destroy);
    unique_ptr<cairo_t, decltype(&cairo_destroy)> ctx(cairo_create(surface.get()), cairo_destroy);
    RsvgRectangle rect{-double(x), -double(y), double(canvas_w), double(canvas_h)};
    if (!rsvg_handle_render_document(doc.get(), ctx.get(), &rect, &err))
        fail();
    cairo_surface_flush(surface.get());
    if (cairo_status(ctx.get()) != CAIRO_STATUS_SUCCESS)
        throw runtime_error(cairo_status_to_string(cairo_status(ctx.get())));
    return pixels;
}
string color(Color p) {
    string s = "#000000";
    for (int i = 6; i > 0; --i, p >>= 4)
        s[i] = "0123456789abcdef"[p & 15];
    if (s[1] == s[2] && s[3] == s[4] && s[5] == s[6])
        return string{'#', s[1], s[3], s[5]};
    return s;
}
string opacity(unsigned alpha) {
    // Inkscape 1.4.3 rounds opacity .99608 to opaque. Both reference
    // renderers map .9945 to the intended 8-bit value 254.
    return number(alpha == 254 ? .9945 : alpha / 255.);
}
string number(double x) {
    char buf[64];
    auto [end, ec] = to_chars(buf, buf + sizeof(buf), x, chars_format::fixed, 5);
    if (ec != errc{})
        throw runtime_error("invalid coordinate");
    while (end > buf && end[-1] == '0')
        --end;
    if (end > buf && end[-1] == '.')
        --end;
    return string(buf, end);
}
string header(const Image &im) {
    auto w = to_string(im.w), h = to_string(im.h);
    return "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"" + w + "\" height=\"" + h +
           "\" viewBox=\"0 0 " + w + " " + h + "\">";
}
string gzip(const string &input) {
    if (input.size() > 1000000000)
        throw runtime_error("SVG too large for compression");
#ifdef PW_DEFLATE
    unique_ptr<libdeflate_compressor, decltype(&libdeflate_free_compressor)> c(
        libdeflate_alloc_compressor(12), libdeflate_free_compressor);
    if (!c)
        throw bad_alloc();
    string out(libdeflate_gzip_compress_bound(c.get(), input.size()), '\0');
    auto n = libdeflate_gzip_compress(c.get(), input.data(), input.size(), out.data(), out.size());
    if (!n)
        throw runtime_error("libdeflate failed");
    out.resize(n);
#else
    z_stream z{};
    if (deflateInit2(&z, 9, Z_DEFLATED, 31, 8, Z_DEFAULT_STRATEGY) != Z_OK)
        throw runtime_error("cannot initialize gzip");
    unique_ptr<z_stream, decltype(&deflateEnd)> guard(&z, deflateEnd);
    string out(deflateBound(&z, input.size()), '\0');
    z.next_in = (Bytef *)input.data();
    z.avail_in = input.size();
    z.next_out = (Bytef *)out.data();
    z.avail_out = out.size();
    if (deflate(&z, Z_FINISH) != Z_STREAM_END)
        throw runtime_error("gzip failed");
    out.resize(z.total_out);
#endif
    return out;
}
} // namespace pw
