#pragma once
#include <cstddef>
#ifdef PW_DEFLATE
#if __has_include(<libdeflate.h>)
#include <libdeflate.h>
#else
// Public C ABI, so distributions shipping only the runtime can use it too.
extern "C" {
struct libdeflate_compressor;
libdeflate_compressor *libdeflate_alloc_compressor(int);
size_t libdeflate_zlib_compress_bound(libdeflate_compressor *, size_t);
size_t libdeflate_zlib_compress(libdeflate_compressor *, const void *, size_t, void *, size_t);
void libdeflate_free_compressor(libdeflate_compressor *);
size_t libdeflate_gzip_compress_bound(libdeflate_compressor *, size_t);
size_t libdeflate_gzip_compress(libdeflate_compressor *, const void *, size_t, void *, size_t);
}
#endif
#endif
