#include "svg_safety.hpp"
#include "delivery/delivery.hpp"
#include "edit.hpp"
#include "weave.hpp"
#include <algorithm>
#include <array>
#include <charconv>
#include <cmath>
#include <functional>
#include <libxml/parser.h>
#include <libxml/tree.h>
#include <memory>

namespace pw::direct {
namespace {
using namespace std;

constexpr int kMaxSvgDepth = 96;

string_view xsv(const xmlChar *s) { return s ? string_view(reinterpret_cast<const char *>(s)) : string_view{}; }
string xstr(const xmlChar *s) { return s ? string(reinterpret_cast<const char *>(s)) : string{}; }

inline char ascii_lower(unsigned char c) {
    return (c >= 'A' && c <= 'Z') ? char(c + ('a' - 'A')) : char(c);
}

bool starts_with_icase(string_view haystack, string_view prefix_lower) {
    if (haystack.size() < prefix_lower.size())
        return false;
    for (size_t i = 0; i < prefix_lower.size(); ++i)
        if (ascii_lower(static_cast<unsigned char>(haystack[i])) != prefix_lower[i])
            return false;
    return true;
}

bool equals_icase(string_view a, string_view lower_b) {
    return a.size() == lower_b.size() && starts_with_icase(a, lower_b);
}

size_t find_icase(string_view haystack, string_view needle_lower, size_t start = 0) {
    if (needle_lower.empty())
        return start <= haystack.size() ? start : string_view::npos;
    if (start + needle_lower.size() > haystack.size())
        return string_view::npos;
    const char first = needle_lower[0];
    const size_t limit = haystack.size() - needle_lower.size();
    for (size_t i = start; i <= limit; ++i) {
        if (ascii_lower(static_cast<unsigned char>(haystack[i])) != first)
            continue;
        bool match = true;
        for (size_t j = 1; j < needle_lower.size(); ++j) {
            if (ascii_lower(static_cast<unsigned char>(haystack[i + j])) != needle_lower[j]) {
                match = false;
                break;
            }
        }
        if (match)
            return i;
    }
    return string_view::npos;
}

bool is_ns_terminator(char c) {
    return c == '"' || c == '\'' || c == '>' || c == ' ' || c == '\t' || c == '\r' || c == '\n';
}

bool has_dangerous_pattern(string_view xml, string &node_out, string &reason_out) {
    if (find_icase(xml, "<!doctype") != string_view::npos ||
        find_icase(xml, "<!entity") != string_view::npos ||
        find_icase(xml, "<?xml-stylesheet") != string_view::npos) {
        node_out = "doctype";
        reason_out = "DTD, ENTITY, or stylesheet processing instruction forbidden";
        return true;
    }
    if (xml.find("<!--") != string_view::npos) {
        node_out = "comment";
        reason_out = "XML comments are not permitted in clean direct-edit inputs";
        return true;
    }
    static constexpr array<string_view, 11> kBadTokens = {
        "<script", "<foreignobject", "<image", "javascript:", "data:",
        "file://", "https://",       "http://", "xlink:href", "xmlns:xlink",
        "onload="};
    static constexpr string_view kAllowedSvgNs = "http://www.w3.org/2000/svg";
    for (string_view bad : kBadTokens) {
        if (bad == "http://") {
            size_t pos = 0;
            while ((pos = find_icase(xml, "http://", pos)) != string_view::npos) {
                string_view tail = xml.substr(pos);
                bool ok = starts_with_icase(tail, kAllowedSvgNs);
                if (ok && tail.size() > kAllowedSvgNs.size())
                    ok = is_ns_terminator(tail[kAllowedSvgNs.size()]);
                if (!ok) {
                    node_out = "url";
                    reason_out = "external http:// reference forbidden";
                    return true;
                }
                pos += kAllowedSvgNs.size();
            }
            continue;
        }
        if (find_icase(xml, bad) != string_view::npos) {
            node_out = string(bad);
            reason_out = "forbidden active, raster, or external construct: " + string(bad);
            return true;
        }
    }
    return false;
}

bool contains_legacy_history(string_view xml, string &first_node, string &reason) {
    if (xml.find("<desc>pixelweave-v0.1 ") != string_view::npos ||
        xml.find("<desc>pixelweave-v0.2-") != string_view::npos ||
        xml.find("<desc>pw-u ") != string_view::npos ||
        xml.find("<desc>pixelweave-local-history") != string_view::npos) {
        first_node = "desc";
        reason = "legacy embedded Pixelweave history detected";
        return true;
    }
    if (find_icase(xml, "<metadata") != string_view::npos) {
        first_node = "metadata";
        reason = "private metadata element detected";
        return true;
    }
    if (find_icase(xml, "<desc") != string_view::npos) {
        first_node = "desc";
        reason = "private description element detected";
        return true;
    }
    return false;
}

int parse_dim_attr(xmlNodePtr root, const char *attr_name) {
    unique_ptr<xmlChar, decltype(xmlFree)> val(
        xmlGetProp(root, reinterpret_cast<const xmlChar *>(attr_name)), xmlFree);
    if (!val)
        return 0;
    string_view s = xsv(val.get());
    while (!s.empty() && (s.front() == ' ' || s.front() == '\t'))
        s.remove_prefix(1);
    double v = 0.0;
    auto [end, ec] = from_chars(s.data(), s.data() + s.size(), v);
    if (ec != errc{} || !isfinite(v) || v <= 0.0 || v > 32767.0)
        return 0;
    string_view rem(end, size_t((s.data() + s.size()) - end));
    while (!rem.empty() && (rem.back() == ' ' || rem.back() == '\t'))
        rem.remove_suffix(1);
    if (!rem.empty() && rem != "px")
        return 0;
    return int(lround(v));
}

void populate_dimensions(xmlNodePtr root, int &w_out, int &h_out) {
    w_out = parse_dim_attr(root, "width");
    h_out = parse_dim_attr(root, "height");
    if (w_out > 0 && h_out > 0)
        return;
    unique_ptr<xmlChar, decltype(xmlFree)> vb(
        xmlGetProp(root, reinterpret_cast<const xmlChar *>("viewBox")), xmlFree);
    if (!vb)
        return;
    string_view s = xsv(vb.get());
    array<double, 4> nums{};
    int count = 0;
    while (!s.empty() && count < 4) {
        while (!s.empty() && (s.front() == ' ' || s.front() == '\t' || s.front() == ','))
            s.remove_prefix(1);
        if (s.empty())
            break;
        double v = 0.0;
        auto [end, ec] = from_chars(s.data(), s.data() + s.size(), v);
        if (ec != errc{} || !isfinite(v))
            break;
        nums[size_t(count++)] = v;
        s.remove_prefix(size_t(end - s.data()));
    }
    if (count == 4 && nums[2] > 0.0 && nums[3] > 0.0 && nums[2] <= 32767.0 && nums[3] <= 32767.0) {
        if (w_out <= 0)
            w_out = int(lround(nums[2]));
        if (h_out <= 0)
            h_out = int(lround(nums[3]));
    }
}

} // namespace

SvgSafetyReport check_svg_xml_safety(string_view xml) {
    SvgSafetyReport rep;
    if (xml.empty() || xml.size() > delivery::byte_limit) {
        rep.error_code = "DANGEROUS_INPUT";
        rep.first_node = "svg";
        rep.reason = "empty or oversized SVG (>256 MiB)";
        return rep;
    }
    if (xml.find('\0') != string_view::npos) {
        rep.error_code = "DANGEROUS_INPUT";
        rep.first_node = "svg";
        rep.reason = "NUL byte forbidden in SVG";
        return rep;
    }
    if (has_dangerous_pattern(xml, rep.first_node, rep.reason)) {
        rep.error_code = "DANGEROUS_INPUT";
        return rep;
    }
    if (contains_legacy_history(xml, rep.first_node, rep.reason)) {
        rep.has_legacy_history = true;
        rep.error_code = "HISTORY_PRESENT";
        return rep;
    }

    unique_ptr<xmlDoc, decltype(&xmlFreeDoc)> doc(
        xmlReadMemory(xml.data(), int(xml.size()), nullptr, "UTF-8",
                      XML_PARSE_NONET | XML_PARSE_NOERROR | XML_PARSE_NOWARNING |
                          XML_PARSE_COMPACT | XML_PARSE_HUGE),
        xmlFreeDoc);
    if (!doc) {
        rep.error_code = "DANGEROUS_INPUT";
        rep.first_node = "svg";
        rep.reason = "malformed XML";
        return rep;
    }
    xmlNodePtr root = xmlDocGetRootElement(doc.get());
    if (!root || xsv(root->name) != "svg") {
        rep.error_code = "DANGEROUS_INPUT";
        rep.first_node = root ? xstr(root->name) : "root";
        rep.reason = "root element must be <svg>";
        return rep;
    }
    populate_dimensions(root, rep.width, rep.height);

    size_t elem_count = 0;
    size_t nested_svg = 0;
    string bad_attr;
    function<bool(xmlNodePtr, int)> scan = [&](xmlNodePtr node, int depth) -> bool {
        if (depth > kMaxSvgDepth) {
            rep.error_code = "DANGEROUS_INPUT";
            rep.first_node = node ? xstr(node->name) : "svg";
            rep.reason = "SVG element nesting depth exceeds limit (96)";
            return false;
        }
        for (xmlNodePtr cur = node; cur; cur = cur->next) {
            if (cur->type != XML_ELEMENT_NODE)
                continue;
            ++elem_count;
            string_view tag = xsv(cur->name);
            if (depth > 0 && equals_icase(tag, "svg"))
                ++nested_svg;
            if (equals_icase(tag, "script") || equals_icase(tag, "image") ||
                equals_icase(tag, "foreignobject") || equals_icase(tag, "iframe") ||
                equals_icase(tag, "use") || equals_icase(tag, "a")) {
                rep.error_code = "DANGEROUS_INPUT";
                rep.first_node = string(tag);
                rep.reason = "forbidden SVG element: " + string(tag);
                return false;
            }
            for (xmlAttrPtr a = cur->properties; a; a = a->next) {
                string_view k = xsv(a->name);
                if (starts_with_icase(k, "on") || equals_icase(k, "href")) {
                    bad_attr = string(tag) + "@" + string(k);
                    return false;
                }
            }
            if (cur->children && !scan(cur->children, depth + 1))
                return false;
        }
        return true;
    };
    if (!scan(root, 0)) {
        if (!bad_attr.empty()) {
            rep.error_code = "DANGEROUS_INPUT";
            rep.first_node = bad_attr;
            rep.reason = "forbidden event handler or href attribute";
        }
        return rep;
    }
    if (nested_svg > 0) {
        rep.has_legacy_history = true;
        rep.error_code = "HISTORY_PRESENT";
        rep.first_node = "svg";
        rep.reason = "nested <svg> container detected (possible embedded legacy original)";
        return rep;
    }

    rep.element_count = elem_count;
    rep.safe = true;
    return rep;
}

SvgSafetyReport check_svg_bytes_safety(string_view raw_bytes, string *unpacked_xml_out) {
    SvgSafetyReport rep;
    if (raw_bytes.empty() || raw_bytes.size() > delivery::byte_limit) {
        rep.error_code = "DANGEROUS_INPUT";
        rep.first_node = "file";
        rep.reason = "empty or oversized SVG container";
        return rep;
    }
    bool compressed = raw_bytes.starts_with("\x1f\x8b");
    if (!compressed) {
        rep = check_svg_xml_safety(raw_bytes);
        rep.compressed = false;
        return rep;
    }
    string xml;
    try {
        xml = unpack_svg(string(raw_bytes));
    } catch (const exception &e) {
        rep.compressed = true;
        rep.error_code = "DANGEROUS_INPUT";
        rep.first_node = "gzip";
        rep.reason = e.what();
        return rep;
    }
    rep = check_svg_xml_safety(xml);
    rep.compressed = true;
    if (unpacked_xml_out && rep.safe)
        *unpacked_xml_out = std::move(xml);
    return rep;
}

} // namespace pw::direct
