#include "workflow.hpp"
#include "repair/repair.hpp"
#include "studio/diagnostics.hpp"
#include "workspace/progress.hpp"
#include <set>

namespace pw::workspace {
using namespace std;
using studio::fields;
using studio::require;
namespace {
using studio::DiagnosticCheck;
using studio::DiagnosticConfig;
void ensure(bool valid, const char *message) {
    if (!valid)
        throw Refusal("STALE_INPUT", message);
}
void validate(const J &request) {
    fields(request, {"schema", "project", "revision", "region", "mask", "protect", "lockAlpha",
                     "operations", "threads", "diagnostics", "removal", "excludeRects"});
    require(request.at("schema") == schema, "wrong protocol");
}
DiagnosticConfig config(const J &spec, unsigned jobs) {
    fields(spec, {"intent", "checks", "maxFindings", "previewBytes", "budgetMs"});
    DiagnosticConfig d;
    d.jobs = jobs;
    d.intent = studio::DiagnosticIntent::repair;
    d.checks = {DiagnosticCheck::copy, DiagnosticCheck::structure, DiagnosticCheck::light,
                DiagnosticCheck::detail};
    if (spec.contains("intent"))
        require(spec.at("intent") == "repair", "expected repair intent");
    if (spec.contains("checks")) {
        auto &checks = spec.at("checks");
        require(checks.is_array() && checks.size() == 4 &&
                    checks.get<set<string>>() ==
                        set<string>{"copy", "structure", "light", "detail"},
                "four checks required");
    }
    auto number = [&](const string &name, int fallback, int low, int high) {
        if (!spec.contains(name))
            return fallback;
        auto &v = spec.at(name);
        require(v.is_number_integer() && v >= low && v <= high, "invalid diagnostics." + name);
        return v.get<int>();
    };
    d.max_findings = number("maxFindings", 12, 1, 32);
    d.budget_ms = number("budgetMs", 5000, 1, 60000);
    d.preview_bytes = number("previewBytes", 524288, 0, 2097152);
    require(!d.preview_bytes || d.preview_bytes >= 4096, "preview budget too small");
    return d;
}
repair::Plan compile_plan(const Store &store, const Raster &base, const J &request, J &pins) {
    validate(request);
    map<string, studio::Asset> cache;
    auto lookup = [&](const string &key) {
        if (!cache.contains(key)) {
            auto id = store.asset(key);
            pins[key] = id;
            cache.emplace(key, make_shared<Raster>(studio::decode_png(store.get(id), true)));
        }
        return cache.at(key);
    };
    return repair::compile(base, request, lookup);
}
string permission(const J &request, const J &pins) {
    auto policy = request;
    policy.erase("diagnostics");
    policy.erase("threads");
    return studio::hash(policy.dump() + pins.dump());
}
struct Candidate {
    J record;
    Raster image;
    repair::Plan plan;
};
J pixel_audit(const Raster &base, const Raster &image, const repair::Plan &plan) {
    auto result = studio::verify(base, image, plan.gate);
    if (!result.passed(plan.gate.lock_alpha))
        throw Refusal("PIXEL_VIOLATION", "protected samples changed");
    auto report = studio::audit_json(result, plan.gate.lock_alpha);
    report["status"] = "passed";
    return report;
}
Candidate load(const Store &store, const string &id, const string &parent, const Raster &base,
               bool replay) {
    auto doc = store.object(id);
    ensure(doc.at("kind") == "repair" && doc.at("projectId") == store.id() &&
               doc.at("parent") == parent && doc.at("engine") == PW_VERSION,
           "wrong candidate or build");
    auto request = store.object(doc.at("request"));
    ensure(request.at("revision") == parent, "candidate parent mismatch");
    J pins = J::object();
    auto plan = compile_plan(store, base, request, pins);
    ensure(doc.at("authorization") == permission(request, pins) && doc.at("pins") == pins,
           "permissions changed");
    auto result = base;
    apply_patch(result, store.get(doc.at("patch")));
    ensure(doc.at("pixels") == pixel_id(result), "candidate changed");
    pixel_audit(base, result, plan);
    vector<Raster> maps;
    for (const auto &key : doc.at("sources"))
        maps.push_back(studio::decode_png(store.get(key)));
    repair::verify_sources(base, plan, maps);
    if (replay) {
        auto repeat = repair::solve(base, plan, doc.at("variant"));
        if (repeat.raster.data != result.data || repeat.sources.size() != maps.size())
            throw Refusal("REPLAY_MISMATCH", "candidate differs on replay");
        for (size_t i = 0; i < maps.size(); ++i)
            if (maps[i].data != repeat.sources[i].data)
                throw Refusal("REPLAY_MISMATCH", "sampling differs on replay");
    }
    return {std::move(doc), std::move(result), std::move(plan)};
}
J check(const Store &store, const Raster &base, const Raster &image, const repair::Plan &plan,
        const string &candidate, const string &authorization, const DiagnosticConfig &cfg,
        const Staging &stage, const string &prefix) {
    auto audit = pixel_audit(base, image, plan);
    progress("diagnose");
    auto result = studio::diagnose(base, image, plan.gate, cfg, stage, prefix);
    auto diagnostics = studio::diagnostic_json(result);
    J record = {{"kind", "verification"},
                {"candidate", candidate},
                {"projectId", store.id()},
                {"parent", store.current()},
                {"authorization", authorization},
                {"pixels", pixel_id(image)},
                {"pixelAudit", audit},
                {"diagnostics", diagnostics},
                {"sourceAudit", {{"status", "passed"}}},
                {"quality", plan.preview ? "preview" : "final"}};
    auto key = store.put(record.dump());
    record["verification"] = key;
    record["status"] = "review";
    if (result.budget_exceeded)
        record["reason"] = "BUDGET_EXCEEDED";
    return record;
}
J generate(const Store &store, const Raster &base, const J &request, const Staging &stage) {
    J pins = J::object();
    auto plan = compile_plan(store, base, request, pins);
    auto cfg = config(request.value("diagnostics", J::object()), plan.threads);
    auto authorization = permission(request, pins);
    auto request_id = store.put(request.dump());
    J choices = J::array();
    set<string> seen;
    for (unsigned index = 0; index < plan.variants; ++index) {
        progress("candidate", index, plan.variants);
        auto result = repair::solve(base, plan, index);
        auto digest = pixel_id(result.raster);
        if (!seen.insert(digest).second)
            continue;
        repair::verify_sources(base, plan, result.sources);
        auto stem = "variant-" + to_string(index + 1);
        J sources = J::array();
        for (size_t k = 0; k < result.sources.size(); ++k) {
            auto bytes = studio::encode_png(result.sources[k]);
            auto key = store.put(bytes);
            auto name = stem + "-sources-" + to_string(k + 1) + ".png";
            save(stage.path() / name, bytes, false);
            sources.push_back(key);
        }
        auto name = stem + ".png";
        auto file = stage.path() / name;
        auto bytes = studio::encode_png(result.raster);
        save(file, bytes, false);
        auto reread = studio::decode_png(studio::read_file(file, delivery::byte_limit));
        ensure(pixel_id(reread) == digest, "candidate PNG changed");
        auto patch = difference(base, reread);
        J record = {{"kind", "repair"},
                    {"projectId", store.id()},
                    {"parent", store.current()},
                    {"pins", pins},
                    {"request", request_id},
                    {"engine", PW_VERSION},
                    {"authorization", authorization},
                    {"sources", sources},
                    {"statistics", result.statistics},
                    {"pixels", digest},
                    {"patch", store.put(patch.bytes)},
                    {"variant", index}};
        auto id = store.put(record.dump());
        auto checked = check(store, base, reread, plan, id, authorization, cfg, stage, stem);
        checked.update({{"file", name},
                        {"sha256", studio::hash(bytes)},
                        {"sources", sources},
                        {"statistics", result.statistics},
                        {"variant", index}});
        choices.push_back(std::move(checked));
    }
    auto duplicates = plan.variants - choices.size();
    return {{"requested", plan.variants},
            {"duplicates", duplicates},
            {"candidates", std::move(choices)},
            {"status", "review"},
            {"authorization", authorization}};
}
J validate_review(const Store &store, const string &candidate, const string &parent,
                  const J &decision, const Candidate &c) {
    fields(decision,
           {"schema", "project", "revision", "candidate", "verification", "decision", "reason"});
    require(decision.at("schema") == schema && decision.at("candidate") == candidate &&
                decision.at("revision") == parent && decision.at("decision") == "accept",
            "decision mismatch");
    auto reason = decision.at("reason").get<string>();
    require(reason.find_first_not_of(" \t\r\n") != string::npos && reason.size() <= 8192,
            "review reason required");
    auto checked = store.object(decision.at("verification"));
    ensure(checked.at("kind") == "verification" && checked.at("candidate") == candidate &&
               checked.at("projectId") == store.id() && checked.at("parent") == parent &&
               checked.at("authorization") == c.record.at("authorization") &&
               checked.at("pixels") == c.record.at("pixels") &&
               checked.at("pixelAudit").at("passed") == true &&
               checked.at("sourceAudit").at("status") == "passed",
           "verification does not bind this candidate");
    if (c.plan.preview || checked.at("quality") != "final")
        throw Review("PREVIEW_ONLY", "run final quality before acceptance");
    const auto &d = checked.at("diagnostics");
    if (d.at("budgetExceeded").get<bool>() || d.at("checks").size() != 4)
        throw Review("BUDGET_EXCEEDED", "rerun all diagnostics with sufficient budget");
    return checked;
}
} // namespace
J work(Store &store, const string &action, const J &request, const fs::path &out) {
    require(request.at("schema") == schema, "expected pixelweave/0.2-draft.2");
    auto parent = request.at("revision").get<string>();
    store.check_parent(parent);
    auto base = store.frame(parent);
    Staging stage(out);
    J report = J::object();
    if (action == "apply")
        report = generate(store, base, request, stage);
    else if (action == "observe") {
        fields(request, {"schema", "project", "revision", "view"});
        studio::Gate gate{base.bounds(), {}, {}, false, {}};
        studio::inspect_images(base, nullptr, request.at("view"), "base", stage, report, 1, gate);
        report["pixels"] = pixel_id(base);
        report["status"] = "observed";
    } else if (action == "verify") {
        fields(request,
               {"schema", "project", "revision", "candidate", "authorization", "diagnostics"});
        auto id = request.at("candidate").get<string>();
        auto c = load(store, id, parent, base, true);
        ensure(request.at("authorization") == c.record.at("authorization"), "wrong authorization");
        report = check(store, base, c.image, c.plan, id, request.at("authorization"),
                       config(request.value("diagnostics", J::object()), c.plan.threads), stage,
                       "checked");
        report["replay"] = "passed";
    } else if (action == "compare") {
        fields(request, {"schema", "project", "revision", "candidates", "view"});
        const auto &ids = request.at("candidates");
        require(ids.is_array() && !ids.empty() && ids.size() <= 4, "choose 1..4 candidates");
        int i = 0;
        for (const auto &id : ids) {
            auto c = load(store, id, parent, base, false);
            J item = {{"candidate", id}, {"pixels", c.record.at("pixels")}};
            studio::inspect_images(base, &c.image, request.value("view", J::object()),
                                   "choice-" + to_string(++i), stage, item, c.plan.threads,
                                   c.plan.gate);
            report["candidates"].push_back(std::move(item));
        }
        report["status"] = "review";
    } else
        throw invalid_argument("unknown project job");
    report.update({{"schema", "pixelweave.report/0.2-draft.2"},
                   {"projectId", store.id()},
                   {"revision", parent},
                   {"private", true},
                   {"publicReady", false}});
    save(stage.path() / "report.json", report.dump(2) + "\n", false);
    Store(store.directory()).check_parent(parent);
    commit_point();
    stage.publish();
    return report;
}

J decide(Store &store, const string &parent, const string &candidate, const J &decision) {
    store.check_parent(parent);
    auto base = store.frame(parent);
    auto c = load(store, candidate, parent, base, true);
    auto checked = validate_review(store, candidate, parent, decision, c);
    return store.accept(parent, base, c.image, {{"decision", decision}, {"checked", checked}});
}
J approve_frame(const Store &store, const string &revision, const Raster &image) {
    auto current = store.revision(revision);
    require(current.contains("approval"), "no approved candidate for this version");
    auto evidence = store.object(current.at("evidence"));
    auto decision = evidence.at("decision");
    string parent = current.at("parent"), id = decision.at("candidate");
    auto c = load(store, id, parent, store.frame(parent), true);
    auto verification = validate_review(store, id, parent, decision, c);
    ensure(verification == evidence.at("checked") && c.image.data == image.data &&
               current.at("approval") == studio::hash(evidence.dump() + parent + pixel_id(image)),
           "approval mismatch");
    return verification;
}
// A clean dependency chain starts with an isolated edit directly on the
// imported frame. All later edits must replay from the preceding result,
// using only registered constraints and that same frame as their donor.
J prove_privacy(const Store &store, const string &revision, const J &removal) {
    auto refuse = [](const string &why) { throw Refusal("PRIVACY_UNPROVEN", why); };
    vector<string> chain;
    string root = revision;
    while (!store.revision(root).at("parent").get<string>().empty()) {
        chain.push_back(root);
        root = store.revision(root).at("parent");
    }
    if (chain.empty())
        refuse("no removal in history");
    reverse(chain.begin(), chain.end());
    auto info = store.describe();
    auto input = delivery::decode(store.get(info.at("sourceSha256")), info.at("sourceFormat"));
    if (store.revision(root).at("pixels") != pixel_id(input))
        refuse("source or renderer mismatch");
    size_t covered = 0;
    string parent = root;
    vector<uint8_t> zone;
    for (const auto &next : chain) {
        auto node = store.revision(next);
        auto evidence = store.object(node.at("evidence"));
        const auto &decision = evidence.at("decision");
        string id = decision.at("candidate");
        auto c = load(store, id, parent, input, true);
        validate_review(store, id, parent, decision, c);
        if (node.at("pixels") != pixel_id(c.image))
            refuse("revision did not replay from the isolated parent");
        if (parent == root) {
            auto request = store.object(c.record.at("request"));
            if (!request.contains("removal") || request.at("removal") != removal ||
                c.plan.sensitive.empty())
                refuse("first edit must isolate this exact sensitive mask and margin");
            zone = c.plan.sensitive;
            covered = count(zone.begin(), zone.end(), 1);
            for (int pattern = 0; pattern < 3; ++pattern) {
                auto changed = input;
                uint32_t state = 7729;
                for (size_t i = 0; i < zone.size(); ++i) {
                    if (!zone[i])
                        continue;
                    state = 1664525u * state + 1013904223u;
                    bool marker = ((i % input.w) / 4 + (i / input.w) / 4) % 2;
                    auto &s = changed.data[i];
                    for (int k = 0; k < 3; ++k) {
                        bool high = pattern == 1 ? (state >> (k + 12)) & 1u
                                                 : pattern == 2 && (marker != (k == 1));
                        s[k] = high ? 65535 : 0;
                    }
                    if (!c.plan.gate.lock_alpha)
                        s[3] = pattern == 0 ? 0 : 65535;
                }
                auto repeat = repair::solve(changed, c.plan, c.record.at("variant"));
                if (repeat.raster.data != c.image.data ||
                    repeat.sources.size() != c.record.at("sources").size())
                    refuse("counterfactual changed repair");
                for (size_t k = 0; k < repeat.sources.size(); ++k)
                    if (c.record.at("sources").at(k) !=
                        studio::hash(studio::encode_png(repeat.sources[k])))
                        refuse("counterfactual changed sampling");
            }
        }
        for (size_t i = 0; i < zone.size(); ++i)
            if (zone[i] && c.image.data[i][3] != 65535)
                refuse("later edit introduced transparency in the sensitive region");
        input = std::move(c.image);
        parent = next;
    }
    return {{"status", "passed"},
            {"covered", covered},
            {"counterfactuals", 3},
            {"replayedRevisions", chain.size()},
            {"scope", "declared-mask-and-margin"}};
}
} // namespace pw::workspace
