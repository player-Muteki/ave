#include "raster.hpp"
#include "deflate.hpp"
#include "edit.hpp"
#include "weave.hpp"
#include <bit>
#include <csetjmp>
#include <cstring>
#include <glib.h>
#include <memory>
#include <png.h>
#include <stdexcept>
#ifdef PW_JPEG
#include <jpeglib.h>
#elif defined(PW_TURBOJPEG_DLOPEN)
#include <dlfcn.h>
#endif

namespace pw::studio {
using namespace std;
namespace {
struct Buffer {
    const string *input = nullptr;
    size_t pos = 0;
    string output;
    vector<png_bytep> rows;
    Raster im;
};
void read_bytes(png_structp png, png_bytep dst, png_size_t n) {
    auto &b = *static_cast<Buffer *>(png_get_io_ptr(png));
    if (n > b.input->size() - b.pos)
        png_error(png, "truncated PNG");
    memcpy(dst, b.input->data() + b.pos, n);
    b.pos += n;
}
void write_bytes(png_structp png, png_bytep src, png_size_t n) {
    auto &b = *static_cast<Buffer *>(png_get_io_ptr(png));
    try {
        b.output.append(reinterpret_cast<const char *>(src), n);
        return;
    } catch (...) {
    }
    png_error(png, "PNG buffer exhausted");
}
// Keep the worker's stderr a single JSON result even for malformed PNGs.
void codec_error(png_structp png, png_const_charp) { png_longjmp(png, 1); }
void codec_warning(png_structp, png_const_charp) {}
struct Io {
    bool writing;
    png_structp p;
    png_infop info;
    explicit Io(bool write)
        : writing(write), p(write ? png_create_write_struct(PNG_LIBPNG_VER_STRING, nullptr,
                                                            codec_error, codec_warning)
                                  : png_create_read_struct(PNG_LIBPNG_VER_STRING, nullptr,
                                                           codec_error, codec_warning)),
          info(nullptr) {
        if (!p)
            throw bad_alloc();
        info = png_create_info_struct(p);
    }
    ~Io() {
        if (writing)
            png_destroy_write_struct(&p, &info);
        else
            png_destroy_read_struct(&p, &info, nullptr);
    }
};
// Only trivial locals cross libpng's setjmp. Vectors live in the caller.
void decode(Io &io, Buffer &b, bool mask) {
    png_structp p = io.p;
    png_infop info = io.info;
    if (!info)
        throw bad_alloc();
    if (setjmp(png_jmpbuf(p)))
        throw runtime_error("PNG decoding failed");
    png_set_user_limits(p, 32767, 32767);
    png_set_read_fn(p, &b, read_bytes);
    png_read_info(p, info);
    auto &im = b.im;
    im.w = png_get_image_width(p, info);
    im.h = png_get_image_height(p, info);
    if (int64_t(im.w) * im.h > 16777216)
        throw invalid_argument("image exceeds 16,777,216 pixels");
    int type = png_get_color_type(p, info);
    int depth = png_get_bit_depth(p, info);
    im.depth = depth == 16 ? 16 : 8;
    if (!mask) {
        if (png_get_valid(p, info, PNG_INFO_iCCP))
            throw invalid_argument("convert ICC image to sRGB before import");
        png_fixed_point gamma = 0;
        if (!png_get_valid(p, info, PNG_INFO_sRGB) && png_get_gAMA_fixed(p, info, &gamma)) {
            if (gamma == 100000)
                im.linear = true;
            else if (abs(int64_t(gamma) - 45455) > 5)
                throw invalid_argument("unsupported PNG transfer function");
        }
        png_fixed_point wx, wy, rx, ry, gx, gy, bx, by;
        if (png_get_cHRM_fixed(p, info, &wx, &wy, &rx, &ry, &gx, &gy, &bx, &by)) {
            if (abs(wx - 31270) > 50 || abs(wy - 32900) > 50 || abs(rx - 64000) > 50 ||
                abs(ry - 33000) > 50 || abs(gx - 30000) > 50 || abs(gy - 60000) > 50 ||
                abs(bx - 15000) > 50 || abs(by - 6000) > 50)
                throw invalid_argument("unsupported PNG primaries");
        }
    }
    if (type == PNG_COLOR_TYPE_PALETTE)
        png_set_palette_to_rgb(p);
    if (type == PNG_COLOR_TYPE_GRAY && depth < 8)
        png_set_expand_gray_1_2_4_to_8(p);
    if (png_get_valid(p, info, PNG_INFO_tRNS))
        png_set_tRNS_to_alpha(p);
    else if (!(type & PNG_COLOR_MASK_ALPHA))
        png_set_add_alpha(p, 65535, PNG_FILLER_AFTER);
    if (!(type & PNG_COLOR_MASK_COLOR))
        png_set_gray_to_rgb(p);
    if (depth < 16)
        png_set_expand_16(p);
    if constexpr (endian::native == endian::little)
        png_set_swap(p);
    png_set_interlace_handling(p);
    png_read_update_info(p, info);
    if (png_get_rowbytes(p, info) != sizeof(Sample) * im.w)
        throw runtime_error("unexpected sample layout");
    im.data.resize(im.w * im.h);
    b.rows.resize(im.h);
    for (int i = 0; i < im.h; ++i)
        b.rows[i] = reinterpret_cast<png_bytep>(im.data.data() + i * im.w);
    png_read_image(p, b.rows.data());
    png_read_end(p, info);
}
#ifdef PW_DEFLATE
// PNG Sub predicts each byte from its left neighbor, independently for high
// and low bytes. libpng still owns the header, chunk framing, and CRCs.
string compress_rows(const Raster &im) {
    int step = im.depth == 16 ? 8 : 4;
    int stride = 1 + step * im.w;
    vector<unsigned char> bytes(stride * im.h);
    for (int y = 0; y < im.h; ++y) {
        auto row = bytes.data() + y * stride;
        *row++ = PNG_FILTER_VALUE_SUB;
        auto src = im.data.data() + y * im.w;
        for (int x = 0; x < im.w; ++x)
            for (int k = 0; k < 4; ++k) {
                unsigned value = src[x][k];
                unsigned prev = x ? src[x - 1][k] : 0;
                if (step == 8) {
                    *row++ = static_cast<unsigned char>((value >> 8) - (prev >> 8));
                    *row++ = static_cast<unsigned char>(value - prev);
                } else
                    *row++ = static_cast<unsigned char>((value + 128) / 257 - (prev + 128) / 257);
            }
    }
    unique_ptr<libdeflate_compressor, decltype(&libdeflate_free_compressor)> c(
        libdeflate_alloc_compressor(2), libdeflate_free_compressor);
    if (!c)
        throw bad_alloc();
    string data(libdeflate_zlib_compress_bound(c.get(), bytes.size()), '\0');
    auto n =
        libdeflate_zlib_compress(c.get(), bytes.data(), bytes.size(), data.data(), data.size());
    if (!n)
        throw runtime_error("PNG compression failed");
    data.resize(n);
    return data;
}
#endif
void write_image(Io &io, Buffer &b, const Raster &im, vector<unsigned char> &row,
                 const string &compressed) {
    auto p = io.p;
    if (!io.info)
        throw bad_alloc();
    if (setjmp(png_jmpbuf(p)))
        throw runtime_error("PNG encoding failed");
    png_set_write_fn(p, &b, write_bytes, nullptr);
    png_set_IHDR(p, io.info, im.w, im.h, im.depth, PNG_COLOR_TYPE_RGBA, PNG_INTERLACE_NONE,
                 PNG_COMPRESSION_TYPE_DEFAULT, PNG_FILTER_TYPE_DEFAULT);
    if (im.linear)
        png_set_gAMA_fixed(p, io.info, 100000);
    else
        png_set_sRGB(p, io.info, PNG_sRGB_INTENT_PERCEPTUAL);
    png_set_compression_level(p, 2);
    png_write_info(p, io.info);
    if (!compressed.empty()) {
        png_write_chunk(p, reinterpret_cast<png_const_bytep>("IDAT"),
                        reinterpret_cast<png_const_bytep>(compressed.data()), compressed.size());
        png_write_chunk(p, reinterpret_cast<png_const_bytep>("IEND"), nullptr, 0);
        return;
    }
    if constexpr (endian::native == endian::little)
        if (im.depth == 16)
            png_set_swap(p);
    for (int y = 0; y < im.h; ++y) {
        auto src = im.data.data() + y * im.w;
        if (im.depth == 16)
            png_write_row(p, reinterpret_cast<png_const_bytep>(src));
        else {
            for (int x = 0; x < im.w; ++x)
                for (int c = 0; c < 4; ++c)
                    row[x * 4 + c] = (unsigned(src[x][c]) + 128) / 257;
            png_write_row(p, row.data());
        }
    }
    png_write_end(p, io.info);
}
const auto transfer = [] {
    array<float, 65536> lut{};
    for (int i = 0; i < 65536; ++i) {
        double v = i / 65535.;
        lut[i] = float(v <= .04045 ? v / 12.92 : pow((v + .055) / 1.055, 2.4));
    }
    return lut;
}();
} // namespace
Pixel Raster::pixel(int x, int y) const {
    auto s = at(x, y);
    float a = s[3] / 65535.f;
    if (linear)
        return {s[0] * (a / 65535.f), s[1] * (a / 65535.f), s[2] * (a / 65535.f), a};
    return {transfer[s[0]] * a, transfer[s[1]] * a, transfer[s[2]] * a, a};
}
Sample encode(Pixel p, bool linear) {
    if (p.a <= 0)
        return {};
    auto channel = [&](float f) {
        double v = unit(f / p.a);
        if (!linear)
            v = v <= .0031308 ? 12.92 * v : 1.055 * pow(v, 1. / 2.4) - .055;
        return uint16_t(lround(v * 65535));
    };
    return {channel(p.r), channel(p.g), channel(p.b), uint16_t(lround(unit(p.a) * 65535.))};
}
Raster decode_png(const string &bytes, bool mask) {
    // Reject ambiguous color/animation metadata even when the installed
    // libpng is too old to expose those ancillary chunks.
    for (size_t pos = 8; pos + 12 <= bytes.size();) {
        const auto len = png_get_uint_32(reinterpret_cast<png_const_bytep>(bytes.data() + pos));
        if (len > bytes.size() - pos - 12)
            throw invalid_argument("truncated PNG chunk");
        string_view type(bytes.data() + pos + 4, 4);
        if (type == "acTL")
            throw invalid_argument("supply individual PNG frames for animation");
        if (!mask && (type == "iCCP" || type == "cICP"))
            throw invalid_argument("convert color-managed PNG to sRGB or linear sRGB first");
        if (type == "IEND")
            break;
        pos += size_t(len) + 12;
    }
    Buffer b;
    b.input = &bytes;
    Io io(false);
    decode(io, b, mask);
    return std::move(b.im);
}

namespace {

int parse_jpeg_exif_orientation(const unsigned char *data, size_t len) {
    if (len < 4 || data[0] != 0xFF || data[1] != 0xD8)
        return 1;
    size_t pos = 2;
    while (pos + 2 <= len) {
        if (data[pos] != 0xFF)
            break;
        while (pos < len && data[pos] == 0xFF)
            ++pos;
        if (pos >= len)
            break;
        unsigned char marker = data[pos++];
        if (marker == 0xD9 || marker == 0xDA) // EOI or SOS
            break;
        if (marker == 0x01 || (marker >= 0xD0 && marker <= 0xD8))
            continue;
        if (pos + 2 > len)
            break;
        size_t seg_len = (size_t(data[pos]) << 8) | size_t(data[pos + 1]);
        if (seg_len < 2 || pos + seg_len > len)
            break;
        if (marker == 0xE1 && seg_len >= 16) { // APP1 EXIF
            const unsigned char *p = data + pos + 2;
            const size_t avail = seg_len - 2;
            if (avail >= 14 && memcmp(p, "Exif\0\0", 6) == 0) {
                const unsigned char *tiff = p + 6;
                const size_t tlen = avail - 6;
                bool le = (tiff[0] == 'I' && tiff[1] == 'I');
                bool be = (tiff[0] == 'M' && tiff[1] == 'M');
                if (le || be) {
                    auto r16 = [&](size_t off) -> uint16_t {
                        return le ? uint16_t(tiff[off] | (tiff[off + 1] << 8))
                                  : uint16_t((tiff[off] << 8) | tiff[off + 1]);
                    };
                    auto r32 = [&](size_t off) -> uint32_t {
                        return le ? (uint32_t(tiff[off]) | (uint32_t(tiff[off + 1]) << 8) |
                                     (uint32_t(tiff[off + 2]) << 16) |
                                     (uint32_t(tiff[off + 3]) << 24))
                                  : ((uint32_t(tiff[off]) << 24) |
                                     (uint32_t(tiff[off + 1]) << 16) |
                                     (uint32_t(tiff[off + 2]) << 8) | uint32_t(tiff[off + 3]));
                    };
                    if (r16(2) == 42) {
                        uint32_t ifd_off = r32(4);
                        if (ifd_off <= tlen - 2) {
                            uint16_t entries = r16(ifd_off);
                            size_t cap = min<size_t>(entries, 256);
                            for (size_t e = 0; e < cap; ++e) {
                                size_t eoff = size_t(ifd_off) + 2 + e * 12;
                                if (eoff + 12 > tlen)
                                    break;
                                if (r16(eoff) == 0x0112 && r16(eoff + 2) == 3 &&
                                    r32(eoff + 4) == 1) {
                                    uint16_t orient = r16(eoff + 8);
                                    if (orient >= 1 && orient <= 8)
                                        return int(orient);
                                    return 1;
                                }
                            }
                        }
                    }
                }
            }
        }
        pos += seg_len;
    }
    return 1;
}

Raster apply_exif_orientation(Raster &&src, int orient) {
    if (orient <= 1 || orient > 8)
        return std::move(src);
    const int sw = src.w, sh = src.h;
    const bool swap_wh = (orient >= 5);
    const int dw = swap_wh ? sh : sw;
    const int dh = swap_wh ? sw : sh;
    Raster dst{dw, dh, src.depth, src.linear, vector<Sample>(size_t(dw) * size_t(dh))};
    for (int y = 0; y < sh; ++y) {
        for (int x = 0; x < sw; ++x) {
            int nx = x, ny = y;
            switch (orient) {
            case 2: nx = sw - 1 - x; ny = y; break;
            case 3: nx = sw - 1 - x; ny = sh - 1 - y; break;
            case 4: nx = x; ny = sh - 1 - y; break;
            case 5: nx = y; ny = x; break;
            case 6: nx = sh - 1 - y; ny = x; break;
            case 7: nx = sh - 1 - y; ny = sw - 1 - x; break;
            case 8: nx = y; ny = sw - 1 - x; break;
            default: break;
            }
            dst.data[size_t(ny) * size_t(dw) + size_t(nx)] =
                src.data[size_t(y) * size_t(sw) + size_t(x)];
        }
    }
    return dst;
}

bool jpeg_has_adobe_app14(const unsigned char *data, size_t len) {
    size_t pos = 2;
    while (pos + 2 <= len) {
        if (data[pos] != 0xFF)
            break;
        while (pos < len && data[pos] == 0xFF)
            ++pos;
        if (pos >= len)
            break;
        unsigned char m = data[pos++];
        if (m == 0xD9 || m == 0xDA)
            break;
        if (m == 0x01 || (m >= 0xD0 && m <= 0xD8))
            continue;
        if (pos + 2 > len)
            break;
        size_t seg_len = (size_t(data[pos]) << 8) | size_t(data[pos + 1]);
        if (seg_len < 2 || pos + seg_len > len)
            break;
        if (m == 0xEE && seg_len >= 14 && memcmp(data + pos + 2, "Adobe", 5) == 0)
            return true;
        pos += seg_len;
    }
    return false;
}

#ifdef PW_JPEG
struct JpegErr {
    jpeg_error_mgr pub;
    jmp_buf env;
    char msg[JMSG_LENGTH_MAX];
};
void jpeg_err_exit(j_common_ptr cinfo) {
    auto *e = reinterpret_cast<JpegErr *>(cinfo->err);
    (*cinfo->err->format_message)(cinfo, e->msg);
    longjmp(e->env, 1);
}
void jpeg_emit_msg(j_common_ptr, int) {}
void jpeg_output_msg(j_common_ptr) {}

void decode_jpeg_libjpeg(const unsigned char *data, size_t len, Raster &im,
                         vector<unsigned char> &rowbuf) {
    jpeg_decompress_struct cinfo{};
    JpegErr jerr{};
    cinfo.err = jpeg_std_error(&jerr.pub);
    jerr.pub.error_exit = jpeg_err_exit;
    jerr.pub.emit_message = jpeg_emit_msg;
    jerr.pub.output_message = jpeg_output_msg;
    jerr.msg[0] = '\0';
    if (setjmp(jerr.env)) {
        jpeg_destroy_decompress(&cinfo);
        throw runtime_error(string("JPEG decoding failed: ") +
                            (jerr.msg[0] ? jerr.msg : "corrupt stream"));
    }
    jpeg_create_decompress(&cinfo);
    jpeg_mem_src(&cinfo, data, static_cast<unsigned long>(len));
    if (jpeg_read_header(&cinfo, TRUE) != JPEG_HEADER_OK) {
        jpeg_destroy_decompress(&cinfo);
        throw invalid_argument("invalid JPEG header");
    }
    if (cinfo.image_width < 1 || cinfo.image_height < 1 || cinfo.image_width > 32767 ||
        cinfo.image_height > 32767 ||
        int64_t(cinfo.image_width) * int64_t(cinfo.image_height) > 16777216) {
        jpeg_destroy_decompress(&cinfo);
        throw invalid_argument("JPEG exceeds 32767 per side or 16,777,216 pixels");
    }
    const bool is_cmyk =
        (cinfo.jpeg_color_space == JCS_CMYK || cinfo.jpeg_color_space == JCS_YCCK);
    const bool adobe_inverted = is_cmyk && cinfo.saw_Adobe_marker;
    cinfo.out_color_space = is_cmyk ? JCS_CMYK : JCS_RGB;
    jpeg_start_decompress(&cinfo);
    im.w = int(cinfo.output_width);
    im.h = int(cinfo.output_height);
    im.depth = 8;
    im.linear = false;
    im.data.resize(size_t(im.w) * size_t(im.h));
    const size_t stride = size_t(im.w) * size_t(cinfo.output_components);
    rowbuf.resize(stride);
    while (cinfo.output_scanline < cinfo.output_height) {
        unsigned char *rowp = rowbuf.data();
        const int y = int(cinfo.output_scanline);
        jpeg_read_scanlines(&cinfo, &rowp, 1);
        Sample *dst = im.data.data() + size_t(y) * size_t(im.w);
        if (is_cmyk) {
            for (int x = 0; x < im.w; ++x) {
                unsigned c = rowbuf[size_t(x) * 4 + 0];
                unsigned m = rowbuf[size_t(x) * 4 + 1];
                unsigned yc = rowbuf[size_t(x) * 4 + 2];
                unsigned k = rowbuf[size_t(x) * 4 + 3];
                if (!adobe_inverted) {
                    c = 255u - c;
                    m = 255u - m;
                    yc = 255u - yc;
                    k = 255u - k;
                }
                unsigned r = (c * k + 127u) / 255u;
                unsigned g = (m * k + 127u) / 255u;
                unsigned b = (yc * k + 127u) / 255u;
                dst[x] = {uint16_t(r * 257u), uint16_t(g * 257u), uint16_t(b * 257u), 65535u};
            }
        } else {
            for (int x = 0; x < im.w; ++x) {
                dst[x] = {uint16_t(unsigned(rowbuf[size_t(x) * 3 + 0]) * 257u),
                          uint16_t(unsigned(rowbuf[size_t(x) * 3 + 1]) * 257u),
                          uint16_t(unsigned(rowbuf[size_t(x) * 3 + 2]) * 257u), 65535u};
            }
        }
    }
    jpeg_finish_decompress(&cinfo);
    jpeg_destroy_decompress(&cinfo);
}
#elif defined(PW_TURBOJPEG_DLOPEN)
struct TurboJpegApi {
    using InitFn = void *(*)();
    using Header3Fn = int (*)(void *, const unsigned char *, unsigned long, int *, int *, int *,
                              int *);
    using Decompress2Fn = int (*)(void *, const unsigned char *, unsigned long, unsigned char *,
                                  int, int, int, int, int);
    using DestroyFn = int (*)(void *);
    using ErrStr2Fn = char *(*)(void *);

    void *lib = nullptr;
    InitFn init_decompress = nullptr;
    Header3Fn header3 = nullptr;
    Decompress2Fn decompress2 = nullptr;
    DestroyFn destroy = nullptr;
    ErrStr2Fn err_str2 = nullptr;

    TurboJpegApi() {
        for (const char *soname : {"libturbojpeg.so.0", "libturbojpeg.so"}) {
            lib = dlopen(soname, RTLD_LAZY | RTLD_LOCAL);
            if (lib)
                break;
        }
        if (!lib)
            return;
        auto load = [&](auto &fn, const char *sym) {
            void *p = dlsym(lib, sym);
            if (p)
                memcpy(&fn, &p, sizeof(fn));
        };
        load(init_decompress, "tjInitDecompress");
        load(header3, "tjDecompressHeader3");
        load(decompress2, "tjDecompress2");
        load(destroy, "tjDestroy");
        load(err_str2, "tjGetErrorStr2");
    }
    bool ready() const {
        return lib && init_decompress && header3 && decompress2 && destroy;
    }
};

const TurboJpegApi &turbojpeg_api() {
    static const TurboJpegApi api;
    return api;
}

Raster decode_jpeg_turbojpeg(const unsigned char *data, size_t len) {
    const auto &api = turbojpeg_api();
    if (!api.ready())
        throw runtime_error("JPEG decoding unavailable: libturbojpeg.so.0 not found");
    void *handle = api.init_decompress();
    if (!handle)
        throw runtime_error("JPEG decoder initialization failed");
    struct Guard {
        const TurboJpegApi &a;
        void *h;
        ~Guard() {
            if (h)
                a.destroy(h);
        }
    } guard{api, handle};

    auto err_msg = [&]() -> string {
        if (api.err_str2) {
            const char *m = api.err_str2(handle);
            if (m && *m)
                return string("JPEG decoding failed: ") + m;
        }
        return "JPEG decoding failed";
    };

    int w = 0, h = 0, subsamp = 0, colorspace = 0;
    if (api.header3(handle, data, static_cast<unsigned long>(len), &w, &h, &subsamp,
                    &colorspace) != 0)
        throw runtime_error(err_msg());
    if (w < 1 || h < 1 || w > 32767 || h > 32767 || int64_t(w) * int64_t(h) > 16777216)
        throw invalid_argument("JPEG exceeds 32767 per side or 16,777,216 pixels");

    // TurboJPEG stable C ABI constants: TJCS_CMYK=3, TJCS_YCCK=4, TJPF_RGB=0, TJPF_CMYK=11,
    // TJFLAG_ACCURATEDCT=4096.
    constexpr int kTjcsCmyk = 3;
    constexpr int kTjcsYcck = 4;
    constexpr int kTjpfRgb = 0;
    constexpr int kTjpfCmyk = 11;
    constexpr int kTjflagAccurateDct = 4096;

    const bool is_cmyk = (colorspace == kTjcsCmyk || colorspace == kTjcsYcck);
    const int pixel_fmt = is_cmyk ? kTjpfCmyk : kTjpfRgb;
    const size_t comps = is_cmyk ? 4u : 3u;
    vector<unsigned char> buf(size_t(w) * size_t(h) * comps);
    if (api.decompress2(handle, data, static_cast<unsigned long>(len), buf.data(), w, 0, h,
                        pixel_fmt, kTjflagAccurateDct) != 0)
        throw runtime_error(err_msg());

    Raster im{w, h, 8, false, vector<Sample>(size_t(w) * size_t(h))};
    if (is_cmyk) {
        const bool adobe = jpeg_has_adobe_app14(data, len);
        for (size_t i = 0; i < im.data.size(); ++i) {
            unsigned c = buf[i * 4 + 0];
            unsigned m = buf[i * 4 + 1];
            unsigned yc = buf[i * 4 + 2];
            unsigned k = buf[i * 4 + 3];
            if (!adobe) {
                c = 255u - c;
                m = 255u - m;
                yc = 255u - yc;
                k = 255u - k;
            }
            unsigned r = (c * k + 127u) / 255u;
            unsigned g = (m * k + 127u) / 255u;
            unsigned b = (yc * k + 127u) / 255u;
            im.data[i] = {uint16_t(r * 257u), uint16_t(g * 257u), uint16_t(b * 257u), 65535u};
        }
    } else {
        for (size_t i = 0; i < im.data.size(); ++i) {
            im.data[i] = {uint16_t(unsigned(buf[i * 3 + 0]) * 257u),
                          uint16_t(unsigned(buf[i * 3 + 1]) * 257u),
                          uint16_t(unsigned(buf[i * 3 + 2]) * 257u), 65535u};
        }
    }
    return im;
}
#endif

} // namespace

Raster decode_jpeg(const string &bytes) {
    if (bytes.size() < 4 || bytes.size() > (256u << 20))
        throw invalid_argument("empty or oversized JPEG");
    const auto *data = reinterpret_cast<const unsigned char *>(bytes.data());
    if (data[0] != 0xFF || data[1] != 0xD8)
        throw invalid_argument("invalid JPEG header");
    const int orient = parse_jpeg_exif_orientation(data, bytes.size());
#ifdef PW_JPEG
    Raster im;
    vector<unsigned char> rowbuf;
    decode_jpeg_libjpeg(data, bytes.size(), im, rowbuf);
    return apply_exif_orientation(std::move(im), orient);
#elif defined(PW_TURBOJPEG_DLOPEN)
    Raster im = decode_jpeg_turbojpeg(data, bytes.size());
    return apply_exif_orientation(std::move(im), orient);
#else
    (void)orient;
    throw runtime_error("JPEG decoding not compiled in (install libjpeg-dev and rebuild)");
#endif
}
string encode_png(const Raster &im) {
    Buffer b;
    Io io(true);
    vector<unsigned char> row(im.w * 4);
    string compressed;
#ifdef PW_DEFLATE
    if (im.data.size() >= 4096)
        compressed = compress_rows(im);
#endif
    write_image(io, b, im, row, compressed);
    return std::move(b.output);
}
Raster render_svg(string bytes) {
    auto svg = parse_svg(std::move(bytes));
    auto pixels = render(svg.svg, svg.w, svg.h);
    Raster im{svg.w, svg.h, 8, false, {}};
    im.data.reserve(pixels.size());
    for (auto c : pixels) {
        unsigned a = c >> 24;
        auto straight = [&](unsigned shift) {
            // Cairo provides premultiplied bytes. Round the straight channel at
            // the declared depth before expanding it to our 16-bit storage.
            unsigned value = (c >> shift) & 255u;
            return uint16_t(a ? min(255u, (value * 255u + a / 2) / a) * 257u : 0u);
        };
        im.data.push_back({straight(16), straight(8), straight(0), uint16_t(a * 257)});
    }
    return im;
}
Raster render_svg_region(string bytes, Rect view) {
    auto svg = parse_svg(std::move(bytes));
    Rect clip = view.intersect(Rect{0, 0, svg.w, svg.h});
    if (clip.w <= 0 || clip.h <= 0)
        throw invalid_argument("SVG viewport does not intersect the canvas");
    auto pixels = render_region(svg.svg, svg.w, svg.h, clip.x, clip.y, clip.w, clip.h);
    Raster im{clip.w, clip.h, 8, false, {}};
    im.data.reserve(pixels.size());
    for (auto c : pixels) {
        unsigned a = c >> 24;
        auto straight = [&](unsigned shift) {
            unsigned value = (c >> shift) & 255u;
            return uint16_t(a ? min(255u, (value * 255u + a / 2) / a) * 257u : 0u);
        };
        im.data.push_back({straight(16), straight(8), straight(0), uint16_t(a * 257)});
    }
    return im;
}
string hash(const string &bytes) {
    unique_ptr<gchar, decltype(&g_free)> sum(
        g_compute_checksum_for_data(G_CHECKSUM_SHA256,
                                    reinterpret_cast<const guchar *>(bytes.data()), bytes.size()),
        g_free);
    if (!sum)
        throw runtime_error("checksum failed");
    return sum.get();
}
} // namespace pw::studio
