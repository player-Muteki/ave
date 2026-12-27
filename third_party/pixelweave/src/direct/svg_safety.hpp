#pragma once
#include <string>
#include <string_view>

namespace pw::direct {

struct SvgSafetyReport {
    bool safe = false;
    bool has_legacy_history = false;
    bool compressed = false;
    int width = 0;
    int height = 0;
    size_t element_count = 0;
    std::string error_code; // "", "DANGEROUS_INPUT", "HISTORY_PRESENT", "INVALID_SVG"
    std::string first_node;
    std::string reason;
};

// Inspect unpacked SVG XML for forbidden active/external/embedded-raster/history constructs.
SvgSafetyReport check_svg_xml_safety(std::string_view xml);

// Inspect raw SVG or SVGZ file bytes for safety. If `unpacked_xml_out` is non-null and the input
// was gzip-compressed, receives the unpacked XML so callers avoid decompressing a second time.
SvgSafetyReport check_svg_bytes_safety(std::string_view raw_bytes,
                                       std::string *unpacked_xml_out = nullptr);

} // namespace pw::direct
