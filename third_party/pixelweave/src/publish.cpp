#include "publish.hpp"
#include <algorithm>
#include <cerrno>
#include <cstdio>
#include <stdexcept>
#include <system_error>

#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <random>
#include <windows.h>
#else
#include <cstdlib>
#include <sys/stat.h>
#include <unistd.h>
#if defined(__linux__) && !defined(PW_PORTABLE_PUBLISH)
#include <fcntl.h>
#if __has_include(<sys/syscall.h>)
#include <sys/syscall.h>
#endif
#if __has_include(<linux/fs.h>)
#include <linux/fs.h>
#endif
#endif
#endif

namespace pw {
using namespace std;
namespace fs = filesystem;
namespace {
#ifdef _WIN32
[[noreturn]] void fail(const char *message, DWORD code = GetLastError()) {
    throw system_error(int(code), system_category(), message);
}
template <class Create>
fs::path sibling(const fs::path &target, const char *prefix, Create create) {
    random_device rd;
    for (int i = 0; i < 32; ++i) {
        auto name = target.parent_path() / (prefix + to_string(rd()) + "-" + to_string(rd()));
        if (create(name))
            return name;
        auto code = GetLastError();
        if (code != ERROR_ALREADY_EXISTS && code != ERROR_FILE_EXISTS)
            fail("create temporary output", code);
    }
    throw runtime_error("no free temporary name");
}
fs::path make_directory(const fs::path &dst) {
    return sibling(dst, ".pixelweave-job-",
                   [](const fs::path &p) { return CreateDirectoryW(p.c_str(), nullptr); });
}
void move_output(const fs::path &tmp, const fs::path &dst, bool replace) {
    DWORD flags = MOVEFILE_WRITE_THROUGH;
    if (replace)
        flags |= MOVEFILE_REPLACE_EXISTING;
    // Some Windows filesystems still refuse a replace while a reader has
    // the old receipt open, even with FILE_SHARE_DELETE. Keep the old file
    // intact and retry only the atomic move for a bounded interval.
    for (unsigned attempt = 0; !MoveFileExW(tmp.c_str(), dst.c_str(), flags); ++attempt) {
        DWORD code = GetLastError();
        if (!replace || attempt == 20 ||
            (code != ERROR_ACCESS_DENIED && code != ERROR_SHARING_VIOLATION))
            fail("publish output", code);
        Sleep(min(1u << attempt, 16u));
    }
}
void publish_directory(const fs::path &tmp, const fs::path &dst) { move_output(tmp, dst, false); }
#else
[[noreturn]] void fail(const char *message, int code = errno) {
    throw system_error(code, generic_category(), message);
}
fs::path make_directory(const fs::path &dst) {
    string name = (dst.parent_path() / ".pixelweave-job-XXXXXX").string();
    if (!mkdtemp(name.data()))
        fail("create staging directory");
    return name;
}
void publish_directory(const fs::path &tmp, const fs::path &dst) {
#if defined(__linux__) && defined(SYS_renameat2) && defined(RENAME_NOREPLACE) &&                   \
    !defined(PW_PORTABLE_PUBLISH)
    if (!syscall(SYS_renameat2, AT_FDCWD, tmp.c_str(), AT_FDCWD, dst.c_str(), RENAME_NOREPLACE))
        return;
#elif defined(__APPLE__) && defined(RENAME_EXCL) && !defined(PW_PORTABLE_PUBLISH)
    if (!renamex_np(tmp.c_str(), dst.c_str(), RENAME_EXCL))
        return;
#else
    errno = ENOSYS;
#endif
    if (errno != ENOSYS && errno != EINVAL && errno != EOPNOTSUPP && errno != ENOTSUP)
        fail("publish candidate");
    // POSIX rename can replace an existing empty directory. Claim a new
    // name exclusively first. Other writers lose at mkdir. A reader may
    // briefly see an empty reservation, never a partially populated job.
    if (::mkdir(dst.c_str(), 0700))
        fail("reserve output directory");
    if (::rename(tmp.c_str(), dst.c_str())) {
        int code = errno;
        ::rmdir(dst.c_str());
        fail("publish candidate", code);
    }
}
#endif
} // namespace

fs::file_status leaf_status(const fs::path &path) {
#ifdef _WIN32
    auto attributes = GetFileAttributesW(path.c_str());
    if (attributes != INVALID_FILE_ATTRIBUTES && (attributes & FILE_ATTRIBUTE_REPARSE_POINT))
        return fs::file_status(fs::file_type::symlink);
#endif
    return fs::symlink_status(path);
}

Staging::Staging(fs::path out) : destination(std::move(out)) {
    if (destination.filename().empty() || fs::exists(leaf_status(destination)))
        throw invalid_argument("output must be a new directory");
    temporary = make_directory(destination);
}
Staging::~Staging() {
    if (!temporary.empty()) {
        error_code ignored;
        fs::remove_all(temporary, ignored);
    }
}
void Staging::publish() {
    if (temporary.empty())
        throw logic_error("job already published");
    publish_directory(temporary, destination);
    temporary.clear();
}

// Stream large archives into the private directory and verify before
// committing a single file. Leave any verification scratch to the destructor.
void Staging::publish_file(const fs::path &leaf) {
    auto file = temporary / leaf;
    if (temporary.empty() || leaf.empty() || leaf != leaf.filename() ||
        !fs::is_regular_file(leaf_status(file)))
        throw invalid_argument("expected a staged regular file");
#ifdef _WIN32
    auto fd = CreateFileW(file.c_str(), GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr);
    if (fd == INVALID_HANDLE_VALUE)
        fail("open archive");
    auto ok = FlushFileBuffers(fd);
    auto code = GetLastError();
    CloseHandle(fd);
    if (!ok)
        fail("sync archive", code);
    move_output(file, destination, false);
#else
    auto handle = fopen(file.c_str(), "r+b");
    if (!handle)
        fail("open archive");
    int rc = fchmod(fileno(handle), 0600);
    if (!rc)
        rc = fsync(fileno(handle));
    int code = errno;
    if (fclose(handle))
        fail("close archive");
    if (rc)
        fail("sync archive", code);
    if (link(file.c_str(), destination.c_str()))
        fail("publish archive");
    unlink(file.c_str());
#endif
}

void save(const fs::path &target, const string &data, bool force, const CheckStaged &check) {
    if (force) {
        auto current = leaf_status(target);
        if (fs::exists(current) && !fs::is_regular_file(current))
            throw invalid_argument("destination must be a regular file");
    }
#ifdef _WIN32
    HANDLE file = INVALID_HANDLE_VALUE;
    auto tmp = sibling(target, ".pixelweave.tmp.", [&](const fs::path &p) {
        file = CreateFileW(p.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL,
                           nullptr);
        return file != INVALID_HANDLE_VALUE;
    });
    try {
        for (size_t pos = 0; pos < data.size();) {
            DWORD n = 0;
            if (!WriteFile(file, data.data() + pos, DWORD(min<size_t>(data.size() - pos, 1u << 24)),
                           &n, nullptr) ||
                !n)
                fail("write output");
            pos += n;
        }
        if (!FlushFileBuffers(file))
            fail("sync output");
        auto closed = CloseHandle(file);
        file = INVALID_HANDLE_VALUE;
        if (!closed)
            fail("close output");
        if (check)
            check(tmp);
        move_output(tmp, target, force);
    } catch (...) {
        if (file != INVALID_HANDLE_VALUE)
            CloseHandle(file);
        DeleteFileW(tmp.c_str());
        throw;
    }
#else
    string tmp = (target.parent_path() / ".pixelweave.tmp.XXXXXX").string();
    int fd = mkstemp(tmp.data());
    if (fd < 0)
        fail("create temporary output");
    try {
        size_t pos = 0;
        while (pos < data.size()) {
            auto n = write(fd, data.data() + pos, data.size() - pos);
            if (n < 0 && errno == EINTR)
                continue;
            if (n <= 0)
                fail("write output");
            pos += n;
        }
        if (fsync(fd))
            fail("sync output");
        int status = close(fd);
        fd = -1;
        if (status)
            fail("close output");
        if (check)
            check(tmp);
        if (force) {
            if (rename(tmp.c_str(), target.c_str()))
                fail("replace output");
        } else {
            if (link(tmp.c_str(), target.c_str()))
                fail("publish output");
            unlink(tmp.c_str());
        }
    } catch (...) {
        if (fd >= 0)
            close(fd);
        unlink(tmp.c_str());
        throw;
    }
#endif
}
} // namespace pw
