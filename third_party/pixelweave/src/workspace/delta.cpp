#include "delta.hpp"
#include <algorithm>
#include <array>
#include <glib.h>
#ifdef PW_EVP
#include <openssl/evp.h>
#endif
#include <memory>
#include <stdexcept>
#include <zlib.h>

namespace pw::workspace {
using namespace std;
namespace {
void word(string &out, uint32_t n) {
    for (int shift : {24, 16, 8, 0})
        out += char(n >> shift);
}
uint32_t read(string_view &bytes) {
    if (bytes.size() < 4)
        throw runtime_error("truncated patch");
    uint32_t n = 0;
    for (int i = 0; i < 4; ++i)
        n = (n << 8) + static_cast<unsigned char>(bytes[i]);
    bytes.remove_prefix(4);
    return n;
}
} // namespace

string pixel_id(const Raster &raster) {
    // The digest does not depend on host byte order or a PNG codec version.
#ifdef PW_EVP
    unique_ptr<EVP_MD_CTX, decltype(&EVP_MD_CTX_free)> sum(EVP_MD_CTX_new(), EVP_MD_CTX_free);
    if (!sum || EVP_DigestInit_ex(sum.get(), EVP_sha256(), nullptr) != 1)
        throw runtime_error("pixel digest initialization failed");
    auto update = [&](const guchar *data, size_t length) {
        if (EVP_DigestUpdate(sum.get(), data, length) != 1)
            throw runtime_error("pixel digest update failed");
    };
#else
    unique_ptr<GChecksum, decltype(&g_checksum_free)> sum(g_checksum_new(G_CHECKSUM_SHA256),
                                                          g_checksum_free);
    if (!sum)
        throw bad_alloc();
    auto update = [&](const guchar *data, size_t length) {
        g_checksum_update(sum.get(), data, length);
    };
#endif
    string buffer = "pw.samples/1";
    word(buffer, raster.w);
    word(buffer, raster.h);
    word(buffer, raster.depth);
    word(buffer, raster.linear);
    update(reinterpret_cast<const guchar *>(buffer.data()), buffer.size());
    // Fixed batches let the compiler vectorize the big-endian conversion.
    constexpr size_t batch = 8192;
    array<guchar, batch * 8> bytes;
    for (size_t start = 0; start < raster.data.size(); start += batch) {
        const size_t count = min(batch, raster.data.size() - start);
        for (size_t i = 0; i < count; ++i) {
            for (size_t c = 0; c < 4; ++c) {
                auto value = raster.data[start + i][c];
                bytes[8 * i + 2 * c] = guchar(value >> 8);
                bytes[8 * i + 2 * c + 1] = guchar(value);
            }
        }
        update(bytes.data(), count * 8);
    }
#ifdef PW_EVP
    array<unsigned char, 32> hash;
    unsigned size = 0;
    if (EVP_DigestFinal_ex(sum.get(), hash.data(), &size) != 1 || size != hash.size())
        throw runtime_error("pixel digest finalization failed");
    constexpr char hex[] = "0123456789abcdef";
    string result;
    result.reserve(64);
    for (auto b : hash) {
        result += hex[b >> 4];
        result += hex[b & 15];
    }
    return result;
#else
    return g_checksum_get_string(sum.get());
#endif
}

Patch difference(const Raster &before, const Raster &after) {
    if (before.w != after.w || before.h != after.h || before.linear != after.linear ||
        before.depth != after.depth || before.data.size() != after.data.size())
        throw invalid_argument("pixel patch requires equal canvases");
    Patch result;
    string raw;
    size_t i = 0;
    while (i < before.data.size()) {
        if (before.data[i] == after.data[i]) {
            ++i;
            continue;
        }
        size_t first = i;
        while (i < before.data.size() && before.data[i] != after.data[i])
            ++i;
        word(raw, first);
        word(raw, i - first);
        ++result.runs;
        result.samples += i - first;
        for (size_t j = first; j < i; ++j)
            for (int c = 0; c < 4; ++c) {
                auto value = before.data[j][c] ^ after.data[j][c];
                raw += char(value >> 8);
                raw += char(value);
            }
    }
    result.expanded = raw.size();
    result.bytes = "PWDX1";
    word(result.bytes, raw.size());
    uLongf capacity = compressBound(raw.size());
    result.bytes.resize(9 + capacity);
    if (compress2(reinterpret_cast<Bytef *>(result.bytes.data() + 9), &capacity,
                  reinterpret_cast<const Bytef *>(raw.data()), raw.size(), 3) != Z_OK)
        throw runtime_error("could not compress pixel patch");
    result.bytes.resize(9 + capacity);
    return result;
}

void apply_patch(Raster &image, const string &patch) {
    string_view encoded(patch);
    if (!encoded.starts_with("PWDX1"))
        throw runtime_error("unknown pixel patch");
    encoded.remove_prefix(5);
    size_t size = read(encoded);
    if (size > image.data.size() * 16)
        throw runtime_error("oversized pixel patch");
    string raw(size + 1, '\0');
    uLongf length = raw.size();
    uLong input = encoded.size();
    if (uncompress2(reinterpret_cast<Bytef *>(raw.data()), &length,
                    reinterpret_cast<const Bytef *>(encoded.data()), &input) != Z_OK ||
        input != encoded.size() || length != size)
        throw runtime_error("corrupt pixel patch");
    string_view data(raw.data(), size);
    size_t next = 0;
    while (!data.empty()) {
        size_t start = read(data), count = read(data);
        if (start < next || !count || start > image.data.size() ||
            count > image.data.size() - start || count > data.size() / 8)
            throw runtime_error("invalid pixel patch extent");
        next = start + count;
        for (size_t i = start; i < next; ++i) {
            auto &sample = image.data[i];
            for (int k : {0, 2}) {
                auto v = read(data);
                sample[k] ^= uint16_t(v >> 16);
                sample[k + 1] ^= uint16_t(v);
            }
        }
    }
}
} // namespace pw::workspace
