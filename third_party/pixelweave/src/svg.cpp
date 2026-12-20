#include "edit.hpp"
#include <algorithm>
#include <cctype>
#include <charconv>
#include <fstream>
#include <libxml/parser.h>
#include <memory>
#include <stdexcept>
#include <vector>
#include <zlib.h>

namespace pw {
using namespace std;
namespace {
constexpr size_t limit = 256u << 20;
const unordered_set<string> elements{
    "svg",      "defs",    "g",        "path",           "rect",           "circle", "ellipse",
    "line",     "polygon", "polyline", "linearGradient", "radialGradient", "stop",   "mask",
    "clipPath", "title",   "desc"};
const unordered_set<string> attributes{"id",
                                       "width",
                                       "height",
                                       "viewBox",
                                       "preserveAspectRatio",
                                       "version",
                                       "d",
                                       "points",
                                       "transform",
                                       "x",
                                       "y",
                                       "x1",
                                       "x2",
                                       "y1",
                                       "y2",
                                       "cx",
                                       "cy",
                                       "r",
                                       "rx",
                                       "ry",
                                       "fx",
                                       "fy",
                                       "fr",
                                       "opacity",
                                       "fill",
                                       "fill-opacity",
                                       "fill-rule",
                                       "stroke",
                                       "stroke-width",
                                       "stroke-linecap",
                                       "stroke-linejoin",
                                       "stroke-opacity",
                                       "stroke-miterlimit",
                                       "stroke-dasharray",
                                       "stroke-dashoffset",
                                       "shape-rendering",
                                       "gradientUnits",
                                       "gradientTransform",
                                       "spreadMethod",
                                       "offset",
                                       "stop-color",
                                       "stop-opacity",
                                       "mask",
                                       "mask-type",
                                       "maskUnits",
                                       "maskContentUnits",
                                       "clip-path",
                                       "clip-rule",
                                       "clipPathUnits"};
string str(const xmlChar *s) { return s ? reinterpret_cast<const char *>(s) : ""; }
string prop(xmlNode *node, const char *name) {
    auto value = xmlGetProp(node, BAD_CAST name);
    string out = str(value);
    xmlFree(value);
    return out;
}
int dimension(string value) {
    if (value.ends_with("px"))
        value.resize(value.size() - 2);
    int n = 0;
    auto [p, e] = from_chars(value.data(), value.data() + value.size(), n);
    if (e != errc{} || p != value.data() + value.size() || n < 1 || n > 32767)
        throw invalid_argument("SVG requires integer width and height in pixels (1..32767)");
    return n;
}
bool valid_id(string_view id) {
    return !id.empty() && id.size() <= 256 &&
           id.find_first_not_of(
               "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.-") == string::npos;
}
// Only literal fragment references are admitted. In particular, CSS escapes,
// stylesheets and cross-document links never reach the rendering backend.
void walk(xmlNode *node, Canvas &canvas, vector<string> &refs, const string &prefix, int depth) {
    if (depth > 96)
        throw invalid_argument("SVG nesting too deep");
    for (; node; node = node->next) {
        if (node->type == XML_COMMENT_NODE || node->type == XML_TEXT_NODE)
            continue;
        if (node->type != XML_ELEMENT_NODE || !node->ns ||
            str(node->ns->href) != "http://www.w3.org/2000/svg" || node->ns->prefix ||
            !elements.contains(str(node->name)))
            throw invalid_argument("unsupported SVG element: " + str(node->name));
        for (auto a = node->properties; a; a = a->next) {
            string key = str(a->name);
            if (a->ns || !attributes.contains(key))
                throw invalid_argument("unsupported SVG attribute: " + key);
            if (key == "d" || key == "points")
                continue;
            string v = prop(node, key.c_str());
            if (key == "id") {
                if (!valid_id(v) || !canvas.ids.insert(v).second)
                    throw invalid_argument("invalid or duplicate SVG id");
                if (!prefix.empty())
                    xmlSetProp(node, a->name, BAD_CAST(prefix + v).c_str());
            } else if (v.starts_with("url(#") && v.ends_with(')')) {
                string id = v.substr(5, v.size() - 6);
                if (!valid_id(id))
                    throw invalid_argument("invalid SVG reference");
                refs.push_back(id);
                if (!prefix.empty())
                    xmlSetProp(node, a->name, BAD_CAST("url(#" + prefix + id + ")").c_str());
            } else {
                transform(v.begin(), v.end(), v.begin(),
                          [](unsigned char c) { return char(tolower(c)); });
                if (v.find("url(") != string::npos || v.find_first_of("\\/:;@") != string::npos)
                    throw invalid_argument("only local url(#id) references are allowed");
            }
        }
        walk(node->children, canvas, refs, prefix, depth + 1);
    }
}
} // namespace

string load_svg(const filesystem::path &path) {
    if (!filesystem::is_regular_file(path))
        throw invalid_argument("expected a regular SVG file");
    auto length = filesystem::file_size(path);
    if (length > limit)
        throw invalid_argument("SVG file exceeds 256 MiB");
    ifstream in(path, ios::binary);
    if (!in)
        throw runtime_error("cannot open SVG");
    string bytes(length, '\0');
    if (!in.read(bytes.data(), bytes.size()))
        throw runtime_error("cannot read SVG");
    return unpack_svg(std::move(bytes));
}
string unpack_svg(string bytes) {
    if (bytes.size() > limit)
        throw invalid_argument("SVG file exceeds 256 MiB");
    if (!bytes.starts_with("\x1f\x8b"))
        return bytes;
    z_stream stream{};
    if (inflateInit2(&stream, 31) != Z_OK)
        throw runtime_error("gzip initialization failed");
    unique_ptr<z_stream, decltype(&inflateEnd)> guard(&stream, inflateEnd);
    stream.next_in = reinterpret_cast<Bytef *>(bytes.data());
    stream.avail_in = bytes.size();
    string xml;
    int code = Z_OK;
    while (code == Z_OK) {
        char chunk[65536];
        stream.next_out = reinterpret_cast<Bytef *>(chunk);
        stream.avail_out = sizeof(chunk);
        code = inflate(&stream, Z_NO_FLUSH);
        xml.append(chunk, sizeof(chunk) - stream.avail_out);
        if (xml.size() > limit)
            throw invalid_argument("expanded SVG exceeds 256 MiB");
    }
    if (code != Z_STREAM_END || stream.avail_in)
        throw invalid_argument("invalid or trailing gzip data");
    return xml;
}
Canvas parse_svg(string xml, const string &prefix) {
    if (xml.size() > limit || xml.find('\0') != string::npos || xml.find("<!") != string::npos ||
        xml.find("<?") != string::npos)
        throw invalid_argument(
            "expected plain SVG without declarations, DTD or comments, up to 256 MiB");
    unique_ptr<xmlDoc, decltype(&xmlFreeDoc)> doc(
        xmlReadMemory(xml.data(), int(xml.size()), nullptr, "UTF-8",
                      XML_PARSE_NONET | XML_PARSE_NOERROR | XML_PARSE_NOWARNING |
                          XML_PARSE_COMPACT | XML_PARSE_HUGE),
        xmlFreeDoc);
    auto root = doc ? xmlDocGetRootElement(doc.get()) : nullptr;
    if (!root || str(root->name) != "svg")
        throw invalid_argument("invalid SVG root");
    Canvas canvas{dimension(prop(root, "width")), dimension(prop(root, "height")), {}, {}};
    if (int64_t(canvas.w) * canvas.h > 16777216)
        throw invalid_argument("canvas exceeds 16,777,216 pixels");
    vector<string> refs;
    walk(root, canvas, refs, prefix, 0);
    for (auto &id : refs)
        if (!canvas.ids.contains(id))
            throw invalid_argument("missing SVG reference: " + id);
    if (prefix.empty())
        canvas.svg = std::move(xml);
    else {
        unique_ptr<xmlBuffer, decltype(&xmlBufferFree)> buffer(xmlBufferCreate(), xmlBufferFree);
        if (!buffer || xmlNodeDump(buffer.get(), doc.get(), root, 0, 0) < 0)
            throw runtime_error("cannot serialize SVG");
        canvas.svg = str(xmlBufferContent(buffer.get()));
    }
    return canvas;
}
} // namespace pw
