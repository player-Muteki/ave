#pragma once
#include "cache.hpp"
#include "publish.hpp"
#include <filesystem>
#include <nlohmann/json.hpp>
#include <string_view>

namespace pw::studio {
using J = nlohmann::json;
namespace fs = std::filesystem;
inline constexpr size_t request_limit = 4u << 20;
// Idempotency records echo a whole prepare response, candidate diagnostics included, so a
// flagship-sized project must be able to read back what it wrote.
inline constexpr size_t record_limit = 16u << 20;
void require(bool ok, const std::string &message);
void fields(const J &, std::initializer_list<std::string_view> allowed);
void valid_name(const std::string &);
J parse_request(const std::string &, int depth_limit = 32);
std::string read_file(const fs::path &, size_t maxlen);

struct DiagnosticResult;
J audit_json(const Audit &, bool lock);
J diagnostic_json(const DiagnosticResult &);
void inspect_images(const Raster &, const Raster *, const J &, const std::string &,
                    const pw::Staging &, J &, unsigned, const Gate &);

struct JobResult {
    int code;
    J summary;
};
JobResult execute(const std::string &action, const std::string &raw, const fs::path &root,
                  const fs::path &out, FrameCache &, bool allow_draft_2_1 = false);
} // namespace pw::studio
