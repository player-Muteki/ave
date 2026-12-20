#include "runtime.hpp"
#include "publish.hpp"
#include <algorithm>
#include <cctype>
#include <fstream>
#include <set>
#include <stdexcept>
#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#endif

namespace pw::studio {
using namespace std;
void require(bool ok, const string &message) {
    if (!ok)
        throw invalid_argument(message);
}
void fields(const J &j, initializer_list<string_view> allowed) {
    require(j.is_object(), "object required");
    for (auto &item : j.items())
        require(find(allowed.begin(), allowed.end(), item.key()) != allowed.end(),
                "unknown field: " + item.key());
}
string read_file(const fs::path &path, size_t maxlen) {
    if (!fs::is_regular_file(leaf_status(path))) {
        auto name = path.filename().u8string();
        throw invalid_argument("expected regular file: " + string(name.begin(), name.end()));
    }
    // The pathname may be atomically replaced between any two calls.
    // Obtain size and bytes from one open version, including worker receipts.
#ifdef _WIN32
    struct Reader {
        HANDLE handle;
        ~Reader() {
            if (handle != INVALID_HANDLE_VALUE)
                CloseHandle(handle);
        }
    } file{CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_DELETE, nullptr,
                       OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr)};
    LARGE_INTEGER size{};
    if (file.handle == INVALID_HANDLE_VALUE || !GetFileSizeEx(file.handle, &size))
        throw system_error(int(GetLastError()), system_category(), "open input");
    require(size.QuadPart > 0 && uint64_t(size.QuadPart) <= maxlen, "invalid file size");
    string s(size_t(size.QuadPart), '\0');
    for (size_t pos = 0; pos < s.size();) {
        DWORD count = 0;
        auto length = DWORD(min<size_t>(s.size() - pos, 1u << 24));
        if (!ReadFile(file.handle, s.data() + pos, length, &count, nullptr) || !count)
            throw runtime_error("file read failed or size changed");
        pos += count;
    }
#else
    ifstream file(path, ios::binary | ios::ate);
    if (!file)
        throw runtime_error("cannot open input");
    streamoff n = file.tellg();
    require(n > 0 && uintmax_t(n) <= maxlen, "invalid file size");
    string s(size_t(n), '\0');
    file.seekg(0);
    if (!file.read(s.data(), n) || file.peek() != EOF || file.bad())
        throw runtime_error("file read failed or size changed");
#endif
    return s;
}
J parse_request(const string &s, int depth_limit) {
    require(s.find('\0') == string::npos, "embedded null byte");
    vector<set<string>> keys;
    return J::parse(s, [&](int depth, J::parse_event_t event, J &item) {
        require(depth < depth_limit, "request nesting limit exceeded");
        if (event == J::parse_event_t::object_start)
            keys.emplace_back();
        if (event == J::parse_event_t::key)
            require(keys.back().insert(item.get<string>()).second, "duplicate key");
        if (event == J::parse_event_t::object_end)
            keys.pop_back();
        return true;
    });
}
void valid_name(const string &s) {
    require(!s.empty() && s.size() <= 180 && s[0] != '.' &&
                s.find_first_not_of(
                    "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_.-") ==
                    string::npos,
            "expected a simple asset name within the request directory");
#ifdef _WIN32
    // Win32 resolves trailing dots and reserved DOS device names even
    // with an extension. Reject aliases before any filesystem operation.
    auto stem = s.substr(0, s.find('.'));
    for (auto &c : stem)
        c = char(toupper(static_cast<unsigned char>(c)));
    bool port = stem.size() == 4 && (stem.starts_with("COM") || stem.starts_with("LPT")) &&
                stem[3] >= '1' && stem[3] <= '9';
    require(s.back() != '.' && stem != "CON" && stem != "PRN" && stem != "AUX" && stem != "NUL" &&
                !port,
            "reserved Windows name");
#endif
}
} // namespace pw::studio
