#include "workflow.hpp"
#include "workspace/progress.hpp"
#include <set>

namespace pw::workspace {
using namespace std;
using studio::require;
namespace {
void clean(bool ok) {
    if (!ok)
        throw Refusal("PACKAGE_CONTAMINATED", "unexpected file, link, name or package manifest");
}
void check_files(const fs::path &path, const set<string> &names) {
    clean(fs::is_directory(leaf_status(path)));
    auto remaining = names;
    for (const auto &item : fs::directory_iterator(path)) {
        clean(fs::is_regular_file(leaf_status(item.path())) &&
              fs::hard_link_count(item.path()) == 1);
        clean(remaining.erase(item.path().filename().string()) == 1);
    }
    clean(remaining.empty());
}
bool inside(const fs::path &path, const fs::path &ancestor) {
    auto relative =
        fs::weakly_canonical(fs::absolute(path)).lexically_relative(fs::canonical(ancestor));
    return !relative.empty() && *relative.begin() != "..";
}
} // namespace
J package(Store &store, const J &request, const fs::path &out, const fs::path &input) {
    studio::fields(request, {"schema", "project", "revision", "approval", "profile", "formats",
                             "precision", "history", "require", "removal"});
    require(request.at("schema") == schema && request.at("history") == "none",
            "expected public delivery without history");
    bool private_zone = request.at("profile") == "redacted";
    require(private_zone || request.at("profile") == "flat-exact", "unknown profile");
    if (private_zone != request.contains("removal"))
        throw Refusal("PRIVACY_UNPROVEN", "redacted requires an explicit removal policy");
    auto &checks = request.at("require");
    set<string> required = {"pixelAudit", "diagnostics", "deliveryAudit"};
    if (private_zone)
        required.insert("privacyAudit");
    require(checks.is_array() && checks.size() == required.size() &&
                checks.get<set<string>>() == required,
            "incomplete or duplicate delivery checks");
    auto revision = request.at("revision").get<string>();
    store.check_parent(revision);
    auto node = store.revision(revision);
    if (!node.contains("approval") || node.at("approval") != request.at("approval"))
        throw Refusal("STALE_INPUT", "missing or stale delivery approval");
    auto &formats = request.at("formats");
    require(formats.is_array() && !formats.empty() && formats.size() <= 3, "expected 1..3 formats");
    set<string> names{"manifest.json"};
    for (const auto &format : formats) {
        string f = format.get<string>();
        require((f == "png" || f == "svg" || f == "svgz") && names.insert("final." + f).second,
                "unknown or duplicate public format");
    }
    auto precision = request.at("precision").get<string>();
    require(!precision.empty(), "explicit precision required");
    bool audit = !input.empty();
    require(!inside(out, store.directory()) && (!audit || !inside(out, input)),
            "use a separate output directory");
    if (audit)
        check_files(input, names);
    Staging stage(out);
    auto image = store.frame(revision);
    auto verified = approve_frame(store, revision, image);
    J privacy = {{"status", "not-applicable"}};
    if (private_zone)
        privacy = prove_privacy(store, revision, request.at("removal"));
    J public_files = J::object(), results = J::object();
    for (const auto &format : formats) {
        progress("encode", results.size(), formats.size());
        auto f = format.get<string>();
        auto name = "final." + f;
        string existing;
        if (audit)
            existing = studio::read_file(input / name, delivery::byte_limit);
        auto artifact = delivery::build(image, f, precision, audit ? &existing : nullptr);
        if (artifact.audit.at("hiddenRgbPixels") != 0)
            throw Refusal("HIDDEN_RGB", "clear hidden samples or retain as a private master");
        if (!audit)
            delivery::publish(stage.path() / name, artifact);
        results[f] = artifact.audit;
        public_files[name] = {{"bytes", artifact.bytes.size()},
                              {"sha256", artifact.audit.at("sha256")}};
    }
    auto manifest = J{{"schema", "pixelweave.public/0.1"}, {"files", public_files}}.dump(2) + "\n";
    auto root = audit ? input : stage.path();
    if (!audit)
        save(root / "manifest.json", manifest, false);
    check_files(root, names);
    clean(studio::read_file(root / "manifest.json", studio::request_limit) == manifest);
    for (auto &[name, info] : public_files.items()) {
        auto data = studio::read_file(root / name, delivery::byte_limit);
        clean(info.at("sha256") == studio::hash(data) && info.at("bytes") == data.size());
    }
    J report = {{"schema", "pixelweave.report/0.2-draft.2"},
                {"profile", request.at("profile")},
                {"projectId", store.id()},
                {"revision", revision},
                {"approval", node.at("approval")},
                {"manifestSha256", studio::hash(manifest)},
                {"deliveryAudit", {{"status", "passed"}, {"files", results}}},
                {"pixelAudit", verified.at("pixelAudit")},
                {"diagnostics", verified.at("diagnostics")},
                {"privacyAudit", privacy},
                {"publicReady", !audit},
                {"status", audit ? "verified" : "published"}};
    if (audit)
        save(stage.path() / "report.json", report.dump(2) + "\n", false);
    Store(store.directory()).check_parent(revision);
    commit_point();
    stage.publish();
    return report;
}
} // namespace pw::workspace
