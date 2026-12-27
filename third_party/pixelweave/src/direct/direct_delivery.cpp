#include "direct_internal.hpp"

namespace pw::direct {
using namespace std;
using namespace detail;
using studio::J;
using studio::Raster;
using studio::Sample;

namespace detail {

void validate_commit_request(const J &req) {
    check_allowed_fields(
        req, {"schema", "phase", "requestId", "base", "preparedRequestId", "candidate", "decisionRef"},
        "commit request");
    for (auto k :
         {"schema", "phase", "requestId", "base", "preparedRequestId", "candidate", "decisionRef"}) {
        if (!req.contains(k))
            throw DirectError(2, "INVALID_INPUT", string("missing required field: ") + k);
    }
    request_is_v2(req);
    if (!req.at("phase").is_string() || req.at("phase") != "commit")
        throw DirectError(2, "INVALID_INPUT", "expected phase=commit");
    require_direct_id(req.at("requestId"), "requestId");
    validate_base(req.at("base"));
    require_direct_id(req.at("preparedRequestId"), "preparedRequestId");
    require_direct_id(req.at("candidate"), "candidate");
    require_direct_id(req.at("decisionRef"), "decisionRef");
}

void require_removal_proof(const J &candidate, const string &digest) {
    auto proof = candidate.value("privacyProof", J::object());
    if (candidate.value("docClass", "") != "A" ||
        candidate.at("output").value("privacy", "") != "redacted" ||
        proof.value("status", "") != "passed" || proof.value("counterfactuals", 0) != 3 ||
        !proof.value("byteIdentical", false) || proof.value("artifactSha256", "") != digest)
        throw DirectError(3, "PRIVACY_UNPROVEN", "no matching removal proof for these bytes");
}

J independent_audit_bytes(const string &bytes, const Raster &approved,
                          const string &format, const string &precision,
                          const string &privacy, size_t max_bytes) {
    IndependentAuditScope audit_scope;
    if (bytes.size() > min(max_bytes, delivery::byte_limit))
        throw DirectError(3, "OUTPUT_LIMIT", "deliverable exceeds configured maxBytes limit");

    if (format == "png") {
        Raster decoded;
        try {
            decoded = studio::decode_png(bytes);
        } catch (const exception &e) {
            throw DirectError(3, "NONCANONICAL_PNG", string("invalid PNG: ") + e.what());
        }
        size_t quantized = 0;
        Raster expected = (precision == "native")
                              ? strip_hidden_rgb(approved)
                              : strip_hidden_rgb(
                                    to_srgb8_raster(approved, precision == "srgb8-derived", quantized));
        if (decoded.w != expected.w || decoded.h != expected.h || decoded.depth != expected.depth ||
            decoded.linear != expected.linear || decoded.data != expected.data)
            throw DirectError(3, "PIXEL_MISMATCH", "PNG readback samples disagree with approved frame");
        if (bytes != studio::encode_png(expected))
            throw DirectError(3, "NONCANONICAL_PNG", "unexpected PNG chunks or encoding");
        size_t hidden = count_if(decoded.data.begin(), decoded.data.end(),
                                 [](const Sample &s) { return !s[3] && (s[0] || s[1] || s[2]); });
        if (hidden != 0)
            throw DirectError(3, "HISTORY_PRESENT", "hidden RGB under alpha=0 in public PNG");
        return {{"status", "passed"},
                {"format", "png"},
                {"precision", precision},
                {"privacy", privacy},
                {"bytes", bytes.size()},
                {"sha256", studio::hash(bytes)},
                {"changedPixels", 0},
                {"hiddenRgbPixels", 0},
                {"history", "none"}};
    }

    bool compressed = (format == "svgz");
    if (compressed != bytes.starts_with("\x1f\x8b"))
        throw DirectError(3, "NONCANONICAL_SVG", "format and gzip container header disagree");
    string xml;
    try {
        xml = compressed ? unpack_svg(bytes) : bytes;
    } catch (const exception &e) {
        throw DirectError(3, "NONCANONICAL_SVG", string("invalid or trailing SVGZ: ") + e.what());
    }
    if (xml.size() > delivery::byte_limit)
        throw DirectError(3, "OUTPUT_LIMIT", "unpacked SVG exceeds 256 MiB");
    if (compressed && gzip(xml) != bytes)
        throw DirectError(3, "NONCANONICAL_SVG", "unexpected SVGZ encoding or metadata");
    if (xml.find("<desc") != string::npos || xml.find("<metadata") != string::npos ||
        xml.find("<!--") != string::npos || xml.find("<!DOCTYPE") != string::npos ||
        xml.find("<?") != string::npos)
        throw DirectError(3, "HISTORY_PRESENT",
                          "public SVG contains forbidden metadata, comments, or history");

    size_t quantized = 0;
    Raster target_r = to_srgb8_raster(approved, precision == "srgb8-derived", quantized);
    Image expected_img = raster_to_image_clean(target_r);
    delivery::Coverage cov = delivery::prove(xml, expected_img);
    auto rendered = render(xml, expected_img.w, expected_img.h);
    auto err = compare(expected_img, rendered);
    if (err.changed != 0 || err.maximum != 0)
        throw DirectError(3, "RENDER_MISMATCH", "independent librsvg render diverged from approved");
    return {{"status", "passed"},
            {"format", format},
            {"precision", precision},
            {"privacy", privacy},
            {"bytes", bytes.size()},
            {"xmlBytes", xml.size()},
            {"sha256", studio::hash(bytes)},
            {"paths", cov.paths},
            {"segments", cov.segments},
            {"groups", cov.groups},
            {"opacityGroups", cov.alpha_groups},
            {"visiblePixels", cov.visible},
            {"missingPixels", 0},
            {"overdrawPixels", 0},
            {"changedPixels", 0},
            {"hiddenRgbPixels", 0},
            {"quantizedPixels", quantized},
            {"history", "none"}};
}

} // namespace detail

J DirectProject::authorize(const string &prepared_request_id, const string &candidate_id,
                           const string &decision_ref, const string &reason, const string &target) {
    if (!target.empty())
        studio::valid_name(target);
    if (!valid_direct_id(prepared_request_id) || !valid_direct_id(candidate_id) ||
        !valid_direct_id(decision_ref))
        throw DirectError(2, "INVALID_INPUT", "invalid authorize identifiers");
    if (reason.find_first_not_of(" \t\r\n") == string::npos || reason.size() > 4096)
        throw DirectError(2, "INVALID_INPUT", "non-empty review reason required");
    if (consumed_decisions_.contains(decision_ref))
        throw DirectError(5, "ID_CONFLICT", "decisionRef has already been consumed");

    J prep;
    if (!read_idempotency_record(prepared_request_id, prep) || prep.at("phase") != "prepare") {
        if (draft_marker_exists(root_, prepared_request_id))
            throw DirectError(2, "DRAFT_CANNOT_AUTHORIZE",
                              "phase=draft responses cannot be authorized; re-run the same edit "
                              "with phase=prepare");
        throw DirectError(3, "APPROVAL_MISMATCH",
                          "unknown preparedRequestId: " + prepared_request_id);
    }

    const J *chosen = nullptr;
    for (const auto &c : prep.at("response").at("candidates")) {
        if (c.at("candidate") == candidate_id) {
            chosen = &c;
            break;
        }
    }
    if (!chosen)
        throw DirectError(3, "APPROVAL_MISMATCH", "unknown candidate: " + candidate_id);

    J dec_record = {{"schema", "pixelweave.direct.decision/0.1"},
                    {"decisionRef", decision_ref},
                    {"project", project_name_},
                    {"projectId", project_id_},
                    {"revision", prep.at("response").at("base").at("revision")},
                    {"revisionHash", prep.at("response").at("base").at("revisionHash")},
                    {"epoch", prep.at("response").at("base").at("epoch")},
                    {"preparedRequestId", prepared_request_id},
                    {"candidate", candidate_id},
                    {"bindingDigest", chosen->at("bindingDigest")},
                    {"reason", reason},
                    {"engine", PW_VERSION}};

    if (!target.empty())
        dec_record["deliver"] = target;
    fs::path dpath = root_ / "decisions" / (decision_ref + ".json");
    string payload = canonical_json(dec_record);
    if (fs::exists(leaf_status(dpath))) {
        if (studio::read_file(dpath, studio::request_limit) != payload)
            throw DirectError(5, "ID_CONFLICT",
                              "decisionRef already bound to a different approval");
    } else {
        checked_write_exclusive(dpath, payload);
        workspace::persist(root_ / "decisions");
    }
    return {{"schema", kDirectReportSchema},
            {"status", "authorized"},
            {"publicReady", false},
            {"decisionRef", decision_ref},
            {"preparedRequestId", prepared_request_id},
            {"candidate", candidate_id},
            {"bindingDigest", chosen->at("bindingDigest")}};
}

J DirectProject::deliver_artifact(const string &req_id, const string &rev_sha,
                                  const string &rev_alias, uint64_t new_epoch, const string &format,
                                  const string &precision, const string &privacy,
                                  const string &bytes, const J &audit_report,
                                  const fs::path &deliver_path, size_t max_bytes,
                                  const string &request_hash, bool unchanged,
                                  const string &report_schema) const {
    if (studio::hash(bytes) != audit_report.at("sha256").get<string>())
        throw DirectError(3, "PIXEL_MISMATCH", "delivery differs from audited artifact");
    if (bytes.size() > min(max_bytes, delivery::byte_limit))
        throw DirectError(3, "OUTPUT_LIMIT", "deliverable exceeds maxBytes");

    J delivery_info = {{"delivered", false}};
    if (!deliver_path.empty()) {
        J receipt = {{"status", "committed_pending_delivery"}, {"requestSha256", request_hash},
                     {"target", target_id(deliver_path)}, {"revisionHash", rev_sha},
                     {"epoch", new_epoch}, {"audit", audit_report}, {"unchanged", unchanged}};
        write_delivery_record(req_id, receipt);
        bool same = false;
        try {
            if (fault_enabled("PW_FAULT_FAIL_DELIVERY"))
                throw runtime_error("simulated delivery I/O failure");
            same = fs::is_regular_file(leaf_status(deliver_path)) &&
                   studio::read_file(deliver_path, delivery::byte_limit) == bytes;
            if (!same)
                checked_write_replace(deliver_path, bytes);
            auto readback = studio::read_file(deliver_path, delivery::byte_limit);
            if (readback != bytes ||
                studio::hash(readback) != audit_report.at("sha256").get<string>())
                throw runtime_error("post-publish readback hash mismatch");
            if (!deliver_path.parent_path().empty())
                workspace::persist(deliver_path.parent_path());
        } catch (const exception &e) {
            throw DirectError(
                1, "DELIVERY_FAILED",
                string("revision committed but delivery failed; retry same commit request: ") +
                    e.what(),
                {{"status", "committed_pending_delivery"},
                 {"publicReady", false},
                 {"revision", rev_alias},
                 {"revisionHash", rev_sha},
                 {"epoch", new_epoch}});
        }
        receipt["status"] = "delivered";
        write_delivery_record(req_id, receipt);
        delivery_info = {{"delivered", true}, {"rewritten", !same},
                         {"file", deliver_path.filename().string()},
                         {"bytes", bytes.size()},
                         {"sha256", audit_report.at("sha256")}};
    }

    return {{"schema", report_schema},
            {"phase", "commit"},
            {"status", unchanged ? "unchanged" : deliver_path.empty() ? "committed" : "published"},
            {"publicReady", !deliver_path.empty()},
            {"requestId", req_id},
            {"project", project_name_},
            {"projectId", project_id_},
            {"docClass", doc_class_},
            {"revision", rev_alias},
            {"revisionHash", rev_sha},
            {"epoch", new_epoch},
            {"format", format},
            {"precision", precision},
            {"privacy", privacy},
            {"unchanged", unchanged},
            {"delivery", delivery_info},
            {"audit", audit_report}};
}

bool DirectProject::revision_is_redacted(const string &rev_sha) const {
    string cur = rev_sha;
    size_t hops = 0;
    while (!cur.empty() && hops <= revisions_.size() + 1) {
        ++hops;
        auto doc = load_revision_doc(cur);
        if (doc.contains("evidence")) {
            auto ev = get_json_blob(doc.at("evidence"));
            if (ev.contains("audit") && ev.at("audit").is_object() &&
                ev.at("audit").value("privacy", string("clean")) == "redacted")
                return true;
            if (ev.contains("candidate") && ev.at("candidate").is_object() &&
                ev.at("candidate").contains("output") && ev.at("candidate").at("output").is_object() &&
                ev.at("candidate").at("output").value("privacy", string("clean")) == "redacted")
                return true;
        }
        auto pit = parents_.find(cur);
        if (pit == parents_.end())
            break;
        cur = pit->second;
    }
    return false;
}

J DirectProject::publish_or_verify_bundle(const string &req_id, const string &rev_sha,
                                          uint64_t saved_epoch, const J &audit_report,
                                          const string &request_hash, bool unchanged,
                                          const fs::path &deliver_path, const fs::path &deliver_dir,
                                          bool compress, Order order,
                                          const J *prev_receipt) const {
    const string cur_bundle_target = target_id(deliver_dir);
    if (prev_receipt && prev_receipt->is_object()) {
        const string prev_bt = prev_receipt->value("bundleTarget", "");
        if (!prev_bt.empty() && prev_bt != cur_bundle_target)
            throw DirectError(5, "ID_CONFLICT", "bundle delivery target differs from first attempt");
        if (fs::exists(leaf_status(deliver_dir)) && prev_bt == cur_bundle_target &&
            prev_receipt->contains("bundleFiles") && prev_receipt->at("bundleFiles").is_object() &&
            prev_receipt->contains("bundle")) {
            if (!fs::is_directory(leaf_status(deliver_dir)))
                throw DirectError(5, "ID_CONFLICT",
                                  "bundle delivery target changed after the original attempt");
            for (const auto &[fname, expected_sha] : prev_receipt->at("bundleFiles").items()) {
                fs::path fp = deliver_dir / fname;
                if (!fs::is_regular_file(leaf_status(fp)) ||
                    studio::hash(studio::read_file(fp, delivery::byte_limit)) !=
                        expected_sha.get<string>())
                    throw DirectError(5, "ID_CONFLICT",
                                      "bundle delivery target changed after the original attempt");
            }
            return prev_receipt->at("bundle");
        }
    }

    J receipt = prev_receipt && prev_receipt->is_object()
                    ? *prev_receipt
                    : J{{"requestSha256", request_hash},
                        {"target", target_id(deliver_path)},
                        {"revisionHash", rev_sha},
                        {"epoch", saved_epoch},
                        {"audit", audit_report},
                        {"unchanged", unchanged}};
    receipt["status"] = "committed_pending_delivery";
    receipt["bundleTarget"] = cur_bundle_target;
    receipt["order"] = order == Order::bands ? "bands" : "color";
    write_delivery_record(req_id, receipt);

    J bundle = deliver_bundle(deliver_dir, rev_sha, compress, order);
    J bundle_files = J::object();
    for (const auto &[_, fobj] : bundle.at("files").items()) {
        fs::path fp(fobj.at("path").get<string>());
        bundle_files[fp.filename().string()] = fobj.at("sha256");
    }
    receipt["status"] = "delivered";
    receipt["bundleTarget"] = cur_bundle_target;
    receipt["bundleFiles"] = std::move(bundle_files);
    receipt["bundle"] = bundle;
    write_delivery_record(req_id, receipt);
    return bundle;
}

J DirectProject::commit(const J &request, const fs::path &requested_path, bool host_auto_authorize,
                        size_t max_bytes, const fs::path &deliver_dir, bool compress_bundle) {
    (void)request_is_v2(request);
    validate_commit_request(request);
    const string req_id = request.at("requestId").get<string>();
    const string req_canon_hash = canonical_hash(request);
    fs::path deliver_path = requested_path;
    string dec_ref = request.at("decisionRef");
    fs::path dpath = root_ / "decisions" / (dec_ref + ".json");
    if (fs::is_regular_file(leaf_status(dpath))) {
        auto decision = studio::parse_request(studio::read_file(dpath, studio::request_limit), 64);
        if (decision.contains("deliver")) {
            string name = decision.at("deliver");
            studio::valid_name(name);
            auto bound = root_.parent_path() / name;
            if (!deliver_path.empty() && target_id(deliver_path) != target_id(bound))
                throw DirectError(3, "APPROVAL_MISMATCH", "delivery target differs from authorization");
            deliver_path = bound;
        }
    }
    auto remember = [&](J response) {
        write_idempotency_record(req_id, {{"phase", "commit"}, {"requestSha256", req_canon_hash},
                                          {"response", response}});
        return response;
    };

    J existing, receipt;
    const bool recorded = read_idempotency_record(req_id, existing);
    const bool attempted = read_delivery_record(req_id, receipt);
    auto event = committed_requests_.find(req_id);
    if (recorded || attempted || event != committed_requests_.end()) {
        if ((recorded && existing.value("requestSha256", "") != req_canon_hash) ||
            (attempted && receipt.value("requestSha256", "") != req_canon_hash) ||
            (event != committed_requests_.end() && event->second.at("requestSha256") != req_canon_hash))
            throw DirectError(5, "ID_CONFLICT", "commit requestId already bound to different content");
        const J &record = attempted ? receipt : recorded ? existing.at("response") : event->second;
        const string rev = record.contains("revisionHash") ? record.at("revisionHash") : record.at("revision");
        const string target = record.value("target", "");
        if (!target.empty() && target_id(deliver_path) != target)
            throw DirectError(5, "ID_CONFLICT", "delivery target differs from first attempt");
        const string prev_bundle_target =
            attempted ? receipt.value("bundleTarget", "")
                      : (event != committed_requests_.end() ? event->second.value("bundleTarget", "") : "");
        if (!prev_bundle_target.empty() && !deliver_dir.empty() &&
            target_id(deliver_dir) != prev_bundle_target)
            throw DirectError(5, "ID_CONFLICT", "bundle delivery target differs from first attempt");
        const bool noop = record.value("unchanged", false);
        auto doc = load_revision_doc(rev);
        const J audit = record.contains("audit") ? record.at("audit")
                                                 : get_json_blob(doc.at("evidence")).at("audit");
        const string fmt = audit.at("format"), prec = audit.at("precision"), priv = audit.at("privacy");
        string ord_str = record.value("order", string(""));
        if (ord_str.empty() && doc.contains("evidence")) {
            auto ev = get_json_blob(doc.at("evidence"));
            if (ev.contains("candidate") && ev.at("candidate").contains("output"))
                ord_str = ev.at("candidate").at("output").value("order", string("color"));
        }
        if (ord_str.empty())
            ord_str = "color";
        const Order replay_order = (ord_str == "bands") ? Order::bands : Order::color;
        if (priv == "redacted")
            require_removal_proof(get_json_blob(doc.at("evidence")).at("candidate"), audit.at("sha256"));
        if (!deliver_dir.empty() && (priv == "redacted" || revision_is_redacted(rev)))
            throw DirectError(3, "PRIVACY_UNPROVEN",
                              "redacted revision cannot export unredacted original bundle; use single-file --deliver");
        string bytes;
        if (fmt == "png") {
            auto master = reconstruct_master(rev);
            size_t q = 0;
            if (prec != "native")
                master = to_srgb8_raster(master, prec == "srgb8-derived", q);
            bytes = studio::encode_png(strip_hidden_rgb(master));
        } else {
            bytes = load_vector_root(rev);
            if (noop && doc_class_ == "A") {
                delivery::SpanIndex idx;
                if (!delivery::SpanIndex::parse_standalone(bytes, idx, 64))
                    throw DirectError(1, "CORRUPT_STORE", "invalid unchanged revision");
                bytes = idx.emit_canonical_from_geometry(nullptr, fmt == "svgz", replay_order);
            }
            if (fmt == "svgz")
                bytes = gzip(bytes);
        }
        if (attempted && !deliver_path.empty() && fs::exists(leaf_status(deliver_path)) &&
            (!fs::is_regular_file(leaf_status(deliver_path)) ||
             studio::read_file(deliver_path, delivery::byte_limit) != bytes))
            throw DirectError(5, "ID_CONFLICT", "delivery target changed after the original attempt");
        if ((!deliver_path.empty() || !deliver_dir.empty()) && rev != current_sha())
            throw DirectError(5, "STALE_PARENT", "cannot republish an obsolete revision");
        const uint64_t saved_epoch = record.contains("epoch") ? record.at("epoch").get<uint64_t>()
                                                              : record.at("sequence").get<uint64_t>() + 1;
        J out = deliver_artifact(req_id, rev, sha_to_alias_.at(rev), saved_epoch, fmt, prec,
                                 priv, bytes, audit, deliver_path, max_bytes, req_canon_hash, noop,
                                 report_schema_for_req(request));
        if (!deliver_dir.empty()) {
            J refreshed_receipt;
            const bool has_rc = read_delivery_record(req_id, refreshed_receipt);
            const J *rc_ptr = has_rc ? &refreshed_receipt : (attempted ? &receipt : nullptr);
            J bundle = publish_or_verify_bundle(req_id, rev, saved_epoch, audit, req_canon_hash,
                                                noop, deliver_path, deliver_dir,
                                                compress_bundle || fmt == "svgz", replay_order,
                                                rc_ptr);
            out["bundle"] = std::move(bundle);
            out["publicReady"] = true;
            if (!noop)
                out["status"] = "published";
        }
        return remember(std::move(out));
    }

    const auto &base_ref = request.at("base");
    if (base_ref.at("project") != project_name_)
        throw DirectError(5, "STALE_PARENT", "base.project mismatch");
    string parent_sha = resolve_revision(base_ref.at("revision").get<string>());
    uint64_t parent_epoch = base_ref.at("epoch").get<uint64_t>();
    if (parent_sha != current_sha() || parent_epoch != epoch())
        throw DirectError(5, "STALE_PARENT",
                          "base revision or epoch is stale (including after undo/redo)",
                          {{"currentRevision", current_alias()},
                           {"currentRevisionHash", current_sha()},
                           {"currentEpoch", epoch()},
                           {"hint", "Update base.revision and base.epoch from currentRevision/currentEpoch and retry"}});

    string prep_id = request.at("preparedRequestId").get<string>();
    string cand_id = request.at("candidate").get<string>();

    J prep;
    if (!read_idempotency_record(prep_id, prep) || prep.at("phase") != "prepare") {
        if (draft_marker_exists(root_, prep_id))
            throw DirectError(2, "DRAFT_CANNOT_AUTHORIZE",
                              "phase=draft responses cannot be committed; re-run the same edit "
                              "with phase=prepare and obtain a host decision");
        throw DirectError(3, "APPROVAL_MISMATCH", "unknown preparedRequestId: " + prep_id);
    }
    const J *cand_summary = nullptr;
    for (const auto &c : prep.at("response").at("candidates")) {
        if (c.at("candidate") == cand_id) {
            cand_summary = &c;
            break;
        }
    }
    if (!cand_summary)
        throw DirectError(3, "APPROVAL_MISMATCH", "candidate not found in prepared request");

    J cand_rec = get_json_blob(cand_summary->at("recordSha256").get<string>());
    if (cand_rec.at("parent") != current_sha() ||
        cand_rec.at("parentEpoch").get<uint64_t>() != epoch())
        throw DirectError(5, "STALE_PARENT", "prepared candidate bound to stale parent/epoch");

    if (consumed_decisions_.contains(dec_ref))
        throw DirectError(3, "APPROVAL_MISMATCH", "decisionRef already consumed (replay blocked)");
    if (!fs::is_regular_file(leaf_status(dpath))) {
        if (host_auto_authorize) {
            authorize(prep_id, cand_id, dec_ref, "host-policy-auto");
        } else {
            throw DirectError(
                3, "APPROVAL_MISMATCH",
                "missing host authorization for decisionRef (agent cannot self-approve)");
        }
    }
    auto dec = studio::parse_request(studio::read_file(dpath, studio::request_limit), 64);
    if (dec.at("projectId") != project_id_ || dec.at("revisionHash") != current_sha() ||
        dec.at("epoch").get<uint64_t>() != epoch() || dec.at("preparedRequestId") != prep_id ||
        dec.at("candidate") != cand_id || dec.at("bindingDigest") != cand_rec.at("bindingDigest")) {
        throw DirectError(3, "APPROVAL_MISMATCH",
                          "decisionRef binding does not match frozen candidate, parent, or epoch");
    }

    if (!cand_rec.value("diagnosticsComplete", true))
        throw DirectError(4, "DIAGNOSTIC_INCOMPLETE",
                          "cannot commit candidate with incomplete diagnostics");
    if (cand_rec.value("hardFailed", false))
        throw DirectError(4, "REVIEW_REQUIRED",
                          "candidate failed hard diagnostic check; revise guides before commit");

    const string fmt = cand_rec.at("output").at("format").get<string>();
    const string prec = cand_rec.at("output").at("precision").get<string>();
    const string priv = cand_rec.at("output").at("privacy").get<string>();
    const string ord_str = cand_rec.at("output").value("order", string("color"));
    const Order out_order = (ord_str == "bands") ? Order::bands : Order::color;
    const bool want_compress = compress_bundle || (fmt == "svgz");
    const bool unchanged = cand_rec.value("unchanged", false);
    if (priv == "redacted" && (doc_class_ != "A" || unchanged))
        throw DirectError(3, "PRIVACY_UNPROVEN", "removal needs a new proven revision");
    if (!deliver_dir.empty() && (priv == "redacted" || revision_is_redacted(current_sha())))
        throw DirectError(3, "PRIVACY_UNPROVEN",
                          "redacted revision cannot export unredacted original bundle; use single-file --deliver");

    if (unchanged) {
        string cur_vec = read_vector(cand_rec);
        Raster cur_master = reconstruct_master(current_sha());
        size_t q = 0;
        string bytes;
        if (fmt == "png") {
            Raster t = (prec == "native") ? cur_master
                                          : to_srgb8_raster(cur_master, prec == "srgb8-derived", q);
            bytes = studio::encode_png(strip_hidden_rgb(t));
        } else {
            bytes = (fmt == "svgz") ? gzip(cur_vec) : cur_vec;
        }
        auto audit = independent_audit_bytes(bytes, cur_master, fmt, prec, priv, max_bytes);
        J out = deliver_artifact(req_id, current_sha(), current_alias(), epoch(), fmt, prec,
                                 priv, bytes, audit, deliver_path, max_bytes, req_canon_hash, true,
                                 report_schema_for_req(request));
        if (!deliver_dir.empty()) {
            J refreshed_receipt;
            const bool has_rc = read_delivery_record(req_id, refreshed_receipt);
            J bundle = publish_or_verify_bundle(req_id, current_sha(), epoch(), audit,
                                                req_canon_hash, true, deliver_path, deliver_dir,
                                                want_compress, out_order,
                                                has_rc ? &refreshed_receipt : nullptr);
            out["bundle"] = std::move(bundle);
            out["publicReady"] = true;
        }
        return remember(std::move(out));
    }

    Raster base_master = reconstruct_master(current_sha());
    Raster cand_master = base_master;
    string patch_sha = cand_rec.at("patch").get<string>();
    workspace::apply_patch(cand_master, get_blob(patch_sha));
    if (workspace::pixel_id(cand_master) != cand_rec.at("pixels").get<string>())
        throw DirectError(1, "CORRUPT_STORE", "candidate pixel digest mismatch before commit");
    string cand_vec_sha = cand_rec.at("vectorRoot").get<string>();
    string cand_svg = read_vector(cand_rec);

    size_t q = 0;
    string out_bytes;
    if (fmt == "png") {
        Raster t = (prec == "native") ? cand_master
                                      : to_srgb8_raster(cand_master, prec == "srgb8-derived", q);
        out_bytes = studio::encode_png(strip_hidden_rgb(t));
    } else {
        out_bytes = (fmt == "svgz") ? gzip(cand_svg) : cand_svg;
    }

    J audit = independent_audit_bytes(out_bytes, cand_master, fmt, prec, priv, max_bytes);
    if (priv == "redacted")
        require_removal_proof(cand_rec, audit.at("sha256"));

    auto prior_doc = load_revision_doc(current_sha());
    auto patch_data = get_blob(patch_sha);
    size_t dist = prior_doc.at("distance").get<size_t>() + 1;
    size_t delta_bytes = prior_doc.at("deltaBytes").get<size_t>() + patch_data.size();
    string new_alias = format_alias(revisions_.size() + 1);

    J evidence = {{"decision", dec},
                  {"candidate", cand_rec},
                  {"audit", audit},
                  {"requestId", req_id}};
    string ev_sha = put_blob(canonical_json(evidence));

    J rev_doc = {{"schema", "pixelweave.direct.revision/0.1"},
                 {"projectId", project_id_},
                 {"parent", current_sha()},
                 {"alias", new_alias},
                 {"docClass", doc_class_},
                 {"engine", PW_VERSION},
                 {"vectorRoot", cand_vec_sha},
                 {"patch", patch_sha},
                 {"patchBytes", patch_data.size()},
                 {"pixels", cand_rec.at("pixels")},
                 {"evidence", ev_sha},
                 {"bindingDigest", cand_rec.at("bindingDigest")},
                 {"width", width_},
                 {"height", height_},
                 {"depth", cand_master.depth},
                 {"transfer", cand_master.linear ? "linear" : "srgb"},
                 {"tileSize", 64}};
    if (cand_rec.contains("geometryStats") && cand_rec.at("geometryStats").contains("totalSpans"))
        rev_doc["spanCount"] = cand_rec.at("geometryStats").at("totalSpans");
    if (cand_rec.contains("sourceMaps")) {
        rev_doc["sourceMaps"] = cand_rec.at("sourceMaps");
        for (const auto &id : rev_doc.at("sourceMaps"))
            get_blob(id.get<string>());
    }
    if (cand_rec.contains("vectorParts"))
        rev_doc["vectorParts"] = cand_rec.at("vectorParts");
    if (dist >= 20 || delta_bytes > cand_master.data.size() * sizeof(Sample) / 2) {
        rev_doc["checkpoint"] = put_blob(encode_master_png(cand_master));
        dist = 0;
        delta_bytes = 0;
    }
    rev_doc["distance"] = dist;
    rev_doc["deltaBytes"] = delta_bytes;
    string new_rev_sha = put_blob(canonical_json(rev_doc));

    append_event({{"action", "commit"},
                  {"branch", active_branch_},
                  {"parent", current_sha()},
                  {"parentEpoch", parent_epoch},
                  {"revision", new_rev_sha},
                  {"alias", new_alias},
                  {"decisionRef", dec_ref},
                  {"requestId", req_id},
                  {"requestSha256", req_canon_hash},
                  {"target", target_id(deliver_path)},
                  {"bundleTarget", target_id(deliver_dir)},
                  {"order", ord_str},
                  {"bindingDigest", cand_rec.at("bindingDigest")}});

    J out = deliver_artifact(req_id, new_rev_sha, new_alias, epoch(), fmt, prec, priv,
                             out_bytes, audit, deliver_path, max_bytes, req_canon_hash,
                             false, report_schema_for_req(request));
    if (!deliver_dir.empty()) {
        J refreshed_receipt;
        const bool has_rc = read_delivery_record(req_id, refreshed_receipt);
        J bundle = publish_or_verify_bundle(req_id, new_rev_sha, epoch(), audit, req_canon_hash,
                                            false, deliver_path, deliver_dir, want_compress,
                                            out_order, has_rc ? &refreshed_receipt : nullptr);
        out["bundle"] = std::move(bundle);
        out["publicReady"] = true;
        out["status"] = "published";
    }
    return remember(std::move(out));
}

J DirectProject::deliver_bundle(const fs::path &bundle_dir, const string &revision_opt,
                                bool compress, Order order) const {
    if (bundle_dir.empty())
        throw DirectError(2, "INVALID_INPUT", "deliver_bundle requires a destination directory");
    string rev_sha = revision_opt.empty() ? current_sha() : resolve_revision(revision_opt);
    if (revision_is_redacted(rev_sha))
        throw DirectError(3, "PRIVACY_UNPROVEN",
                          "redacted revision cannot export unredacted original bundle; use single-file --deliver");
    string r01_sha = alias_to_sha_.at("r01");

    Raster r01_master = reconstruct_master(r01_sha);
    string orig_png;
    if (source_format_ == "png") {
        orig_png = get_blob(original_blob_);
    } else {
        orig_png = delivery::build(r01_master, "png", "native").bytes;
    }

    auto to_clean_img = [](const Raster &r) -> Image {
        if (r.depth == 8 && !r.linear)
            return raster_to_image_clean(r);
        size_t q = 0;
        return raster_to_image_clean(to_srgb8_raster(r, true, q));
    };
    const Image r01_img = to_clean_img(r01_master);
    const string orig_stored = load_vector_root(r01_sha);
    try {
        delivery::prove(orig_stored, r01_img);
    } catch (const delivery::Refusal &e) {
        throw DirectError(5, "AUDIT_FAILED",
                          string("original vectorRoot failed clean zero-history pure-vector audit: ") +
                              e.what());
    }

    Raster edited_master = (rev_sha == r01_sha) ? r01_master : reconstruct_master(rev_sha);
    const Image edited_img = (rev_sha == r01_sha) ? r01_img : to_clean_img(edited_master);
    if (rev_sha != r01_sha) {
        const string edited_stored = load_vector_root(rev_sha);
        try {
            delivery::prove(edited_stored, edited_img);
        } catch (const delivery::Refusal &e) {
            throw DirectError(5, "AUDIT_FAILED",
                              string("edited vectorRoot failed clean zero-history pure-vector audit: ") +
                                  e.what());
        }
    }

    const string vec_fmt = compress ? "svgz" : "svg";
    const string orig_vec_name = compress ? "original.svgz" : "original.svg";
    const string edit_vec_name = compress ? "edited.svgz" : "edited.svg";
    delivery::Artifact orig_vec_art;
    delivery::Artifact edit_vec_art;
    {
        IndependentAuditScope audit_scope;
        orig_vec_art = delivery::build(r01_master, vec_fmt, "srgb8-derived", nullptr,
                                       delivery::byte_limit, order);
        if (rev_sha == r01_sha) {
            edit_vec_art = orig_vec_art;
        } else {
            edit_vec_art = delivery::build(edited_master, vec_fmt, "srgb8-derived", nullptr,
                                           delivery::byte_limit, order);
        }
    }

    const string png_prec = (edited_master.depth == 8) ? "srgb8-derived" : "native";
    auto edited_png_art = delivery::build(edited_master, "png", png_prec);
    string edited_png = edited_png_art.bytes;

    J svg_audit = {{"status", "passed"},
                   {"docClass", doc_class_},
                   {"zeroHistory", true},
                   {"zeroEmbeddedImage", true},
                   {"order", order == Order::bands ? "bands" : "color"},
                   {"originalSvgAudit", orig_vec_art.audit},
                   {"svgAudit", edit_vec_art.audit}};

    Staging stage(bundle_dir);
    const auto &tmp = stage.path();
    save(tmp / "original.png", orig_png, false);
    save(tmp / orig_vec_name, orig_vec_art.bytes, false);
    save(tmp / edit_vec_name, edit_vec_art.bytes, false);
    save(tmp / "edited.png", edited_png, false);
    stage.publish();

    auto entry = [&](const string &fname, const string &bytes) {
        return J{{"path", (bundle_dir / fname).string()},
                 {"bytes", bytes.size()},
                 {"sha256", studio::hash(bytes)}};
    };
    return {{"schema", kDirectReportSchema4},
            {"status", "published"},
            {"publicReady", true},
            {"project", project_name_},
            {"revision", sha_to_alias_.at(rev_sha)},
            {"revisionSha256", rev_sha},
            {"docClass", doc_class_},
            {"compressed", compress},
            {"order", order == Order::bands ? "bands" : "color"},
            {"dir", bundle_dir.string()},
            {"files",
             {{"originalPng", entry("original.png", orig_png)},
              {"originalSvg", entry(orig_vec_name, orig_vec_art.bytes)},
              {"editedSvg", entry(edit_vec_name, edit_vec_art.bytes)},
              {"editedPng", entry("edited.png", edited_png)}}},
            {"audit", svg_audit}};
}

J DirectProject::verify_revision(const string &revision) const {
    const string sha = revision.empty() ? current_sha() : resolve_revision(revision);
    auto master = reconstruct_master(sha);
    string xml = load_vector_root(sha);
    independent_audit_bytes(xml, master, "svg", "srgb8-derived", "clean", delivery::byte_limit);
    auto doc = load_revision_doc(sha);
    for (const auto &id : doc.value("sourceMaps", vector<string>{}))
        get_blob(id);
    return {{"schema", kDirectReportSchema}, {"status", "verified"}, {"publicReady", false},
            {"project", project_name_}, {"revision", sha_to_alias_.at(sha)}, {"revisionHash", sha},
            {"docClass", doc_class_}, {"pixels", doc.at("pixels")}, {"epoch", epoch()}};
}

J DirectProject::audit_public_file(const fs::path &public_file, const string &format,
                                   const string &precision, const string &privacy,
                                   const string &revision_opt) const {
    string target_sha = revision_opt.empty() ? current_sha() : resolve_revision(revision_opt);
    if ((privacy != "clean" && privacy != "redacted") ||
        (format != "png" && format != "svg" && format != "svgz") ||
        (precision != "srgb8-exact" && precision != "srgb8-derived" &&
         !(format == "png" && precision == "native")))
        throw DirectError(2, "INVALID_INPUT", "unsupported format, precision or privacy");
    string bytes = studio::read_file(public_file, delivery::byte_limit);
    if (privacy == "redacted") {
        auto doc = load_revision_doc(target_sha);
        if (!doc.contains("evidence"))
            throw DirectError(3, "PRIVACY_UNPROVEN", "revision has no removal evidence");
        auto evidence = get_json_blob(doc.at("evidence"));
        const auto &candidate = evidence.at("candidate");
        const auto &audit = evidence.at("audit");
        const auto digest = studio::hash(bytes);
        require_removal_proof(candidate, digest);
        if (candidate.at("bindingDigest") != doc.at("bindingDigest") ||
            candidate.at("pixels") != doc.at("pixels") || candidate.at("vectorRoot") != doc.at("vectorRoot") ||
            audit.at("sha256") != digest || audit.at("format") != format ||
            audit.at("privacy") != privacy || audit.at("precision") != precision)
            throw DirectError(3, "PRIVACY_UNPROVEN", "artifact or revision does not match removal evidence");
    }
    Raster master = reconstruct_master(target_sha);
    if (format != "png") {
        IndependentAuditScope scope;
        delivery::build(master, format, precision, &bytes);
    }
    auto audit = independent_audit_bytes(bytes, master, format, precision, privacy, delivery::byte_limit);
    return {{"schema", kDirectReportSchema},
            {"status", "verified"},
            {"publicReady", false},
            {"project", project_name_},
            {"revision", sha_to_alias_.at(target_sha)},
            {"revisionHash", target_sha},
            {"audit", audit}};
}

} // namespace pw::direct
