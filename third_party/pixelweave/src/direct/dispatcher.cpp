#include "dispatcher.hpp"
#include "weave.hpp"
#include "edit.hpp"
#include "workspace/delta.hpp"
#include "canonical_json.hpp"
#include "cli_path.hpp"
#include "direct/faults.hpp"
#include <algorithm>
#include <charconv>
#include <limits>
#include <optional>
#include <set>

#ifndef PW_DIRECT_CONTRACT
#define PW_DIRECT_CONTRACT "0000000000000000000000000000000000000000000000000000000000000000"
#endif
#ifndef PW_DIRECT4_CONTRACT
#define PW_DIRECT4_CONTRACT "0000000000000000000000000000000000000000000000000000000000000000"
#endif

namespace pw::direct {
using namespace std;
using studio::J;

namespace {

constexpr size_t kLineLimit = 8u << 20;
constexpr size_t kBatchLimit = 32;

// The error envelope follows the contract version of the request that produced it.
thread_local int g_report_ver = 1;
const char *report_schema_now() {
    if (g_report_ver == 4) return kDirectReportSchema4;
    if (g_report_ver == 3) return kDirectReportSchema3;
    if (g_report_ver == 2) return kDirectReportSchema2;
    return kDirectReportSchema;
}
int schema_version_of(const J &req) {
    if (req.is_object() && req.contains("schema") && req.at("schema").is_string()) {
        const auto &s = req.at("schema").get_ref<const string &>();
        if (s == kDirectSchema4) return 4;
        if (s == kDirectSchema3) return 3;
        if (s == kDirectSchema2) return 2;
    }
    return 1;
}

struct ScopedReportVersion {
    explicit ScopedReportVersion(int v) : previous(g_report_ver) { g_report_ver = v; }
    ~ScopedReportVersion() { g_report_ver = previous; }
    int previous;
};

DispatchResult invoke_direct(const function<J()> &fn,
                             const function<const char *()> &schema_fn = {}) {
    auto envelope_schema = [&]() -> const char * {
        const char *s = schema_fn ? schema_fn() : nullptr;
        return s ? s : report_schema_now();
    };
    try {
        return {0, fn()};
    } catch (const DirectError &e) {
        J err = {{"schema", envelope_schema()},
                 {"status", e.extra.value("status", e.exit_code == 4 ? "review"
                                                    : e.exit_code == 6 ? "cancelled"
                                                                       : "failed")},
                 {"publicReady", false},
                 {"exitCode", e.exit_code},
                 {"reason", e.code},
                 {"message", e.what()}};
        if (e.extra.is_object()) {
            for (const auto &it : e.extra.items())
                if (!err.contains(it.key()))
                    err[it.key()] = it.value();
        }
        return {e.exit_code, std::move(err)};
    } catch (const FaultInjected &e) {
        return {1,
                {{"schema", envelope_schema()},
                 {"status", "failed"},
                 {"publicReady", false},
                 {"exitCode", 1},
                 {"reason", "RUNTIME_ERROR"},
                 {"fault", e.fault},
                 {"message", e.what()}}};
    } catch (const delivery::Refusal &e) {
        J err = {{"schema", envelope_schema()},
                 {"status", "failed"},
                 {"publicReady", false},
                 {"exitCode", 3},
                 {"reason", e.reason},
                 {"message", e.what()}};
        if (e.x >= 0 && e.y >= 0)
            err["targetRect"] = {e.x, e.y, 1, 1};
        return {3, std::move(err)};
    } catch (const J::exception &e) {
        return {2,
                {{"schema", envelope_schema()},
                 {"status", "failed"},
                 {"publicReady", false},
                 {"exitCode", 2},
                 {"reason", "INVALID_INPUT"},
                 {"message", e.what()}}};
    } catch (const invalid_argument &e) {
        return {2,
                {{"schema", envelope_schema()},
                 {"status", "failed"},
                 {"publicReady", false},
                 {"exitCode", 2},
                 {"reason", "INVALID_INPUT"},
                 {"message", e.what()}}};
    } catch (const exception &e) {
        return {1,
                {{"schema", envelope_schema()},
                 {"status", "failed"},
                 {"publicReady", false},
                 {"exitCode", 1},
                 {"reason", "RUNTIME_ERROR"},
                 {"message", e.what()}}};
    }
}

void reject_legacy_request(const J &req) {
    if (!req.is_object())
        throw DirectError(2, "INVALID_INPUT", "request must be a JSON object");
    if (req.contains("schema") && req.at("schema").is_string()) {
        string s = req.at("schema").get<string>();
        if (s == "pixelweave/0.1" || s == "pixelweave/0.2-draft.1" || s == "pixelweave/0.2-draft.2") {
            throw DirectError(
                2, "INVALID_INPUT",
                "legacy protocol '" + s +
                    "' is rejected on the 0.1.9 direct-edit entry; migrate to "
                    "pixelweave/direct-edit/0.1-draft.1 using `pixelweave direct migrate`");
        }
    }
    if (req.contains("operations")) {
        throw DirectError(
            2, "INVALID_INPUT",
            "legacy 'operations' request rejected on 0.1.9 direct-edit entry; use 'changes'");
    }
    if (req.contains("overlay") || req.contains("mode") || req.contains("direct")) {
        throw DirectError(2, "INVALID_INPUT",
                          "legacy overlay/layered/direct flags are forbidden in 0.1.9 direct-edit");
    }
}

fs::path resolve_safe_child(const fs::path &root, const string &name) {
    if (!valid_direct_id(name))
        throw DirectError(2, "INVALID_INPUT", "invalid child identifier: " + name);
    fs::path p = root / name;
    return p;
}

fs::path resolve_safe_file(const fs::path &root, const string &filename) {
    studio::valid_name(filename);
    return root / filename;
}

J rpc_error(const J &id, int code, const char *message, const J &data = nullptr) {
    J e = {{"code", code}, {"message", message}};
    if (!data.is_null())
        e["data"] = data;
    return {{"jsonrpc", "2.0"}, {"id", id}, {"error", std::move(e)}};
}

bool valid_rpc_id(const J &id) {
    if (id.is_string())
        return id.get_ref<const string &>().size() <= 256;
    if (id.is_null())
        return true;
    if (id.is_number_integer())
        return true;
    return false;
}

} // namespace

J Dispatcher::capabilities() {
    return {{"name", "pixelweave"},
            {"version", PW_VERSION},
            {"protocol", kDirectSchema},
            {"reportSchema", kDirectReportSchema},
            {"contractSha256", PW_DIRECT_CONTRACT},
            {"contract4Sha256", PW_DIRECT4_CONTRACT},
            {"writeMethods", J::array({"edit"})},
            {"protocol4", kDirectSchema4},
            {"reportSchema4", kDirectReportSchema4},
            {"protocol3", kDirectSchema3},
            {"reportSchema3", kDirectReportSchema3},
            {"readMethods",
             J::array({"capabilities", "observe", "verify", "audit"})},
            {"fileHelperMethods", J::array({"convert", "render"})},
            {"methods",
             J::array({"capabilities", "convert", "observe", "edit", "verify", "render", "audit"})},
            {"inputFormats", J::array({"png", "jpeg", "svg", "svgz"})},
            {"formats", J::array({"svg", "svgz", "png"})},
            {"orders", J::array({"color", "bands"})},
            {"precisions", J::array({"srgb8-exact", "srgb8-derived", "native"})},
            {"privacyModes", J::array({"clean", "redacted"})},
            {"limits",
             {{"pixels", 16777216},
              {"side", 32767},
              {"requestBytes", studio::request_limit},
              {"maxSvgBytes", delivery::byte_limit},
              {"candidates", 4}}}};
}

J Dispatcher::mcp_tools_list() {
    // EXACTLY ONE visual write tool (`edit`) + strictly read-only inspection tools.
    J id_def = {{"type", "string"}, {"pattern", "^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$"}};
    J base_schema = {{"type", "object"},
                     {"additionalProperties", false},
                     {"properties",
                      {{"project", id_def},
                       {"revision", id_def},
                       {"epoch", {{"type", "integer"}, {"minimum", 0}}}}},
                     {"required", {"project", "revision", "epoch"}}};
    J edit_schema = {
        {"type", "object"},
        {"oneOf",
         {{{"type", "object"},
           {"additionalProperties", false},
           {"properties",
            {{"schema", {{"const", kDirectSchema}}},
             {"phase", {{"const", "prepare"}}},
             {"requestId", id_def},
             {"base", base_schema},
             {"intent", {{"type", "string"}, {"minLength", 1}, {"maxLength", 512}}},
             {"selection",
              {{"type", "object"},
               {"additionalProperties", false},
               {"properties",
                {{"bounds", {{"type", "array"}, {"minItems", 4}, {"maxItems", 4}}},
                 {"mask", id_def},
                 {"protect", id_def}}},
               {"required", {"bounds", "mask", "protect"}}}},
             {"changes",
              {{"type", "array"},
               {"minItems", 1},
               {"maxItems", 16},
               {"items",
                {{"type", "object"},
                 {"additionalProperties", false},
                 {"properties",
                  {{"kind",
                    {{"enum",
                      {"erase", "repair", "shape", "recolor", "warp", "synthesize",
                       "integrate"}}}},
                   {"guide", id_def},
                   {"material", id_def}}},
                 {"required", {"kind", "guide"}}}}}},
             {"candidates", {{"type", "integer"}, {"minimum", 1}, {"maximum", 4}}},
             {"output",
              {{"type", "object"},
               {"additionalProperties", false},
               {"properties",
                {{"format", {{"enum", {"svg", "svgz", "png"}}}},
                 {"precision", {{"enum", {"srgb8-exact", "srgb8-derived", "native", "vector"}}}},
                 {"privacy", {{"enum", {"clean", "redacted"}}}}}},
               {"required", {"format", "precision", "privacy"}}}}}},
           {"required",
            {"schema", "phase", "requestId", "base", "intent", "selection", "changes", "candidates",
             "output"}}},
          {{"type", "object"},
           {"additionalProperties", false},
           {"properties",
            {{"schema", {{"const", kDirectSchema}}},
             {"phase", {{"const", "commit"}}},
             {"requestId", id_def},
             {"base", base_schema},
             {"preparedRequestId", id_def},
             {"candidate", id_def},
             {"decisionRef", id_def}}},
           {"required",
            {"schema", "phase", "requestId", "base", "preparedRequestId", "candidate",
             "decisionRef"}}}}}};

    // 0.2.0 contract branches: draft (in-memory previews) -> prepare -> commit.
    {
        const J &legacy = edit_schema["oneOf"][0];
        J selection20 = legacy["properties"]["selection"];
        J output20 = legacy["properties"]["output"];
        J change20 = J::object();
        change20["type"] = "object";
        change20["additionalProperties"] = false;
        change20["properties"] = J::object();
        change20["properties"]["id"] = id_def;
        change20["properties"]["kind"] = {
            {"enum", J::array({"vector", "mesh_warp", "repair", "adjust", "shape", "synthesize",
                               "integrate", "erase", "recolor", "warp"})}};
        change20["properties"]["mask"] = id_def;
        change20["properties"]["guide"] = {
            {"oneOf", J::array({id_def, J{{"type", "object"}}})}};
        change20["properties"]["material"] = id_def;
        change20["required"] = J::array({"kind", "guide"});
        J changes20 = {{"type", "array"},
                       {"minItems", 1},
                       {"maxItems", 32},
                       {"items", change20}};
        J preview20 = J::object();
        preview20["type"] = "object";
        preview20["additionalProperties"] = false;
        preview20["properties"] = {
            {"includeStepPreviews", {{"type", "boolean"}}},
            {"roi", {{"type", "array"}, {"minItems", 4}, {"maxItems", 4}}},
            {"zoom", {{"type", "integer"}, {"minimum", 1}, {"maximum", 16}}},
            {"returnInlineImages", {{"type", "boolean"}}},
            {"maxImageBytes", {{"type", "integer"}, {"minimum", 16384}, {"maximum", 4194304}}}};
        auto phase_branch = [&](const char *phase) {
            J branch = J::object();
            branch["type"] = "object";
            branch["additionalProperties"] = false;
            branch["properties"] = {
                {"schema", {{"const", kDirectSchema2}}},
                {"phase", {{"const", phase}}},
                {"requestId", id_def},
                {"base", base_schema},
                {"intent", {{"type", "string"}, {"minLength", 1}, {"maxLength", 512}}},
                {"selection", selection20},
                {"changes", changes20},
                {"output", output20},
                {"preview", preview20}};
            return branch;
        };
        J draft20 = phase_branch("draft");
        draft20["properties"]["variant"] = {{"type", "integer"}, {"minimum", 0}, {"maximum", 3}};
        draft20["required"] = J::array({"schema", "phase", "requestId", "base", "intent",
                                        "selection", "changes", "output"});
        J prepare20 = phase_branch("prepare");
        prepare20["properties"]["candidates"] = {{"type", "integer"}, {"minimum", 1},
                                                 {"maximum", 4}};
        prepare20["required"] = J::array({"schema", "phase", "requestId", "base", "intent",
                                          "selection", "changes", "candidates", "output"});
        J commit20 = J::object();
        commit20["type"] = "object";
        commit20["additionalProperties"] = false;
        commit20["properties"] = {
            {"schema", {{"const", kDirectSchema2}}},
            {"phase", {{"const", "commit"}}},
            {"requestId", id_def},
            {"base", base_schema},
            {"preparedRequestId", id_def},
            {"candidate", id_def},
            {"decisionRef", id_def}};
        commit20["required"] = J::array({"schema", "phase", "requestId", "base",
                                         "preparedRequestId", "candidate", "decisionRef"});
        edit_schema["oneOf"].push_back(draft20);
        edit_schema["oneOf"].push_back(prepare20);
        edit_schema["oneOf"].push_back(commit20);

        J change30 = change20;
        change30["properties"]["kind"] = {
            {"enum", J::array({"pixel_patch", "vector", "diffusion_curves", "sculpt", "mesh_warp",
                               "texture_transfer", "repair", "adjust", "shape", "synthesize",
                               "integrate", "erase", "recolor", "warp"})}};
        J changes30 = {{"type", "array"}, {"minItems", 1}, {"maxItems", 32}, {"items", change30}};
        auto phase30 = [&](const char *phase) {
            J b = phase_branch(phase);
            b["properties"]["schema"] = {{"const", kDirectSchema3}};
            b["properties"]["changes"] = changes30;
            return b;
        };
        J draft30 = phase30("draft");
        draft30["properties"]["variant"] = {{"type", "integer"}, {"minimum", 0}, {"maximum", 3}};
        draft30["required"] = draft20["required"];
        J prepare30 = phase30("prepare");
        prepare30["properties"]["candidates"] = {{"type", "integer"}, {"minimum", 1}, {"maximum", 4}};
        prepare30["required"] = prepare20["required"];
        J commit30 = commit20;
        commit30["properties"]["schema"] = {{"const", kDirectSchema3}};
        edit_schema["oneOf"].push_back(draft30);
        edit_schema["oneOf"].push_back(prepare30);
        edit_schema["oneOf"].push_back(commit30);

        J output40 = output20;
        output40["properties"]["precision"] = {
            {"enum", J::array({"srgb8-derived", "srgb8-exact", "native"})}};
        output40["properties"]["order"] = {{"enum", J::array({"color", "bands"})}};
        output40["required"] = J::array({"format"});
        J preview40 = preview20;
        preview40["properties"]["includeContext"] = {{"type", "boolean"}};
        auto phase40 = [&](const char *phase) {
            J b = phase30(phase);
            b["properties"]["schema"] = {{"const", kDirectSchema4}};
            b["properties"]["output"] = output40;
            b["properties"]["preview"] = preview40;
            return b;
        };
        J draft40 = phase40("draft");
        draft40["properties"]["variant"] = {{"type", "integer"}, {"minimum", 0}, {"maximum", 3}};
        draft40["required"] = draft20["required"];
        J prepare40 = phase40("prepare");
        prepare40["properties"]["candidates"] = {{"type", "integer"}, {"minimum", 1}, {"maximum", 4}};
        prepare40["required"] = prepare20["required"];
        J commit40 = commit30;
        commit40["properties"]["schema"] = {{"const", kDirectSchema4}};
        commit40["properties"]["deliverDir"] = {
            {"type", "string"}, {"minLength", 1}, {"maxLength", 180}};
        commit40["properties"]["compress"] = {{"type", "boolean"}};
        edit_schema["oneOf"].push_back(draft40);
        edit_schema["oneOf"].push_back(prepare40);
        edit_schema["oneOf"].push_back(commit40);
    }

    J audit_project_schema = {
        {"type", "object"},
        {"additionalProperties", false},
        {"properties",
         {{"project", id_def},
          {"file", {{"type", "string"}, {"minLength", 1}, {"maxLength", 180}}},
          {"format", {{"enum", {"svg", "svgz", "png"}}}},
          {"precision", {{"enum", {"srgb8-exact", "srgb8-derived", "native"}}}},
          {"privacy", {{"enum", {"clean", "redacted"}}}},
          {"revision", id_def}}},
        {"required", {"project", "file", "format", "precision", "privacy"}}};
    J audit_standalone_schema = {
        {"type", "object"},
        {"additionalProperties", false},
        {"properties",
         {{"file", {{"type", "string"}, {"minLength", 1}, {"maxLength", 180}}},
          {"reference", {{"type", "string"}, {"minLength", 1}, {"maxLength", 180}}},
          {"format", {{"enum", {"svg", "svgz", "png"}}}},
          {"precision", {{"enum", {"srgb8-exact", "srgb8-derived", "native"}}}}}},
        {"required", {"file", "reference"}}};

    return {
        {"tools",
         {{{"name", "edit"},
           {"description",
            "Sole project-ledger visual write tool for Pixelweave lossless pixel-SVG projects. "
            "phase=draft returns in-memory previews (0.4 emits side-by-side compare-roi.png and "
            "optional context-1x.png) without mutating the ledger; phase=prepare produces "
            "auditable candidates with 10 diagnostic checks; phase=commit publishes a "
            "host-authorized candidate (0.4 supports output.order=color|bands and commit "
            "deliverDir/compress for atomic 4-artifact bundle delivery; backwards compatible with "
            "0.3/0.2/0.1-draft.1)."},
           {"inputSchema", edit_schema},
           {"annotations",
            {{"readOnlyHint", false}, {"destructiveHint", false}, {"idempotentHint", true}}}},
          {{"name", "observe"},
           {"description",
            "Read-only inspection of a Pixelweave project state, revision, epoch, spanCount, "
            "registered masks/guides, ROI metrics, contour/skeleton geometry, optional zoomed "
            "preview image, and optional pixelValues matrix."},
           {"inputSchema",
            {{"type", "object"},
             {"additionalProperties", false},
             {"properties", {{"project", id_def}, {"view", {{"type", "object"}}}}},
             {"required", {"project"}}}},
           {"annotations", {{"readOnlyHint", true}, {"destructiveHint", false}}}},
          {{"name", "verify"},
           {"description",
            "Read-only verification of a prepared candidate or current project revision."},
           {"inputSchema",
            {{"type", "object"},
             {"additionalProperties", false},
             {"properties", {{"project", id_def}, {"revision", id_def}}},
             {"required", {"project"}}}},
           {"annotations", {{"readOnlyHint", true}, {"destructiveHint", false}}}},
          {{"name", "audit"},
           {"description",
            "Read-only independent audit of a delivered SVG/SVGZ/PNG file against either a "
            "project revision or a standalone reference PNG/JPEG image."},
           {"inputSchema",
            {{"type", "object"},
             {"oneOf", J::array({audit_project_schema, audit_standalone_schema})}}},
           {"annotations", {{"readOnlyHint", true}, {"destructiveHint", false}}}},
          {{"name", "convert"},
           {"description",
            "Convert a PNG or JPEG image into a clean zero-history pure-vector SVG/SVGZ (modes: "
            "spans, exact, trace, gradient; order: color or bands) inside the workspace root. "
            "Writes an output file and refuses to overwrite existing files unless force=true."},
           {"inputSchema",
            {{"type", "object"},
             {"additionalProperties", false},
             {"properties",
              {{"input", {{"type", "string"}, {"minLength", 1}, {"maxLength", 180}}},
               {"output", {{"type", "string"}, {"minLength", 1}, {"maxLength", 180}}},
               {"mode", {{"enum", {"spans", "exact", "trace", "gradient"}}}},
               {"order", {{"enum", {"color", "bands"}}}},
               {"force", {{"type", "boolean"}}}}},
             {"required", {"input", "output"}}}},
           {"annotations",
            {{"readOnlyHint", false}, {"destructiveHint", false}, {"idempotentHint", true}}}},
          {{"name", "render"},
           {"description",
            "Validate SVG/SVGZ clean-room safety and render into a lossless sRGB8 PNG inside the "
            "workspace root. Writes an output file and refuses to overwrite existing files unless "
            "force=true."},
           {"inputSchema",
            {{"type", "object"},
             {"additionalProperties", false},
             {"properties",
              {{"input", {{"type", "string"}, {"minLength", 1}, {"maxLength", 180}}},
               {"output", {{"type", "string"}, {"minLength", 1}, {"maxLength", 180}}},
               {"force", {{"type", "boolean"}}}}},
             {"required", {"input", "output"}}}},
           {"annotations",
            {{"readOnlyHint", false}, {"destructiveHint", false}, {"idempotentHint", true}}}}}}};
}

DispatchResult Dispatcher::edit(const J &request, const fs::path &deliver_path,
                                const fs::path &preview_dir, size_t max_bytes,
                                const fs::path &deliver_dir, bool compress_bundle) const {
    ScopedReportVersion scoped(schema_version_of(request));
    return invoke_direct([&]() -> J {
        reject_legacy_request(request);
        if (!request.contains("phase") || !request.at("phase").is_string())
            throw DirectError(2, "INVALID_INPUT", "request requires phase (draft, prepare or commit)");
        if (!request.contains("base") || !request.at("base").is_object() ||
            !request.at("base").contains("project") || !request.at("base").at("project").is_string())
            throw DirectError(2, "INVALID_INPUT", "request requires base.project");
        string proj_name = request.at("base").at("project").get<string>();
        fs::path proj_dir = resolve_safe_child(root_, proj_name);
        DirectProject proj(proj_dir);
        string phase = request.at("phase").get<string>();
        if (phase == "draft")
            return proj.draft(request, preview_dir);
        if (phase == "prepare")
            return proj.prepare(request, preview_dir);
        if (phase == "commit") {
            fs::path eff_deliver_dir = deliver_dir;
            bool eff_compress = compress_bundle;
            const bool is_v4 =
                request.contains("schema") && request.at("schema").is_string() &&
                request.at("schema").get_ref<const string &>() == kDirectSchema4;
            if (is_v4 && (request.contains("deliverDir") || request.contains("compress"))) {
                J core_req = request;
                if (core_req.contains("deliverDir")) {
                    if (!core_req.at("deliverDir").is_string())
                        throw DirectError(2, "INVALID_INPUT",
                                          "commit deliverDir must be a workspace-relative name");
                    fs::path req_dd =
                        resolve_safe_file(root_, core_req.at("deliverDir").get<string>());
                    if (!eff_deliver_dir.empty() &&
                        fs::weakly_canonical(eff_deliver_dir) != fs::weakly_canonical(req_dd))
                        throw DirectError(2, "INVALID_INPUT",
                                          "commit deliverDir conflicts with --deliver-dir");
                    eff_deliver_dir = std::move(req_dd);
                    core_req.erase("deliverDir");
                }
                if (core_req.contains("compress")) {
                    if (!core_req.at("compress").is_boolean())
                        throw DirectError(2, "INVALID_INPUT", "commit compress must be boolean");
                    eff_compress = eff_compress || core_req.at("compress").get<bool>();
                    core_req.erase("compress");
                }
                return proj.commit(core_req, deliver_path, host_auto_authorize_, max_bytes,
                                   eff_deliver_dir, eff_compress);
            }
            return proj.commit(request, deliver_path, host_auto_authorize_, max_bytes,
                               eff_deliver_dir, eff_compress);
        }
        throw DirectError(2, "INVALID_INPUT",
                          "invalid phase (expected draft, prepare or commit)");
    });
}

DispatchResult Dispatcher::observe(const J &params) const {
    return invoke_direct([&]() -> J {
        studio::fields(params, {"project", "view", "output"});
        string proj_name = params.at("project").get<string>();
        DirectProject proj(resolve_safe_child(root_, proj_name));
        fs::path out_dir;
        if (params.contains("output"))
            out_dir = resolve_safe_file(root_, params.at("output").get<string>());
        return proj.observe(params, out_dir);
    });
}

DispatchResult Dispatcher::verify(const J &params) const {
    return invoke_direct([&]() -> J {
        studio::fields(params, {"project", "revision"});
        string proj_name = params.at("project").get<string>();
        DirectProject proj(resolve_safe_child(root_, proj_name));
        return proj.verify_revision(params.value("revision", ""));
    });
}

DispatchResult Dispatcher::audit(const J &params) const {
    return invoke_direct(
        [&]() -> J {
            const bool has_proj = params.contains("project");
            const bool has_ref = params.contains("reference");
            if (has_proj == has_ref)
                throw DirectError(
                    2, "INVALID_INPUT",
                    "audit requires either 'project' (project mode) or 'reference' (standalone "
                    "mode), mutually exclusive");
            if (has_ref) {
                studio::fields(params, {"file", "reference", "format", "precision"});
                fs::path target_path = resolve_safe_file(root_, params.at("file").get<string>());
                fs::path ref_path = resolve_safe_file(root_, params.at("reference").get<string>());
                string target_fmt = params.value("format", delivery::format_of(target_path));
                string ref_fmt = delivery::format_of(ref_path);
                if (ref_fmt != "png" && ref_fmt != "jpeg")
                    throw DirectError(2, "INVALID_INPUT",
                                      "standalone audit reference expects .png, .jpg or .jpeg");
                string prec = params.value(
                    "precision", target_fmt == "png" ? string("native") : string("srgb8-exact"));
                if (prec != "srgb8-exact" && prec != "srgb8-derived" && prec != "native")
                    throw DirectError(
                        2, "INVALID_INPUT",
                        "invalid precision (expected srgb8-exact, srgb8-derived, or native)");
                string target_bytes = studio::read_file(target_path, delivery::byte_limit);
                string ref_bytes = studio::read_file(ref_path, delivery::byte_limit);
                studio::Raster ref_img = delivery::decode(std::move(ref_bytes), ref_fmt);
                try {
                    auto art = delivery::build(ref_img, target_fmt, prec, &target_bytes);
                    J out = art.audit;
                    out["schema"] = kDirectReportSchema4;
                    out["status"] = "passed";
                    out["publicReady"] = true;
                    return out;
                } catch (const delivery::Refusal &e) {
                    throw DirectError(5, e.reason, e.what());
                }
            }
            studio::fields(params, {"project", "file", "format", "precision", "privacy", "revision"});
            string prec = params.at("precision").get<string>();
            if (prec != "srgb8-exact" && prec != "srgb8-derived" && prec != "native")
                throw DirectError(
                    2, "INVALID_INPUT",
                    "invalid precision (expected srgb8-exact, srgb8-derived, or native)");
            string proj_name = params.at("project").get<string>();
            DirectProject proj(resolve_safe_child(root_, proj_name));
            fs::path pub_file = resolve_safe_file(root_, params.at("file").get<string>());
            return proj.audit_public_file(pub_file, params.at("format").get<string>(), prec,
                                          params.at("privacy").get<string>(),
                                          params.value("revision", ""));
        },
        []() -> const char * { return kDirectReportSchema4; });
}

DispatchResult Dispatcher::convert(const J &params) const {
    return invoke_direct(
        [&]() -> J {
            studio::fields(params, {"input", "output", "mode", "order", "force"});
            fs::path in_path = resolve_safe_file(root_, params.at("input").get<string>());
            fs::path out_path = resolve_safe_file(root_, params.at("output").get<string>());
            string mode = params.value("mode", string("spans"));
            string ord_str = params.value("order", string("color"));
            Order ord = Order::color;
            if (ord_str == "bands")
                ord = Order::bands;
            else if (ord_str != "color")
                throw DirectError(2, "INVALID_INPUT",
                                  "unknown order (expected color or bands): " + ord_str);
            bool force = params.value("force", false);
            if (!force && fs::exists(leaf_status(out_path)))
                throw DirectError(2, "INVALID_INPUT",
                                  "output file already exists (pass force=true to overwrite)");
            const string in_fmt = delivery::format_of(in_path);
            if (in_fmt != "png" && in_fmt != "jpeg")
                throw DirectError(2, "INVALID_INPUT", "convert expects .png, .jpg or .jpeg input");
            if (mode == "spans" || mode == "flat-exact") {
                auto raw = studio::read_file(in_path, delivery::byte_limit);
                auto raster = delivery::decode(std::move(raw), in_fmt);
                string fmt = out_path.extension() == ".svgz" ? "svgz" : "svg";
                auto art = delivery::build(raster, fmt, "srgb8-exact", nullptr,
                                           delivery::byte_limit, ord);
                pw::save(out_path, art.bytes, force);
                return {{"schema", kDirectReportSchema4},
                        {"status", "ok"},
                        {"publicReady", true},
                        {"mode", "spans"},
                        {"order", ord_str},
                        {"width", raster.w},
                        {"height", raster.h},
                        {"bytes", art.bytes.size()},
                        {"output", out_path.string()}};
            }
            pw::Options opt;
            if (mode == "exact")
                opt.mode = pw::Mode::exact;
            else if (mode == "trace")
                opt.mode = pw::Mode::trace;
            else if (mode == "gradient")
                opt.mode = pw::Mode::gradient;
            else
                throw DirectError(2, "INVALID_INPUT", "unknown convert mode: " + mode);
            opt.order = ord;
            opt.compressed = (out_path.extension() == ".svgz");
            auto im = pw::read_image(in_path);
            auto res = pw::convert(im, opt);
            pw::save(out_path, res.data, force);
            return {{"schema", kDirectReportSchema4},
                    {"status", "ok"},
                    {"publicReady", true},
                    {"mode", mode},
                    {"order", ord_str},
                    {"method", res.method},
                    {"width", im.w},
                    {"height", im.h},
                    {"bytes", res.data.size()},
                    {"output", out_path.string()}};
        },
        []() -> const char * { return kDirectReportSchema4; });
}

DispatchResult Dispatcher::render(const J &params) const {
    return invoke_direct(
        [&]() -> J {
            studio::fields(params, {"input", "output", "force"});
            fs::path in_path = resolve_safe_file(root_, params.at("input").get<string>());
            fs::path out_path = resolve_safe_file(root_, params.at("output").get<string>());
            bool force = params.value("force", false);
            if (!force && fs::exists(leaf_status(out_path)))
                throw DirectError(2, "INVALID_INPUT",
                                  "output file already exists (pass force=true to overwrite)");
            string raw = studio::read_file(in_path, delivery::byte_limit);
            string fmt = delivery::format_of(in_path);
            if (fmt != "svg" && fmt != "svgz")
                throw DirectError(2, "INVALID_INPUT", "render expects .svg or .svgz input");
            if (out_path.extension() != ".png")
                throw DirectError(2, "INVALID_INPUT", "render output must have .png extension");
            string unpacked;
            auto safety = check_svg_bytes_safety(raw, &unpacked);
            if (!safety.safe)
                throw DirectError(3, safety.error_code.empty() ? "INVALID_SVG" : safety.error_code,
                                  safety.reason);
            auto raster =
                studio::render_svg(safety.compressed ? std::move(unpacked) : std::move(raw));
            auto art = delivery::build(raster, "png", "native");
            pw::save(out_path, art.bytes, force);
            return {{"schema", kDirectReportSchema4},
                    {"status", "ok"},
                    {"publicReady", true},
                    {"width", raster.w},
                    {"height", raster.h},
                    {"bytes", art.bytes.size()},
                    {"output", out_path.string()}};
        },
        []() -> const char * { return kDirectReportSchema4; });
}

int edit_cli(int argc, char **argv) {
    fs::path req_path;
    fs::path root_dir;
    fs::path deliver_path;
    fs::path deliver_dir;
    fs::path preview_dir;
    bool host_auto = false;
    bool compress_bundle = false;
    size_t max_bytes = delivery::byte_limit;

    const char *schema_hint = kDirectReportSchema4;
    auto res = invoke_direct(
        [&]() -> J {
        for (int i = 2; i < argc; ++i) {
            string a = argv[i];
            auto next = [&]() -> string {
                if (++i >= argc)
                    throw DirectError(2, "INVALID_INPUT", "missing value for " + a);
                return argv[i];
            };
            if (!a.starts_with('-')) {
                if (!req_path.empty())
                    throw DirectError(2, "INVALID_INPUT",
                                      "expected single REQUEST.json path (legacy --overlay syntax "
                                      "is isolated)");
                req_path = argument_path(a);
            } else if (a == "--root") {
                root_dir = argument_path(next());
            } else if (a == "--deliver" || a == "--output") {
                deliver_path = argument_path(next());
            } else if (a == "--deliver-dir") {
                deliver_dir = argument_path(next());
            } else if (a == "--compress") {
                compress_bundle = true;
            } else if (a == "--preview-dir") {
                preview_dir = argument_path(next());
            } else if (a == "--host-policy-auto") {
                host_auto = true;
            } else if (a == "--max-bytes") {
                string s = next();
                size_t v = 0;
                auto [end, ec] = from_chars(s.data(), s.data() + s.size(), v);
                if (ec != errc{} || end != s.data() + s.size() || v == 0 ||
                    v > delivery::byte_limit)
                    throw DirectError(2, "INVALID_INPUT", "invalid --max-bytes");
                max_bytes = v;
            } else {
                throw DirectError(2, "INVALID_INPUT", "unknown edit option: " + a);
            }
        }
        if (req_path.empty())
            throw DirectError(2, "INVALID_INPUT", "expected REQUEST.json");
        J req = studio::parse_request(studio::read_file(req_path, studio::request_limit), 32);
        const string s = req.value("schema", "");
        schema_hint = s == kDirectSchema4 ? kDirectReportSchema4 : (s == kDirectSchema3 ? kDirectReportSchema3 : (s == kDirectSchema2 ? kDirectReportSchema2 : kDirectReportSchema));
        if (root_dir.empty())
            root_dir = req_path.has_parent_path() ? req_path.parent_path() : fs::path(".");
        Dispatcher disp(root_dir, host_auto);
        auto inner =
            disp.edit(req, deliver_path, preview_dir, max_bytes, deliver_dir, compress_bundle);
        if (inner.code != 0)
            throw DirectError(inner.code, inner.body.value("reason", "RUNTIME_ERROR"),
                              inner.body.value("message", "edit failed"), inner.body);
        return inner.body;
        },
        [&]() -> const char * { return schema_hint ? schema_hint : report_schema_now(); });

    (res.code ? cerr : cout) << res.body.dump(-1, ' ', false, J::error_handler_t::replace) << '\n';
    return res.code;
}

int direct_cli(int argc, char **argv) {
    auto res = invoke_direct([&]() -> J {
        if (argc < 3)
            throw DirectError(2, "INVALID_INPUT",
                              "expected direct subcommand (import|migrate|mask|guide|"
                              "authorize|show|history|observe|audit|deliver-bundle|undo|redo|"
                              "branch|checkout|restore|pack|unpack|gc)");
        string sub = argv[2];
        // Generic flag parser for direct subcommands
        J opts = J::object();
        int i = 3;
        if (sub == "import" || sub == "migrate" || sub == "mask" || sub == "guide" ||
            sub == "audit" || sub == "unpack") {
            if (i >= argc || string_view(argv[i]).starts_with("--"))
                throw DirectError(2, "INVALID_INPUT", "expected positional input file");
            opts["input"] = argv[i++];
        }
        for (; i < argc; ++i) {
            string flag = argv[i];
            if (!flag.starts_with("--") || flag.size() <= 2)
                throw DirectError(2, "INVALID_INPUT", "expected option flag, got: " + flag);
            string key = flag.substr(2);
            if (key == "original" || key == "allow-derived" || key == "dry-run" || key == "compress") {
                opts[key] = true;
            } else {
                if (++i >= argc)
                    throw DirectError(2, "INVALID_INPUT", "missing value for " + flag);
                opts[key] = argv[i];
            }
        }
        auto req_str = [&](const string &k) -> string {
            if (!opts.contains(k) || !opts.at(k).is_string())
                throw DirectError(2, "INVALID_INPUT", "missing required --" + k);
            return opts.at(k).get<string>();
        };
        auto req_u64 = [&](const string &k) -> uint64_t {
            string s = req_str(k);
            uint64_t v = 0;
            auto [end, ec] = from_chars(s.data(), s.data() + s.size(), v);
            if (ec != errc{} || end != s.data() + s.size())
                throw DirectError(2, "INVALID_INPUT", "invalid integer for --" + k);
            return v;
        };

        if (sub == "audit" && opts.contains("reference") && !opts.contains("project")) {
            fs::path target_path = argument_path(req_str("input"));
            fs::path ref_path = argument_path(req_str("reference"));
            string target_fmt = opts.value("format", delivery::format_of(target_path));
            string ref_fmt = delivery::format_of(ref_path);
            string target_bytes = studio::read_file(target_path, delivery::byte_limit);
            string ref_bytes = studio::read_file(ref_path, delivery::byte_limit);
            studio::Raster ref_img = delivery::decode(std::move(ref_bytes), ref_fmt);
            string prec = opts.value("precision", target_fmt == "png" ? string("native") : string("srgb8-exact"));
            try {
                auto art = delivery::build(ref_img, target_fmt, prec, &target_bytes);
                J out = art.audit;
                out["schema"] = kDirectReportSchema4;
                out["status"] = "passed";
                out["publicReady"] = true;
                return out;
            } catch (const delivery::Refusal &e) {
                throw DirectError(5, e.reason, e.what());
            }
        }

        fs::path pdir = argument_path(req_str("project"));
        if (sub == "import")
            return DirectProject::import_file(pdir, argument_path(req_str("input")),
                                              opts.value("name", ""));
        if (sub == "migrate")
            return DirectProject::migrate_legacy(pdir, argument_path(req_str("input")),
                                                 opts.value("name", ""),
                                                 opts.value("allow-derived", false));
        if (sub == "unpack")
            return DirectProject::unpack_private(argument_path(req_str("input")), pdir);

        DirectProject proj(pdir);
        if (sub == "mask")
            return proj.register_mask(req_str("name"), argument_path(req_str("input")));
        if (sub == "guide") {
            J g = studio::parse_request(
                studio::read_file(argument_path(req_str("input")), studio::request_limit), 32);
            return proj.register_guide(req_str("name"), g);
        }
        if (sub == "authorize")
            return proj.authorize(req_str("prepared"), req_str("candidate"),
                                  req_str("decision-ref"), req_str("reason"), opts.value("deliver", ""));
        if (sub == "show" || sub == "history")
            return proj.describe(sub == "history");
        if (sub == "observe") {
            J obs = J::object();
            if (opts.contains("view"))
                obs["view"] = studio::parse_request(
                    studio::read_file(argument_path(req_str("view")), studio::request_limit), 32);
            fs::path out_dir = opts.contains("output") ? argument_path(req_str("output"))
                                                       : fs::path{};
            return proj.observe(obs, out_dir);
        }
        if (sub == "audit")
            return proj.audit_public_file(argument_path(req_str("input")), req_str("format"),
                                          req_str("precision"), req_str("privacy"),
                                          opts.value("revision", ""));
        if (sub == "undo")
            return proj.undo(req_str("revision"), req_u64("epoch"));
        if (sub == "redo")
            return proj.redo(req_str("revision"), req_u64("epoch"));
        if (sub == "branch")
            return proj.branch(req_str("revision"), req_u64("epoch"), req_str("name"));
        if (sub == "checkout")
            return proj.checkout(req_str("revision"), req_u64("epoch"), req_str("name"));
        if (sub == "restore")
            return proj.restore(argument_path(req_str("output")), opts.value("original", false),
                                opts.value("revision", ""));
        if (sub == "deliver-bundle") {
            Order ord = Order::color;
            if (opts.contains("order")) {
                string os = req_str("order");
                if (os == "bands")
                    ord = Order::bands;
                else if (os != "color")
                    throw DirectError(2, "INVALID_INPUT",
                                      "unknown order (expected color or bands): " + os);
            }
            return proj.deliver_bundle(argument_path(req_str("output")), opts.value("revision", ""),
                                       opts.value("compress", false), ord);
        }
        if (sub == "pack")
            return proj.pack_private(argument_path(req_str("output")));
        if (sub == "gc")
            return proj.gc(opts.value("dry-run", false));
        throw DirectError(2, "INVALID_INPUT", "unknown direct subcommand: " + sub);
    });

    (res.code ? cerr : cout) << res.body.dump(-1, ' ', false, J::error_handler_t::replace) << '\n';
    return res.code;
}

int serve_direct_rpc(const fs::path &root, bool host_auto_authorize, istream &in, ostream &out) {
    Dispatcher disp(root, host_auto_authorize);
    auto handle_one = [&](const J &obj) -> J {
        if (!obj.is_object() || !obj.contains("jsonrpc") || obj.at("jsonrpc") != "2.0" ||
            !obj.contains("method") || !obj.at("method").is_string() ||
            (obj.contains("id") && !valid_rpc_id(obj.at("id"))))
            return rpc_error(nullptr, -32600, "Invalid Request");
        bool notify = !obj.contains("id");
        J id = notify ? J(nullptr) : obj.at("id");
        string method = obj.at("method").get<string>();
        J params = obj.contains("params") ? obj.at("params") : J::object();
        if (!params.is_object())
            return notify ? J(nullptr) : rpc_error(id, -32602, "Invalid params");

        if (method == "capabilities") {
            if (!params.empty())
                return notify ? J(nullptr) : rpc_error(id, -32602, "Invalid params");
            return notify ? J(nullptr) : J{{"jsonrpc", "2.0"}, {"id", id}, {"result", Dispatcher::capabilities()}};
        }

        DispatchResult r;
        if (method == "edit") {
            J req = params.contains("request") ? params.at("request") : params;
            fs::path deliver, preview, deliver_dir;
            bool compress = false;
            size_t max_b = delivery::byte_limit;
            if (params.contains("request")) {
                if (params.contains("deliver")) {
                    string dn = params.at("deliver").get<string>();
                    studio::valid_name(dn);
                    deliver = root / dn;
                }
                if (params.contains("deliverDir")) {
                    string bn = params.at("deliverDir").get<string>();
                    studio::valid_name(bn);
                    deliver_dir = root / bn;
                }
                if (params.contains("compress") && params.at("compress").is_boolean())
                    compress = params.at("compress").get<bool>();
                if (params.contains("previewDir")) {
                    string pn = params.at("previewDir").get<string>();
                    studio::valid_name(pn);
                    preview = root / pn;
                }
                if (params.contains("maxBytes") && params.at("maxBytes").is_number_unsigned())
                    max_b = params.at("maxBytes").get<size_t>();
            }
            r = disp.edit(req, deliver, preview, max_b, deliver_dir, compress);
        } else if (method == "observe") {
            r = disp.observe(params);
        } else if (method == "verify") {
            r = disp.verify(params);
        } else if (method == "audit") {
            r = disp.audit(params);
        } else if (method == "convert") {
            r = disp.convert(params);
        } else if (method == "render") {
            r = disp.render(params);
        } else {
            return notify ? J(nullptr) : rpc_error(id, -32601, "Method not found");
        }

        if (notify)
            return nullptr;
        if (r.code != 0)
            return rpc_error(id, r.code == 2 ? -32602 : -32000,
                             r.code == 2 ? "Invalid params" : "Direct edit refused", r.body);
        return {{"jsonrpc", "2.0"}, {"id", id}, {"result", r.body}};
    };

    vector<char> buf(kLineLimit + 2);
    for (;;) {
        in.getline(buf.data(), streamsize(buf.size()));
        auto n = in.gcount();
        if (in.bad())
            return 1;
        if (!n && in.eof())
            return 0;
        J reply;
        if (in.fail()) {
            in.clear();
            in.ignore(numeric_limits<streamsize>::max(), '\n');
            reply = rpc_error(nullptr, -32600, "Invalid Request");
        } else {
            if (!in.eof())
                --n;
            if (n > 0 && buf[n - 1] == '\r')
                --n;
            string line(buf.data(), size_t(n));
            try {
                auto doc = studio::parse_request(line, 36);
                if (doc.is_array()) {
                    if (doc.empty() || doc.size() > kBatchLimit)
                        reply = rpc_error(nullptr, -32600, "Invalid Request");
                    else {
                        J batch = J::array();
                        for (const auto &it : doc) {
                            auto ans = handle_one(it);
                            if (!ans.is_null())
                                batch.push_back(std::move(ans));
                        }
                        if (!batch.empty())
                            reply = std::move(batch);
                    }
                } else {
                    reply = handle_one(doc);
                }
            } catch (const J::exception &) {
                reply = rpc_error(nullptr, -32700, "Parse error");
            } catch (const invalid_argument &) {
                reply = rpc_error(nullptr, -32600, "Invalid Request");
            }
        }
        if (!reply.is_null()) {
            out << reply.dump(-1, ' ', false, J::error_handler_t::replace) << '\n' << flush;
            if (!out)
                return 1;
        }
        if (in.eof())
            return 0;
    }
}

int serve_mcp(const fs::path &root, bool host_auto_authorize, istream &in, ostream &out) {
    Dispatcher disp(root, host_auto_authorize);
    vector<char> buf(kLineLimit + 2);
    for (;;) {
        in.getline(buf.data(), streamsize(buf.size()));
        auto n = in.gcount();
        if (in.bad())
            return 1;
        if (!n && in.eof())
            return 0;
        J reply;
        if (in.fail()) {
            in.clear();
            in.ignore(numeric_limits<streamsize>::max(), '\n');
            reply = rpc_error(nullptr, -32600, "Invalid Request");
        } else {
            if (!in.eof())
                --n;
            if (n > 0 && buf[n - 1] == '\r')
                --n;
            string line(buf.data(), size_t(n));
            if (line.empty()) {
                if (in.eof())
                    return 0;
                continue;
            }
            try {
                auto obj = studio::parse_request(line, 36);
                if (!obj.is_object() || obj.value("jsonrpc", "") != "2.0" ||
                    !obj.contains("method") || !obj.at("method").is_string()) {
                    reply = rpc_error(nullptr, -32600, "Invalid Request");
                } else {
                    bool notify = !obj.contains("id");
                    J id = notify ? J(nullptr) : obj.at("id");
                    string method = obj.at("method").get<string>();
                    J params = obj.contains("params") ? obj.at("params") : J::object();
                    if (method == "initialize") {
                        if (!notify)
                            reply = {{"jsonrpc", "2.0"},
                                     {"id", id},
                                     {"result",
                                      {{"protocolVersion", "2025-11-25"},
                                       {"capabilities", {{"tools", {{"listChanged", false}}}}},
                                       {"serverInfo",
                                        {{"name", "pixelweave"}, {"version", PW_VERSION}}}}}};
                    } else if (method == "notifications/initialized") {
                        // Notification: no response
                    } else if (method == "ping") {
                        if (!notify)
                            reply = {{"jsonrpc", "2.0"}, {"id", id}, {"result", J::object()}};
                    } else if (method == "tools/list") {
                        if (!notify)
                            reply = {{"jsonrpc", "2.0"},
                                     {"id", id},
                                     {"result", Dispatcher::mcp_tools_list()}};
                    } else if (method == "tools/call") {
                        if (!params.is_object() || !params.contains("name") ||
                            !params.at("name").is_string()) {
                            if (!notify)
                                reply = rpc_error(id, -32602, "Invalid params");
                        } else {
                            string tname = params.at("name").get<string>();
                            J args = params.contains("arguments") ? params.at("arguments")
                                                                  : J::object();
                            DispatchResult dr;
                            bool known = true;
                            if (tname == "edit") {
                                dr = disp.edit(args);
                            } else if (tname == "observe") {
                                dr = disp.observe(args);
                            } else if (tname == "verify") {
                                dr = disp.verify(args);
                            } else if (tname == "audit") {
                                dr = disp.audit(args);
                            } else if (tname == "convert") {
                                dr = disp.convert(args);
                            } else if (tname == "render") {
                                dr = disp.render(args);
                            } else {
                                known = false;
                            }
                            if (!notify) {
                                if (!known) {
                                    reply = rpc_error(
                                        id, -32602,
                                        "Unknown or disallowed tool (only 'edit' is registered for "
                                        "visual writes)");
                                } else {
                                    // 2.0 visual feedback: move base64 PNG payloads out of the
                                    // JSON text / structuredContent into MCP image content blocks
                                    // so each PNG is transmitted ONCE and total frame bytes stay
                                    // strictly under the 8 MiB JSON-RPC line limit.
                                    J body_meta = dr.body;
                                    J image_blocks = J::array();
                                    size_t inline_bytes = 0;
                                    constexpr size_t kMcpImageBudget = 6u << 20;
                                    auto extract_image = [&](J &img) {
                                        if (!img.is_object() || !img.contains("data") ||
                                            !img.at("data").is_string() || !img.contains("mimeType"))
                                            return;
                                        string b64 = std::move(img.at("data").get_ref<string &>());
                                        img.erase("data");
                                        if (inline_bytes + b64.size() > kMcpImageBudget) {
                                            img["omitted"] = "mcp frame budget exceeded";
                                            return;
                                        }
                                        inline_bytes += b64.size();
                                        img["contentBlockIndex"] = 1 + image_blocks.size();
                                        image_blocks.push_back({{"type", "image"},
                                                                {"mimeType", img.at("mimeType")},
                                                                {"data", std::move(b64)}});
                                    };
                                    if (body_meta.contains("image"))
                                        extract_image(body_meta.at("image"));
                                    if (body_meta.contains("previews") &&
                                        body_meta.at("previews").is_array())
                                        for (auto &entry : body_meta.at("previews"))
                                            extract_image(entry);
                                    J blocks = J::array();
                                    blocks.push_back(
                                        {{"type", "text"},
                                         {"text", body_meta.dump(-1, ' ', false,
                                                                 J::error_handler_t::replace)}});
                                    for (auto &blk : image_blocks)
                                        blocks.push_back(std::move(blk));
                                    reply = {
                                        {"jsonrpc", "2.0"},
                                        {"id", id},
                                        {"result",
                                         {{"content", std::move(blocks)},
                                          {"structuredContent", std::move(body_meta)},
                                          {"isError", dr.code != 0}}}};
                                }
                            }
                        }
                    } else {
                        if (!notify)
                            reply = rpc_error(id, -32601, "Method not found");
                    }
                }
            } catch (const J::exception &) {
                reply = rpc_error(nullptr, -32700, "Parse error");
            } catch (const invalid_argument &) {
                reply = rpc_error(nullptr, -32600, "Invalid Request");
            }
        }
        if (!reply.is_null()) {
            out << reply.dump(-1, ' ', false, J::error_handler_t::replace) << '\n' << flush;
            if (!out)
                return 1;
        }
        if (in.eof())
            return 0;
    }
}

int serve_cli(int argc, char **argv) {
    bool stdio = false;
    bool host_auto = false;
    fs::path root_dir;
    string protocol = "mcp";
    for (int i = 1; i < argc; ++i) {
        string a = argv[i];
        if (i == 1 && a == "serve")
            continue;
        auto next = [&]() -> string {
            if (++i >= argc)
                throw invalid_argument("missing value for " + a);
            return argv[i];
        };
        if (a == "--stdio") {
            stdio = true;
        } else if (a == "--root") {
            root_dir = argument_path(next());
        } else if (a == "--protocol") {
            protocol = next();
        } else if (a == "--host-policy-auto") {
            host_auto = true;
        } else {
            throw invalid_argument("unknown serve option: " + a);
        }
    }
    if (!stdio)
        throw invalid_argument("serve requires --stdio");
    if (root_dir.empty())
        root_dir = fs::current_path();
    fs::path canon_root = fs::weakly_canonical(root_dir);
    if (!fs::is_directory(canon_root))
        throw invalid_argument("serve --root must be an existing directory");
    if (protocol == "mcp")
        return serve_mcp(canon_root, host_auto, cin, cout);
    if (protocol == "direct-edit" || protocol == "rpc")
        return serve_direct_rpc(canon_root, host_auto, cin, cout);
    throw invalid_argument("unknown serve --protocol (expected mcp|rpc|direct-edit): " + protocol);
}

int render_cli(int argc, char **argv) {
    auto res = invoke_direct([&]() -> J {
        fs::path in_path, out_path;
        bool force = false;
        for (int i = 2; i < argc; ++i) {
            string a = argv[i];
            if (a == "--force") {
                force = true;
            } else if (!a.starts_with('-')) {
                if (in_path.empty())
                    in_path = argument_path(a);
                else if (out_path.empty())
                    out_path = argument_path(a);
                else
                    throw DirectError(2, "INVALID_INPUT", "unexpected extra path: " + a);
            } else {
                throw DirectError(2, "INVALID_INPUT", "unknown render option: " + a);
            }
        }
        if (in_path.empty() || out_path.empty())
            throw DirectError(2, "INVALID_INPUT", "expected: render INPUT.svg[z] OUTPUT.png [--force]");
        if (out_path.extension() != ".png")
            throw DirectError(2, "INVALID_INPUT", "render output must have .png extension");
        string xml = load_svg(in_path);
        auto rep = check_svg_xml_safety(xml);
        if (!rep.safe)
            throw DirectError(3, rep.error_code.empty() ? "INVALID_SVG" : rep.error_code,
                              rep.reason);
        studio::Raster rendered = studio::render_svg(xml);
        string png = studio::encode_png(rendered);
        save(out_path, png, force);
        return {{"schema", kDirectReportSchema4},
                {"status", "rendered"},
                {"publicReady", true},
                {"docClass", "A"},
                {"width", rendered.w},
                {"height", rendered.h},
                {"bytes", png.size()},
                {"pixels", workspace::pixel_id(rendered)},
                {"output", out_path.string()}};
    });
    (res.code ? cerr : cout) << res.body.dump(-1, ' ', false, J::error_handler_t::replace) << '\n';
    return res.code;
}

} // namespace pw::direct
