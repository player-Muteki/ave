#include "raster.hpp"
#include <bit>
#include <charconv>
#include <stdexcept>
#include <string_view>

namespace pw::studio {
using namespace std;
namespace {
void check(bool ok) {
    if (!ok)
        throw invalid_argument("expected a finite C-order HxW or HxWx{1,3,4} NPY map in [0,1]");
}
// Parse only the three specified NPY fields. No object arrays, expressions,
// structured dtypes, native object deserialization, or implicit reshapes.
struct Header {
    string_view rest, dtype;
    int w = 0, h = 0, channels = 1;
    void space() {
        auto pos = rest.find_first_not_of(" \t\r\n");
        rest.remove_prefix(min(pos, rest.size()));
    }
    bool take(string_view token) {
        space();
        if (!rest.starts_with(token))
            return false;
        rest.remove_prefix(token.size());
        return true;
    }
    string_view word() {
        space();
        check(!rest.empty() && (rest[0] == '\'' || rest[0] == '"'));
        char q = rest[0];
        rest.remove_prefix(1);
        auto end = rest.find(q);
        check(end != string_view::npos);
        auto out = rest.substr(0, end);
        rest.remove_prefix(end + 1);
        return out;
    }
    int dimension() {
        space();
        int d = 0;
        auto [p, ec] = from_chars(rest.data(), rest.data() + rest.size(), d);
        check(ec == errc{} && d >= 1 && d <= 32767);
        rest.remove_prefix(size_t(p - rest.data()));
        return d;
    }
    explicit Header(string_view text) : rest(text) {
        check(take("{"));
        int fields = 0;
        for (int i = 0; i < 3; ++i) {
            if (i)
                check(take(","));
            auto name = word();
            check(take(":"));
            if (name == "descr") {
                dtype = word();
                fields |= 1;
            } else if (name == "fortran_order") {
                check(take("False"));
                fields |= 2;
            } else {
                check(name == "shape" && take("("));
                fields |= 4;
                h = dimension();
                check(take(","));
                w = dimension();
                if (take(",") && !rest.empty()) {
                    space();
                    if (!rest.starts_with(")")) {
                        channels = dimension();
                        take(",");
                    }
                }
                check(take(")"));
            }
        }
        take(",");
        check(fields == 7 && take("}"));
        space();
        check(rest.empty() && int64_t(w) * h <= 16777216 &&
              (channels == 1 || channels == 3 || channels == 4));
    }
};
uint64_t value(const char *p, int n, bool big) {
    uint64_t v = 0;
    for (int i = 0; i < n; ++i)
        v = (v << 8) | static_cast<unsigned char>(p[big ? i : n - 1 - i]);
    return v;
}
double half_value(uint16_t bits) {
    int exp = (bits >> 10) & 31, frac = bits & 1023;
    check(exp != 31);
    double x = exp ? ldexp(double(frac + 1024), exp - 25) : ldexp(double(frac), -24);
    return bits & 0x8000 ? -x : x;
}
} // namespace

Raster decode_array(const string &bytes, bool alpha) {
    check(bytes.size() >= 12 && bytes.starts_with("\x93NUMPY") && bytes[6] >= 1 && bytes[6] <= 3 &&
          !bytes[7]);
    int len = bytes[6] == 1 ? 2 : 4;
    size_t header = value(bytes.data() + 8, len, false), start = 8 + len + header;
    check(header && header <= 4096 && start <= bytes.size() && bytes[start - 1] == '\n');
    Header info(string_view(bytes).substr(8 + len, header));
    if (alpha && info.channels != 4)
        throw invalid_argument("use gray for a single-channel NPY matte");
    auto d = info.dtype;
    check(d == "|u1" || d == "|b1" || d == "<u2" || d == ">u2" || d == "<f2" || d == ">f2" ||
          d == "<f4" || d == ">f4" || d == "<f8" || d == ">f8");
    int size = d[2] - '0';
    size_t count = size_t(info.w) * info.h;
    check(count * size * info.channels == bytes.size() - start);
    auto p = bytes.data() + start;
    auto read = [&]() -> uint16_t {
        auto v = value(p, size, d[0] == '>');
        p += size;
        if (d[1] == 'u')
            return uint16_t(size == 1 ? v * 257 : v);
        if (d[1] == 'b') {
            check(v <= 1);
            return v ? 65535 : 0;
        }
        double x = size == 2   ? half_value(uint16_t(v))
                   : size == 4 ? double(bit_cast<float>(uint32_t(v)))
                               : bit_cast<double>(v);
        check(x >= 0 && x <= 1);
        // A positive protection sample must never silently become zero.
        return x > 0 ? uint16_t(max(1L, lround(x * 65535))) : 0;
    };
    Raster im{info.w, info.h, size == 1 ? 8 : 16, true, vector<Sample>(count)};
    for (auto &s : im.data) {
        s[0] = read();
        s[3] = 65535;
        if (info.channels == 1)
            s[1] = s[2] = s[0];
        else {
            s[1] = read();
            s[2] = read();
            if (info.channels == 4)
                s[3] = read();
        }
    }
    return im;
}
} // namespace pw::studio
