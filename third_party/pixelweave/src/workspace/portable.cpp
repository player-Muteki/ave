#include "portable.hpp"
#include "delivery/delivery.hpp"
#include "delta.hpp"
#include "edit.hpp"
#include <glib.h>
#include <memory>

namespace pw::workspace {
using namespace std;
using studio::require;
namespace {
constexpr string_view open_tag =
    "<metadata><pw:history xmlns:pw=\"urn:pixelweave:history:0.1\" sha256=\"";
constexpr string_view close_tag = "</pw:history></metadata></svg>";
constexpr size_t chunk_size = 512u << 10;
void checked(bool ok) {
    if (!ok)
        throw runtime_error("invalid local history or checksum mismatch");
}
void number(string &out, uint32_t n) {
    for (int k : {24, 16, 8, 0})
        out.push_back(char(n >> k));
}
string_view take(string_view &s, size_t n) {
    checked(n <= s.size());
    auto prefix = s.substr(0, n);
    s.remove_prefix(n);
    return prefix;
}
uint32_t number(string_view &s) {
    uint32_t result = 0;
    for (unsigned char c : take(s, 4))
        result = result * 256 + c;
    return result;
}
string encode64(string_view bytes) {
    unique_ptr<gchar, decltype(&g_free)> p(
        g_base64_encode(reinterpret_cast<const guchar *>(bytes.data()), bytes.size()), g_free);
    if (!p)
        throw bad_alloc();
    return p.get();
}
string decode64(string_view text) {
    checked(!text.empty() && text.size() <= chunk_size && text.size() % 4 == 0);
    gsize size = 0;
    unique_ptr<guchar, decltype(&g_free)> p(g_base64_decode(string(text).c_str(), &size), g_free);
    checked(bool(p));
    string result(reinterpret_cast<const char *>(p.get()), size);
    checked(encode64(result) == text);
    return result;
}

// Match aligned blocks of the new document at any byte offset of the old
// document. Hash collisions merely miss compression, never authorize a copy.
constexpr size_t block = 32;
uint32_t key(string_view s) {
    uint32_t h = 2166136261u;
    for (size_t i = 0; i < block; ++i)
        h = (h ^ static_cast<unsigned char>(s[i])) * 16777619u;
    return h;
}
string reverse_xml(string_view current, string_view previous) {
    size_t slots = 1;
    while (slots < current.size() / 16)
        slots *= 2;
    vector<uint32_t> table(slots, UINT32_MAX);
    for (size_t i = 0; i + block <= current.size(); i += block)
        table[key(current.substr(i)) & (slots - 1)] = uint32_t(i);
    string ops;
    number(ops, previous.size());
    auto insert = [&](size_t offset, size_t length) {
        if (!length)
            return;
        ops += 'I';
        number(ops, length);
        ops += previous.substr(offset, length);
    };
    size_t start = 0, pos = 0;
    while (pos + block <= previous.size()) {
        auto index = key(previous.substr(pos)) & (slots - 1);
        size_t source = table[index];
        if (source == UINT32_MAX || current.substr(source, block) != previous.substr(pos, block)) {
            ++pos;
            continue;
        }
        while (pos > start && source && previous[pos - 1] == current[source - 1]) {
            --pos;
            --source;
        }
        insert(start, pos - start);
        size_t length = block;
        while (source + length < current.size() && pos + length < previous.size() &&
               current[source + length] == previous[pos + length])
            ++length;
        ops += 'C';
        number(ops, source);
        number(ops, length);
        pos += length;
        start = pos;
        if (ops.size() >= previous.size())
            return {};
    }
    insert(start, previous.size() - start);
    if (ops.size() >= previous.size() || ops.size() > delivery::byte_limit)
        return {};
    return ops;
}
string apply_xml(string_view current, string_view ops) {
    size_t size = number(ops);
    checked(size > 0 && size <= delivery::byte_limit);
    string out;
    out.reserve(size);
    while (!ops.empty()) {
        auto type = take(ops, 1);
        checked(type == "C" || type == "I");
        size_t offset = type == "C" ? number(ops) : 0;
        size_t length = number(ops);
        checked(length && length <= size - out.size());
        if (type == "I")
            out += take(ops, length);
        else {
            checked(offset <= current.size() && length <= current.size() - offset);
            out += current.substr(offset, length);
        }
    }
    checked(out.size() == size);
    return out;
}
Raster pixels(const string &xml, int pad) {
    auto image = delivery::decode(xml, "svg");
    checked(pad >= 0 && pad < image.h);
    if (pad) {
        image.data.erase(image.data.begin(), image.data.begin() + image.w * pad);
        image.h -= pad;
    }
    return image;
}
} // namespace
string Portable::wrap() const {
    if (entries.empty())
        return xml;
    checked(xml.ends_with("</svg>") && entries.size() <= 100);
    string raw;
    number(raw, entries.size());
    for (const auto &entry : entries) {
        number(raw, entry.size());
        raw += entry;
    }
    auto seal = studio::hash(studio::hash(xml) + studio::hash(raw));
    string output = xml.substr(0, xml.size() - 6);
    output += open_tag;
    output += seal + "\">";
    constexpr auto bytes = chunk_size / 4 * 3;
    for (size_t i = 0; i < raw.size(); i += bytes) {
        output += "<pw:chunk>" + encode64(string_view(raw).substr(i, bytes)) + "</pw:chunk>";
        if (output.size() + close_tag.size() > delivery::byte_limit)
            throw runtime_error("local history exceeds 256 MiB, use a project");
    }
    output += close_tag;
    return output;
}

Portable Portable::split(string xml) {
    auto pos = xml.find(open_tag);
    if (pos == string::npos)
        return {std::move(xml), {}};
    string_view rest(xml);
    rest.remove_prefix(pos + open_tag.size());
    auto seal = take(rest, 64);
    checked(take(rest, 2) == "\">");
    string raw;
    while (rest.starts_with("<pw:chunk>")) {
        rest.remove_prefix(10);
        auto end = rest.find("</pw:chunk>");
        checked(end != string_view::npos && end <= chunk_size);
        raw += decode64(take(rest, end));
        rest.remove_prefix(11);
    }
    checked(rest == close_tag);
    Portable file{xml.substr(0, pos) + "</svg>", {}};
    checked(studio::hash(studio::hash(file.xml) + studio::hash(raw)) == seal);
    string_view stream(raw);
    auto count = number(stream);
    checked(count > 0 && count <= 100);
    for (uint32_t i = 0; i < count; ++i) {
        auto length = number(stream);
        auto entry = take(stream, length);
        checked(length > 73 && (entry[0] == 'P' || entry[0] == 'X' || entry[0] == 'S'));
        file.entries.emplace_back(entry);
    }
    checked(stream.empty());
    return file;
}
string Portable::push(string child, const string &mode, int pad, size_t depth,
                      bool allow_snapshot) {
    checked(depth >= 1 && depth <= 100);
    bool pixel = mode == "pixel-delta";
    if (entries.size() >= depth) {
        require(pixel, "xml-delta needs room for the complete previous history");
        auto keep = entries.begin() + (entries.size() - depth + 1);
        for (auto it = keep; it != entries.end(); ++it)
            require((*it)[0] == 'P', "cannot truncate history required by an XML recovery step");
        entries.erase(entries.begin(), keep);
    }
    string entry;
    if (pixel) {
        auto old = pixels(xml, 0);
        auto current = pixels(child, pad);
        auto patch = difference(old, current);
        entry = "P" + pixel_id(old);
        number(entry, pad);
        number(entry, patch.expanded);
        entry += patch.bytes;
    } else {
        auto ops = reverse_xml(child, xml);
        bool snapshot = ops.empty();
        require(!snapshot || allow_snapshot,
                "XML delta would exceed the source, use a project or --allow-snapshot");
        entry = (snapshot ? "S" : "X") + studio::hash(xml);
        number(entry, 0);
        const auto &data = snapshot ? xml : ops;
        number(entry, data.size());
        entry += gzip(data);
    }
    entries.push_back(std::move(entry));
    xml = std::move(child);
    return entries.back()[0] == 'S' ? "xml-snapshot" : mode;
}
string Portable::undo(bool exact) {
    checked(!entries.empty());
    auto entry = std::move(entries.back());
    entries.pop_back();
    string_view data(entry);
    auto kind = take(data, 1);
    auto expected = take(data, 64);
    auto pad = number(data), size = number(data);
    checked(pad <= 32767 && size <= delivery::byte_limit);
    if (kind == "P") {
        require(!exact, "UNDO_LEVEL_MISMATCH: only pixel recovery is available");
        auto image = pixels(xml, int(pad));
        checked(data.starts_with("PWDX1"));
        auto info = data.substr(5);
        checked(number(info) == size);
        apply_patch(image, string(data));
        checked(pixel_id(image) == expected);
        xml = delivery::build(image, "svg", "srgb8-exact").bytes;
    } else {
        checked(pad == 0 && data.starts_with("\x1f\x8b"));
        auto ops = unpack_svg(string(data));
        checked(ops.size() == size);
        xml = kind == "S" ? std::move(ops) : apply_xml(xml, ops);
        checked(studio::hash(xml) == expected);
        parse_svg(xml);
    }
    return wrap();
}
} // namespace pw::workspace
