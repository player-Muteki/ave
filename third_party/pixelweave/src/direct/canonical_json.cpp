#include "canonical_json.hpp"
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <iomanip>
#include <sstream>
#include <stdexcept>
#include <vector>

namespace pw::direct {
using namespace std;

namespace {

// Decode UTF-8 string into UTF-16 code units for RFC 8785 §3.2.3 key ordering.
vector<uint16_t> to_utf16(const string &s) {
    vector<uint16_t> out;
    out.reserve(s.size());
    size_t i = 0;
    while (i < s.size()) {
        uint8_t b0 = static_cast<uint8_t>(s[i]);
        uint32_t cp = 0;
        if (b0 < 0x80) {
            cp = b0;
            i += 1;
        } else if ((b0 & 0xe0) == 0xc0 && i + 1 < s.size()) {
            cp = ((b0 & 0x1fu) << 6) | (static_cast<uint8_t>(s[i + 1]) & 0x3fu);
            i += 2;
        } else if ((b0 & 0xf0) == 0xe0 && i + 2 < s.size()) {
            cp = ((b0 & 0x0fu) << 12) | ((static_cast<uint8_t>(s[i + 1]) & 0x3fu) << 6) |
                 (static_cast<uint8_t>(s[i + 2]) & 0x3fu);
            i += 3;
        } else if ((b0 & 0xf8) == 0xf0 && i + 3 < s.size()) {
            cp = ((b0 & 0x07u) << 18) | ((static_cast<uint8_t>(s[i + 1]) & 0x3fu) << 12) |
                 ((static_cast<uint8_t>(s[i + 2]) & 0x3fu) << 6) |
                 (static_cast<uint8_t>(s[i + 3]) & 0x3fu);
            i += 4;
        } else {
            throw invalid_argument("invalid UTF-8 in canonical JSON");
        }
        if (cp <= 0xffffu) {
            out.push_back(static_cast<uint16_t>(cp));
        } else {
            cp -= 0x10000u;
            out.push_back(static_cast<uint16_t>(0xd800u + (cp >> 10)));
            out.push_back(static_cast<uint16_t>(0xdc00u + (cp & 0x3ffu)));
        }
    }
    return out;
}

void write_escaped(const string &s, string &out) {
    out.push_back('"');
    for (unsigned char c : s) {
        switch (c) {
        case '"':
            out += "\\\"";
            break;
        case '\\':
            out += "\\\\";
            break;
        case '\b':
            out += "\\b";
            break;
        case '\f':
            out += "\\f";
            break;
        case '\n':
            out += "\\n";
            break;
        case '\r':
            out += "\\r";
            break;
        case '\t':
            out += "\\t";
            break;
        default:
            if (c < 0x20) {
                char buf[8];
                snprintf(buf, sizeof(buf), "\\u%04x", unsigned(c));
                out += buf;
            } else {
                out.push_back(static_cast<char>(c));
            }
        }
    }
    out.push_back('"');
}

void write_canonical(const studio::J &v, string &out) {
    if (v.is_null()) {
        out += "null";
    } else if (v.is_boolean()) {
        out += v.get<bool>() ? "true" : "false";
    } else if (v.is_number_integer()) {
        out += to_string(v.get<int64_t>());
    } else if (v.is_number_unsigned()) {
        out += to_string(v.get<uint64_t>());
    } else if (v.is_number_float()) {
        double d = v.get<double>();
        if (!isfinite(d))
            throw invalid_argument("non-finite number forbidden in canonical JSON");
        if (d == 0.0) {
            out += "0";
        } else if (trunc(d) == d && fabs(d) <= 9007199254740991.0) {
            out += to_string(static_cast<int64_t>(d));
        } else {
            ostringstream oss;
            oss << setprecision(17) << d;
            out += oss.str();
        }
    } else if (v.is_string()) {
        write_escaped(v.get_ref<const string &>(), out);
    } else if (v.is_array()) {
        out.push_back('[');
        for (size_t i = 0; i < v.size(); ++i) {
            if (i > 0)
                out.push_back(',');
            write_canonical(v[i], out);
        }
        out.push_back(']');
    } else if (v.is_object()) {
        struct Entry {
            string key;
            vector<uint16_t> utf16;
            const studio::J *val = nullptr;
        };
        vector<Entry> entries;
        entries.reserve(v.size());
        for (auto it = v.begin(); it != v.end(); ++it)
            entries.push_back({it.key(), to_utf16(it.key()), &it.value()});
        sort(entries.begin(), entries.end(),
             [](const Entry &a, const Entry &b) { return a.utf16 < b.utf16; });
        out.push_back('{');
        for (size_t i = 0; i < entries.size(); ++i) {
            if (i > 0)
                out.push_back(',');
            write_escaped(entries[i].key, out);
            out.push_back(':');
            write_canonical(*entries[i].val, out);
        }
        out.push_back('}');
    }
}

} // namespace

string canonical_json(const studio::J &value) {
    string out;
    write_canonical(value, out);
    return out;
}

string canonical_hash(const studio::J &value) { return studio::hash(canonical_json(value)); }

} // namespace pw::direct
