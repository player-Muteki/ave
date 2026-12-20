#include "direct_internal.hpp"
#include <array>
#include <charconv>
#include <fstream>
#include <random>
#include <sstream>

namespace pw::direct {
using namespace std;
using studio::J;
using studio::Raster;
using studio::Sample;

namespace {
using namespace detail;

bool try_extract_legacy_original(const string &xml, string &original_out) {
    try {
        auto split = workspace::Portable::split(xml);
        if (!split.entries.empty()) {
            original_out = split.undo(false);
            return true;
        }
    } catch (...) {
    }
    constexpr string_view m1 = "<desc>pixelweave-v0.1 ";
    auto gt = xml.find('>');
    if (gt != string::npos && xml.compare(gt + 1, m1.size(), m1) == 0) {
        size_t beg = gt + 1 + m1.size();
        auto sp = xml.find(' ', beg);
        if (sp == string::npos)
            return false;
        size_t n = 0;
        auto [end, ec] = from_chars(xml.data() + beg, xml.data() + sp, n);
        if (ec != errc{} || end != xml.data() + sp || n == 0 || n > xml.size())
            return false;
        auto close_desc = xml.find("</desc>", sp + 1);
        if (close_desc == string::npos)
            return false;
        auto g_start = xml.find("<g", close_desc + 7);
        if (g_start == string::npos)
            return false;
        auto g_gt = xml.find('>', g_start);
        if (g_gt == string::npos || g_gt + 1 + n > xml.size())
            return false;
        string cand = xml.substr(g_gt + 1, n);
        string expected_hash = xml.substr(sp + 1, 64);
        if (studio::hash(cand) == expected_hash) {
            original_out = std::move(cand);
            return true;
        }
    }
    return false;
}

void strip_inline_previews(J &rec) {
    auto resp = rec.find("response");
    if (resp == rec.end() || !resp->is_object())
        return;
    for (auto key : {"previews", "stepPreviews"}) {
        auto list = resp->find(key);
        if (list == resp->end() || !list->is_array())
            continue;
        for (auto &preview : *list) {
            if (!preview.is_object() || !preview.contains("data"))
                continue;
            preview.erase("data");
            preview["omitted"] = "inline image not stored in the idempotency record";
        }
    }
}

constexpr size_t part_min = 8192, part_max = 49152;

} // namespace

bool valid_direct_id(string_view id) {
    if (id.empty() || id.size() > 96)
        return false;
    auto is_alnum = [](char c) {
        return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9');
    };
    if (!is_alnum(id[0]))
        return false;
    for (char c : id) {
        if (!is_alnum(c) && c != '_' && c != '-')
            return false;
    }
    return true;
}

string DirectProject::ledger_name(uint64_t seq) {
    string s = to_string(seq);
    return string(12 - min<size_t>(12, s.size()), '0') + s + ".json";
}

string DirectProject::put_blob(const string &data) const {
    if (data.empty() || data.size() > delivery::byte_limit)
        throw DirectError(3, "OUTPUT_LIMIT", "invalid object size");
    string sha = studio::hash(data);
    fs::path p = root_ / "objects" / sha;
    if (!fs::exists(leaf_status(p))) {
        try {
            checked_write_exclusive(p, data);
            return sha;
        } catch (const system_error &) {
            if (!fs::exists(leaf_status(p)))
                throw;
        }
    }
    if (get_blob(sha) != data)
        throw DirectError(1, "CORRUPT_STORE", "object hash collision or corruption");
    return sha;
}

string DirectProject::get_blob(const string &sha) const {
    if (!is_sha256(sha))
        throw DirectError(2, "INVALID_INPUT", "expected SHA-256 object ID");
    fs::path p = root_ / "objects" / sha;
    if (!fs::is_regular_file(leaf_status(p)))
        throw DirectError(1, "CORRUPT_STORE", "missing project object: " + sha);
    string data = studio::read_file(p, delivery::byte_limit);
    if (studio::hash(data) != sha)
        throw DirectError(1, "CORRUPT_STORE", "corrupt project object: " + sha);
    return data;
}

J DirectProject::get_json_blob(const string &sha) const {
    string data = get_blob(sha);
    if (data.size() > studio::request_limit * 4)
        throw DirectError(1, "CORRUPT_STORE", "oversized JSON object");
    return studio::parse_request(data, 64);
}

void DirectProject::replay_event(const J &body) {
    string op = body.at("action").get<string>();
    if (sequence_ == 0) {
        if (op != "import")
            throw DirectError(1, "CORRUPT_STORE", "first ledger event must be import");
        project_id_ = body.at("projectId").get<string>();
        project_name_ = body.at("project").get<string>();
        doc_class_ = body.at("docClass").get<string>();
        source_format_ = body.at("sourceFormat").get<string>();
        original_blob_ = body.at("original").get<string>();
        migrated_ = body.value("migrated", false);
        derived_lossy_ = body.value("derivedLossy", false);
        width_ = body.at("width").get<int>();
        height_ = body.at("height").get<int>();
        string rev = body.at("revision").get<string>();
        string alias = body.at("alias").get<string>();
        active_branch_ = "main";
        branches_[active_branch_] = {rev, {}};
        parents_[rev] = "";
        alias_to_sha_[alias] = rev;
        sha_to_alias_[rev] = alias;
        revisions_.push_back(rev);
    } else if (op == "mask") {
        masks_[body.at("name").get<string>()] = body.at("blob").get<string>();
    } else if (op == "guide") {
        guides_[body.at("name").get<string>()] = body.at("blob").get<string>();
    } else if (op == "commit") {
        string parent = body.at("parent").get<string>();
        string branch = body.at("branch").get<string>();
        if (branch != active_branch_ || parent != branches_.at(active_branch_).current)
            throw DirectError(1, "CORRUPT_STORE", "commit event parent mismatch");
        string rev = body.at("revision").get<string>();
        string alias = body.at("alias").get<string>();
        string dec_ref = body.at("decisionRef").get<string>();
        if (!consumed_decisions_.insert(dec_ref).second)
            throw DirectError(1, "CORRUPT_STORE", "duplicate decisionRef in ledger");
        if (body.contains("requestSha256"))
            committed_requests_[body.at("requestId").get<string>()] = body;
        parents_[rev] = parent;
        alias_to_sha_[alias] = rev;
        sha_to_alias_[rev] = alias;
        revisions_.push_back(rev);
        branches_[active_branch_] = {rev, {}};
    } else if (op == "undo") {
        auto &b = branches_.at(active_branch_);
        string prior = parents_.at(b.current);
        if (prior.empty())
            throw DirectError(1, "CORRUPT_STORE", "invalid undo in ledger");
        b.redo.push_back(b.current);
        b.current = prior;
    } else if (op == "redo") {
        auto &b = branches_.at(active_branch_);
        if (b.redo.empty())
            throw DirectError(1, "CORRUPT_STORE", "invalid redo in ledger");
        b.current = b.redo.back();
        b.redo.pop_back();
    } else if (op == "branch") {
        string name = body.at("name").get<string>();
        branches_[name] = {branches_.at(active_branch_).current, {}};
        active_branch_ = name;
    } else if (op == "checkout") {
        active_branch_ = body.at("name").get<string>();
    } else {
        throw DirectError(1, "CORRUPT_STORE", "unknown ledger action: " + op);
    }
}

void DirectProject::append_event(J body) {
    body.update({{"schema", "pixelweave.direct.ledger/0.1"},
                 {"sequence", sequence_},
                 {"previous", last_ledger_hash_}});
    string canon = canonical_json(body);
    string checksum = studio::hash(canon);
    J env = {{"body", body}, {"sha256", checksum}};
    string payload = canonical_json(env);
    fs::path file = root_ / "ledger" / ledger_name(sequence_);
    workspace::persist(root_ / "objects");
    try {
        checked_write_exclusive(file, payload);
    } catch (const system_error &) {
        if (fs::exists(leaf_status(file)))
            throw DirectError(5, "COMMIT_CONFLICT",
                              "concurrent project modification won the commit slot");
        throw;
    }
    workspace::persist(root_ / "ledger");
    replay_event(body);
    last_ledger_hash_ = checksum;
    ++sequence_;
}

DirectProject::DirectProject(const fs::path &directory) : root_(directory) {
    if (!fs::is_directory(leaf_status(root_)) ||
        !fs::is_directory(leaf_status(root_ / "objects")) ||
        !fs::is_directory(leaf_status(root_ / "ledger")))
        throw DirectError(2, "INVALID_INPUT", "expected an existing direct-edit project directory");

    for (;;) {
        fs::path file = root_ / "ledger" / ledger_name(sequence_);
        if (!fs::exists(leaf_status(file)))
            break;
        auto env = studio::parse_request(studio::read_file(file, studio::request_limit), 64);
        const auto &body = env.at("body");
        string expected = studio::hash(canonical_json(body));
        if (env.at("sha256") != expected || body.at("previous") != last_ledger_hash_ ||
            body.at("sequence").get<uint64_t>() != sequence_ ||
            body.at("schema") != "pixelweave.direct.ledger/0.1")
            throw DirectError(1, "CORRUPT_STORE", "damaged ledger chain at sequence " +
                                                      to_string(sequence_));
        replay_event(body);
        last_ledger_hash_ = expected;
        ++sequence_;
    }
    if (sequence_ == 0)
        throw DirectError(1, "CORRUPT_STORE", "empty direct-edit ledger");
}

string DirectProject::resolve_revision(const string &rev_or_alias) const {
    if (auto it = alias_to_sha_.find(rev_or_alias); it != alias_to_sha_.end())
        return it->second;
    if (parents_.contains(rev_or_alias))
        return rev_or_alias;
    throw DirectError(5, "STALE_PARENT", "unknown revision: " + rev_or_alias);
}

J DirectProject::load_revision_doc(const string &rev_sha) const {
    if (!parents_.contains(rev_sha))
        throw DirectError(5, "STALE_PARENT", "unknown revision hash");
    auto doc = get_json_blob(rev_sha);
    if (doc.at("schema") != "pixelweave.direct.revision/0.1" || doc.at("projectId") != project_id_)
        throw DirectError(1, "CORRUPT_STORE", "invalid revision manifest");
    return doc;
}

Raster DirectProject::reconstruct_master(const string &rev_sha) const {
    vector<J> chain;
    string cur = rev_sha;
    for (;;) {
        auto node = load_revision_doc(cur);
        bool has_cp = node.contains("checkpoint");
        chain.push_back(std::move(node));
        if (has_cp)
            break;
        cur = chain.back().at("parent").get<string>();
        if (chain.size() > 25 || cur.empty())
            throw DirectError(1, "CORRUPT_STORE", "broken checkpoint chain");
    }
    const auto &cp = chain.back();
    Raster frame = studio::decode_png(get_blob(cp.at("checkpoint").get<string>()));
    for (auto it = chain.rbegin(); it != chain.rend(); ++it) {
        if (it != chain.rbegin())
            workspace::apply_patch(frame, get_blob(it->at("patch").get<string>()));
    }
    if (chain.front().at("pixels") != workspace::pixel_id(frame))
        throw DirectError(1, "CORRUPT_STORE", "reconstructed master pixel digest mismatch");
    return frame;
}

void DirectProject::store_vector(J &record, const string &xml) const {
    if (xml.size() <= 65536) {
        record["vectorRoot"] = put_blob(xml);
        return;
    }
    if (xml.size() > delivery::byte_limit)
        throw DirectError(3, "OUTPUT_LIMIT", "vector exceeds storage limit");
    static const auto gear = [] {
        array<uint64_t, 256> table{};
        for (uint64_t i = 0; i < table.size(); ++i) {
            uint64_t z = i + 0x9e3779b97f4a7c15ULL;
            z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
            z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
            table[i] = z ^ (z >> 31);
        }
        return table;
    }();
    string manifest;
    for (size_t pos = 0; pos < xml.size();) {
        size_t end = min(xml.size(), pos + part_min);
        uint64_t h = 0;
        while (end < xml.size() && end - pos < part_max) {
            h = (h << 1) + gear[static_cast<unsigned char>(xml[end++])];
            if (!(h & 8191))
                break;
        }
        manifest += put_blob(xml.substr(pos, end - pos));
        pos = end;
    }
    record["vectorRoot"] = studio::hash(xml);
    record["vectorParts"] = put_blob(manifest);
}

vector<string> DirectProject::vector_objects(const J &record) const {
    if (!record.contains("vectorParts"))
        return {record.at("vectorRoot").get<string>()};
    auto index = get_blob(record.at("vectorParts").get<string>());
    if (index.empty() || index.size() % 64 || index.size() / 64 > delivery::byte_limit / part_min)
        throw DirectError(1, "CORRUPT_STORE", "invalid vector index length");
    vector<string> parts;
    for (size_t pos = 0; pos < index.size(); pos += 64) {
        parts.emplace_back(index, pos, 64);
        if (!is_sha256(parts.back()))
            throw DirectError(1, "CORRUPT_STORE", "invalid vector part ID");
    }
    return parts;
}

string DirectProject::read_vector(const J &record) const {
    if (!record.contains("vectorParts"))
        return get_blob(record.at("vectorRoot").get<string>());
    string xml;
    for (const auto &id : vector_objects(record)) {
        auto bytes = get_blob(id);
        if (bytes.size() > part_max || bytes.size() > delivery::byte_limit - xml.size())
            throw DirectError(1, "CORRUPT_STORE", "oversized vector part");
        xml += bytes;
    }
    if (studio::hash(xml) != record.at("vectorRoot").get<string>())
        throw DirectError(1, "CORRUPT_STORE", "assembled vector digest mismatch");
    return xml;
}

string DirectProject::load_vector_root(const string &rev_sha) const {
    return read_vector(load_revision_doc(rev_sha));
}

void DirectProject::write_delivery_record(const string &req_id, const J &rec) const {
    fs::path dir = root_ / "deliveries";
    if (!fs::exists(leaf_status(dir)))
        fs::create_directories(dir);
    checked_write_replace(dir / (studio::hash(req_id) + ".json"), canonical_json(rec));
    workspace::persist(dir);
}

bool DirectProject::read_delivery_record(const string &req_id, J &out) const {
    fs::path p = root_ / "deliveries" / (studio::hash(req_id) + ".json");
    if (!fs::is_regular_file(leaf_status(p)))
        return false;
    out = studio::parse_request(studio::read_file(p, studio::request_limit), 64);
    return true;
}

void DirectProject::write_idempotency_record(const string &req_id, const J &rec) const {
    fs::path dir = root_ / "requests";
    if (!fs::exists(leaf_status(dir)))
        fs::create_directories(dir);
    J stored = rec;
    strip_inline_previews(stored);
    checked_write_replace(dir / (studio::hash(req_id) + ".json"), canonical_json(stored));
    workspace::persist(dir);
}

bool DirectProject::read_idempotency_record(const string &req_id, J &out) const {
    fs::path p = root_ / "requests" / (studio::hash(req_id) + ".json");
    if (!fs::is_regular_file(leaf_status(p)))
        return false;
    out = studio::parse_request(studio::read_file(p, studio::record_limit), 64);
    return true;
}

J DirectProject::import_file(const fs::path &directory, const fs::path &source,
                             const string &project_name_in) {
    string pname = project_name_in.empty() ? directory.filename().string() : project_name_in;
    if (!valid_direct_id(pname))
        throw DirectError(2, "INVALID_INPUT", "invalid project name: " + pname);
    string fmt = delivery::format_of(source);
    string raw = studio::read_file(source, delivery::byte_limit);

    string doc_class;
    string vector_xml;
    Raster master;
    bool derived_lossy = false;
    size_t span_count = 0;

    if (fmt == "png" || fmt == "jpeg") {
        master = (fmt == "png") ? studio::decode_png(raw) : studio::decode_jpeg(raw);
        doc_class = "A";
        size_t q = 0;
        Raster s8;
        try {
            s8 = to_srgb8_raster(master, false, q);
        } catch (const DirectError &) {
            s8 = to_srgb8_raster(master, true, q);
            derived_lossy = true;
        }
        IndependentAuditScope init_scope;
        Image im = raster_to_image_clean(s8);
        auto idx = delivery::SpanIndex::from_image(im, 64);
        span_count = idx.span_count();
        vector_xml = idx.emit_canonical_rows();
    } else {
        string unpacked_xml;
        auto safety = check_svg_bytes_safety(raw, &unpacked_xml);
        if (!safety.safe) {
            throw DirectError(3, safety.error_code.empty() ? "INVALID_SVG" : safety.error_code,
                              safety.reason,
                              {{"errorCode", safety.error_code},
                               {"firstNode", safety.first_node},
                               {"reason", safety.reason}});
        }
        string_view xml_view = safety.compressed ? string_view(unpacked_xml) : string_view(raw);
        doc_class = "A";
        delivery::SpanIndex idx;
        if (delivery::SpanIndex::parse_standalone(xml_view, idx, 64)) {
            Image im{idx.width(), idx.height(), idx.pixels()};
            master = image_to_srgb8_raster(im);
            span_count = idx.span_count();
            vector_xml = string(xml_view);
        } else {
            Raster rendered = studio::render_svg(string(xml_view));
            size_t q = 0;
            master = to_srgb8_raster(rendered, true, q);
            IndependentAuditScope init_scope;
            Image im = raster_to_image_clean(master);
            auto built = delivery::SpanIndex::from_image(im, 64);
            span_count = built.span_count();
            vector_xml = built.emit_canonical_rows();
        }
    }

    Staging stage(directory);
    const auto &tmp = stage.path();
    fs::create_directory(tmp / "objects");
    fs::create_directory(tmp / "ledger");
    fs::create_directory(tmp / "requests");
    fs::create_directory(tmp / "decisions");
    fs::create_directory(tmp / "deliveries");
    fs::create_directory(tmp / "leases");

    auto write_obj = [&](const string &data) {
        string sha = studio::hash(data);
        fs::path p = tmp / "objects" / sha;
        if (!fs::exists(leaf_status(p)))
            checked_write_exclusive(p, data);
        return sha;
    };

    string nonce;
    random_device rng;
    for (int i = 0; i < 6; ++i)
        nonce += to_string(rng()) + "-";
    string proj_uuid = studio::hash(studio::hash(raw) + pname + nonce);

    string orig_sha = write_obj(raw);
    string cp_sha = write_obj(encode_master_png(master));
    string vec_sha = write_obj(vector_xml);

    J rev_doc = {{"schema", "pixelweave.direct.revision/0.1"},
                 {"projectId", proj_uuid},
                 {"parent", ""},
                 {"alias", "r01"},
                 {"docClass", doc_class},
                 {"engine", PW_VERSION},
                 {"checkpoint", cp_sha},
                 {"vectorRoot", vec_sha},
                 {"spanCount", span_count},
                 {"tileSize", 64},
                 {"pixels", workspace::pixel_id(master)},
                 {"distance", 0},
                 {"deltaBytes", 0},
                 {"original", orig_sha},
                 {"migrated", false},
                 {"derivedLossy", derived_lossy},
                 {"width", master.w},
                 {"height", master.h},
                 {"depth", master.depth},
                 {"transfer", master.linear ? "linear" : "srgb"}};
    string rev_sha = write_obj(canonical_json(rev_doc));

    J body = {{"schema", "pixelweave.direct.ledger/0.1"},
              {"sequence", 0},
              {"previous", ""},
              {"action", "import"},
              {"projectId", proj_uuid},
              {"project", pname},
              {"docClass", doc_class},
              {"sourceFormat", fmt},
              {"original", orig_sha},
              {"migrated", false},
              {"derivedLossy", derived_lossy},
              {"width", master.w},
              {"height", master.h},
              {"revision", rev_sha},
              {"alias", "r01"}};
    string bhash = studio::hash(canonical_json(body));
    checked_write_exclusive(tmp / "ledger" / ledger_name(0),
                            canonical_json(J{{"body", body}, {"sha256", bhash}}));

    workspace::persist(tmp / "objects");
    workspace::persist(tmp / "ledger");
    workspace::persist(tmp);
    DirectProject check(tmp);
    auto desc = check.describe();
    stage.publish();
    workspace::persist(directory.parent_path());
    return desc;
}

J DirectProject::migrate_legacy(const fs::path &directory, const fs::path &source,
                                const string &project_name_in, bool allow_derived) {
    string pname = project_name_in.empty() ? directory.filename().string() : project_name_in;
    if (!valid_direct_id(pname))
        throw DirectError(2, "INVALID_INPUT", "invalid project name");
    string fmt = delivery::format_of(source);
    if (fmt != "svg" && fmt != "svgz")
        throw DirectError(2, "INVALID_INPUT", "migrate expects legacy .svg or .svgz");
    string raw = studio::read_file(source, delivery::byte_limit);
    auto safety = check_svg_bytes_safety(raw);
    if (safety.error_code == "DANGEROUS_INPUT")
        throw DirectError(3, "DANGEROUS_INPUT",
                          "refusing to migrate dangerous input: " + safety.reason,
                          {{"errorCode", safety.error_code},
                           {"firstNode", safety.first_node},
                           {"reason", safety.reason}});
    string xml = unpack_svg(raw);
    Raster approved = studio::render_svg(workspace::Portable::split(xml).xml);
    size_t q = 0;
    approved = to_srgb8_raster(approved, true, q);
    Image approved_im = raster_to_image_clean(approved);

    string extracted_orig;
    string migrated_svg;
    string migration_mode;
    bool lossy = false;
    size_t span_count = 0;
    if (try_extract_legacy_original(xml, extracted_orig)) {
        delivery::SpanIndex idx;
        if (delivery::SpanIndex::parse_standalone(extracted_orig, idx, 64) &&
            idx.width() == approved_im.w && idx.height() == approved_im.h) {
            idx.update(approved_im);
            span_count = idx.span_count();
            migrated_svg = idx.emit_canonical_rows();
            migration_mode = "extracted-direct";
        }
    }
    if (migrated_svg.empty()) {
        if (!allow_derived) {
            throw DirectError(
                3, "UNSUPPORTED_VECTOR",
                "cannot extract verifiable SpanIndex original from legacy file; explicit host "
                "--allow-derived consent required");
        }
        IndependentAuditScope derive_scope;
        auto idx = delivery::SpanIndex::from_image(approved_im, 64);
        span_count = idx.span_count();
        migrated_svg = idx.emit_canonical_rows();
        migration_mode = "derived-class-a";
        lossy = true;
    }

    Staging stage(directory);
    const auto &tmp = stage.path();
    fs::create_directory(tmp / "objects");
    fs::create_directory(tmp / "ledger");
    fs::create_directory(tmp / "requests");
    fs::create_directory(tmp / "decisions");
    fs::create_directory(tmp / "deliveries");
    fs::create_directory(tmp / "leases");

    auto write_obj = [&](const string &data) {
        string sha = studio::hash(data);
        fs::path p = tmp / "objects" / sha;
        if (!fs::exists(leaf_status(p)))
            checked_write_exclusive(p, data);
        return sha;
    };

    string nonce;
    random_device rng;
    for (int i = 0; i < 6; ++i)
        nonce += to_string(rng()) + "-";
    string proj_uuid = studio::hash(studio::hash(raw) + pname + nonce);
    string orig_sha = write_obj(raw);
    string cp_sha = write_obj(encode_master_png(approved));
    string vec_sha = write_obj(migrated_svg);

    J rev_doc = {{"schema", "pixelweave.direct.revision/0.1"},
                 {"projectId", proj_uuid},
                 {"parent", ""},
                 {"alias", "r01"},
                 {"docClass", "A"},
                 {"engine", PW_VERSION},
                 {"checkpoint", cp_sha},
                 {"vectorRoot", vec_sha},
                 {"spanCount", span_count},
                 {"tileSize", 64},
                 {"pixels", workspace::pixel_id(approved)},
                 {"distance", 0},
                 {"deltaBytes", 0},
                 {"original", orig_sha},
                 {"migrated", true},
                 {"migrationMode", migration_mode},
                 {"derivedLossy", lossy},
                 {"width", approved.w},
                 {"height", approved.h},
                 {"depth", approved.depth},
                 {"transfer", "srgb"}};
    string rev_sha = write_obj(canonical_json(rev_doc));

    J body = {{"schema", "pixelweave.direct.ledger/0.1"},
              {"sequence", 0},
              {"previous", ""},
              {"action", "import"},
              {"projectId", proj_uuid},
              {"project", pname},
              {"docClass", "A"},
              {"sourceFormat", fmt},
              {"original", orig_sha},
              {"migrated", true},
              {"derivedLossy", lossy},
              {"width", approved.w},
              {"height", approved.h},
              {"revision", rev_sha},
              {"alias", "r01"}};
    string bhash = studio::hash(canonical_json(body));
    checked_write_exclusive(tmp / "ledger" / ledger_name(0),
                            canonical_json(J{{"body", body}, {"sha256", bhash}}));

    workspace::persist(tmp / "objects");
    workspace::persist(tmp / "ledger");
    workspace::persist(tmp);
    DirectProject check(tmp);
    auto desc = check.describe();
    desc["migrationMode"] = migration_mode;
    stage.publish();
    workspace::persist(directory.parent_path());
    return desc;
}

J DirectProject::register_mask(const string &name, const fs::path &png_file) {
    if (!valid_direct_id(name) || name == "none")
        throw DirectError(2, "INVALID_INPUT", "invalid mask name: " + name);
    if (delivery::format_of(png_file) != "png")
        throw DirectError(2, "INVALID_INPUT", "mask must be a PNG file");
    string bytes = studio::read_file(png_file, delivery::byte_limit);
    auto m = studio::decode_png(bytes, true);
    if (m.w != width_ || m.h != height_)
        throw DirectError(2, "INVALID_INPUT", "mask dimensions do not match canvas");
    for (const auto &s : m.data)
        if (s[0] != s[1] || s[1] != s[2])
            throw DirectError(2, "INVALID_INPUT", "mask must be grayscale");
    string blob = put_blob(bytes);
    if (auto it = masks_.find(name); it != masks_.end()) {
        if (it->second != blob)
            throw DirectError(5, "RESOURCE_CHANGED", "mask name already bound to different content");
    } else {
        append_event({{"action", "mask"}, {"name", name}, {"blob", blob}});
    }
    return {{"schema", kDirectReportSchema},
            {"status", "ok"},
            {"publicReady", false},
            {"project", project_name_},
            {"mask", name},
            {"sha256", blob},
            {"revision", current_alias()},
            {"epoch", epoch()}};
}

J DirectProject::register_guide(const string &name, const J &guide_doc) {
    if (!valid_direct_id(name))
        throw DirectError(2, "INVALID_INPUT", "invalid guide name: " + name);
    if (!guide_doc.is_object())
        throw DirectError(2, "INVALID_INPUT", "guide must be a JSON object");
    string payload = canonical_json(guide_doc);
    string blob = put_blob(payload);
    if (auto it = guides_.find(name); it != guides_.end()) {
        if (it->second != blob)
            throw DirectError(5, "RESOURCE_CHANGED",
                              "guide name already bound to different content");
    } else {
        append_event({{"action", "guide"}, {"name", name}, {"blob", blob}});
    }
    return {{"schema", kDirectReportSchema},
            {"status", "ok"},
            {"publicReady", false},
            {"project", project_name_},
            {"guide", name},
            {"sha256", blob},
            {"revision", current_alias()},
            {"epoch", epoch()}};
}

J DirectProject::undo(const string &expected_rev, uint64_t expected_epoch) {
    string cur = resolve_revision(expected_rev);
    if (cur != current_sha() || expected_epoch != epoch())
        throw DirectError(5, "STALE_PARENT", "undo parent or epoch mismatch");
    string prior = parents_.at(cur);
    if (prior.empty())
        throw DirectError(2, "INVALID_INPUT", "already at initial revision");
    reconstruct_master(prior);
    load_vector_root(prior);
    append_event({{"action", "undo"}, {"branch", active_branch_}, {"parent", cur}});
    return describe();
}

J DirectProject::redo(const string &expected_rev, uint64_t expected_epoch) {
    string cur = resolve_revision(expected_rev);
    if (cur != current_sha() || expected_epoch != epoch())
        throw DirectError(5, "STALE_PARENT", "redo parent or epoch mismatch");
    const auto &b = branches_.at(active_branch_);
    if (b.redo.empty())
        throw DirectError(2, "INVALID_INPUT", "no redo revision available");
    reconstruct_master(b.redo.back());
    load_vector_root(b.redo.back());
    append_event({{"action", "redo"}, {"branch", active_branch_}, {"parent", cur}});
    return describe();
}

J DirectProject::branch(const string &expected_rev, uint64_t expected_epoch,
                        const string &branch_name) {
    if (!valid_direct_id(branch_name) || branches_.contains(branch_name))
        throw DirectError(2, "INVALID_INPUT", "invalid or existing branch name");
    string cur = resolve_revision(expected_rev);
    if (cur != current_sha() || expected_epoch != epoch())
        throw DirectError(5, "STALE_PARENT", "branch parent or epoch mismatch");
    append_event({{"action", "branch"},
                  {"branch", active_branch_},
                  {"parent", cur},
                  {"name", branch_name}});
    return describe();
}

J DirectProject::checkout(const string &expected_rev, uint64_t expected_epoch,
                          const string &branch_name) {
    if (!branches_.contains(branch_name))
        throw DirectError(2, "INVALID_INPUT", "unknown branch: " + branch_name);
    string cur = resolve_revision(expected_rev);
    if (cur != current_sha() || expected_epoch != epoch())
        throw DirectError(5, "STALE_PARENT", "checkout parent or epoch mismatch");
    reconstruct_master(branches_.at(branch_name).current);
    append_event({{"action", "checkout"},
                  {"branch", active_branch_},
                  {"parent", cur},
                  {"name", branch_name}});
    return describe();
}

J DirectProject::restore(const fs::path &output_file, bool original,
                         const string &revision_opt) const {
    if (fs::exists(leaf_status(output_file)))
        throw DirectError(2, "INVALID_INPUT", "restore destination already exists");
    string out_fmt = delivery::format_of(output_file);
    string bytes;
    string target_sha = revision_opt.empty() ? current_sha() : resolve_revision(revision_opt);
    if (original) {
        if (out_fmt != source_format_)
            throw DirectError(2, "INVALID_INPUT",
                              "restore --original requires original format ." + source_format_);
        bytes = get_blob(original_blob_);
        target_sha = revisions_.front();
    } else if (out_fmt == "png") {
        bytes = encode_master_png(reconstruct_master(target_sha));
    } else {
        string svg = load_vector_root(target_sha);
        bytes = (out_fmt == "svgz") ? gzip(svg) : svg;
    }
    checked_write_exclusive(output_file, bytes);
    return {{"schema", kDirectReportSchema},
            {"status", "ok"},
            {"publicReady", false},
            {"project", project_name_},
            {"revision", sha_to_alias_.at(target_sha)},
            {"revisionHash", target_sha},
            {"restored", original ? "original" : out_fmt},
            {"bytes", bytes.size()},
            {"sha256", studio::hash(bytes)}};
}

J DirectProject::pack_private(const fs::path &archive_file) const {
    if (archive_file.extension() != ".pwproject")
        throw DirectError(2, "INVALID_INPUT", "private container must end with .pwproject");
    set<string> objs{original_blob_};
    for (const auto &[_, b] : masks_)
        objs.insert(b);
    for (const auto &[_, b] : guides_)
        objs.insert(b);
    for (const auto &rsha : revisions_) {
        objs.insert(rsha);
        auto rdoc = load_revision_doc(rsha);
        for (const auto &id : vector_objects(rdoc))
            objs.insert(id);
        for (const auto &id : rdoc.value("sourceMaps", vector<string>{}))
            objs.insert(id);
        for (auto f : {"checkpoint", "vectorParts", "patch", "evidence"})
            if (rdoc.contains(f))
                objs.insert(rdoc.at(f).get<string>());
    }
    ostringstream out(ios::binary);
    out << "pixelweave.direct.private/0.1\n";
    string seal;
    auto write_rec = [&](const string &kind, const string &key, const string &data) {
        string hdr =
            kind + ":" + key + ":" + to_string(data.size()) + ":" + studio::hash(data) + "\n";
        out << hdr;
        out.write(data.data(), streamsize(data.size()));
        seal = studio::hash(seal + hdr);
    };
    for (uint64_t s = 0; s < sequence_; ++s)
        write_rec("L", ledger_name(s),
                  studio::read_file(root_ / "ledger" / ledger_name(s), studio::request_limit));
    for (const auto &sha : objs)
        write_rec("O", sha, get_blob(sha));
    if (fs::is_directory(leaf_status(root_ / "decisions"))) {
        vector<fs::path> decs;
        for (const auto &e : fs::directory_iterator(root_ / "decisions"))
            if (e.is_regular_file())
                decs.push_back(e.path());
        sort(decs.begin(), decs.end());
        for (const auto &p : decs)
            write_rec("D", p.filename().string(), studio::read_file(p, studio::request_limit));
    }
    out << "SEAL:" << seal << "\n";
    checked_write_exclusive(archive_file, out.str());
    return {{"schema", kDirectReportSchema},
            {"status", "ok"},
            {"publicReady", false},
            {"project", project_name_},
            {"archiveSeal", seal},
            {"objects", objs.size()},
            {"events", sequence_}};
}

J DirectProject::unpack_private(const fs::path &archive_file, const fs::path &destination) {
    ifstream in(archive_file, ios::binary);
    if (!in)
        throw DirectError(2, "INVALID_INPUT", "cannot open private archive");
    string magic_line;
    if (!getline(in, magic_line) || magic_line != "pixelweave.direct.private/0.1")
        throw DirectError(3, "INVALID_ARCHIVE", "invalid private archive header");

    Staging stage(destination);
    const auto &tmp = stage.path();
    fs::create_directory(tmp / "objects");
    fs::create_directory(tmp / "ledger");
    fs::create_directory(tmp / "requests");
    fs::create_directory(tmp / "decisions");
    fs::create_directory(tmp / "deliveries");
    fs::create_directory(tmp / "leases");

    string seal;
    bool sealed = false;
    string line;
    while (getline(in, line)) {
        if (line.starts_with("SEAL:")) {
            if (line.substr(5) != seal || in.peek() != EOF)
                throw DirectError(3, "INVALID_ARCHIVE", "archive seal mismatch or trailing data");
            sealed = true;
            break;
        }
        seal = studio::hash(seal + line + "\n");
        size_t p1 = line.find(':');
        size_t p2 = p1 == string::npos ? string::npos : line.find(':', p1 + 1);
        size_t p3 = p2 == string::npos ? string::npos : line.find(':', p2 + 1);
        if (p1 == string::npos || p2 == string::npos || p3 == string::npos)
            throw DirectError(3, "INVALID_ARCHIVE", "corrupt archive record header");
        string kind = line.substr(0, p1);
        string key = line.substr(p1 + 1, p2 - p1 - 1);
        size_t len = stoull(line.substr(p2 + 1, p3 - p2 - 1));
        string expected_sha = line.substr(p3 + 1);
        if (len == 0 || len > delivery::byte_limit || !is_sha256(expected_sha))
            throw DirectError(3, "INVALID_ARCHIVE", "invalid archive record size/hash");
        string data(len, '\0');
        if (!in.read(data.data(), streamsize(len)) || studio::hash(data) != expected_sha)
            throw DirectError(3, "INVALID_ARCHIVE", "corrupt archive record payload");
        if (kind == "L")
            checked_write_exclusive(tmp / "ledger" / key, data);
        else if (kind == "O")
            checked_write_exclusive(tmp / "objects" / key, data);
        else if (kind == "D")
            checked_write_exclusive(tmp / "decisions" / key, data);
        else
            throw DirectError(3, "INVALID_ARCHIVE", "unknown archive record kind");
    }
    if (!sealed)
        throw DirectError(3, "INVALID_ARCHIVE", "truncated private archive");

    DirectProject verified(tmp);
    auto desc = verified.describe();
    desc["archiveSeal"] = seal;
    stage.publish();
    return desc;
}

J DirectProject::gc(bool dry_run) const {
    size_t active_leases = 0;
    if (fs::is_directory(leaf_status(root_ / "leases"))) {
        for (const auto &e : fs::directory_iterator(root_ / "leases"))
            if (e.is_regular_file() || e.is_directory())
                ++active_leases;
    }
    if (active_leases > 0 && !dry_run)
        throw DirectError(5, "COMMIT_CONFLICT", "cannot run GC while active leases exist");

    set<string> live{original_blob_};
    for (const auto &[_, b] : masks_)
        live.insert(b);
    for (const auto &[_, b] : guides_)
        live.insert(b);
    for (const auto &rsha : revisions_) {
        live.insert(rsha);
        auto rdoc = load_revision_doc(rsha);
        for (const auto &id : vector_objects(rdoc))
            live.insert(id);
        for (const auto &id : rdoc.value("sourceMaps", vector<string>{}))
            live.insert(id);
        for (auto f : {"checkpoint", "vectorParts", "patch", "evidence"})
            if (rdoc.contains(f))
                live.insert(rdoc.at(f).get<string>());
    }
    if (fs::is_directory(leaf_status(root_ / "requests"))) {
        for (const auto &e : fs::directory_iterator(root_ / "requests")) {
            if (!e.is_regular_file())
                continue;
            try {
                auto rec = studio::parse_request(studio::read_file(e.path(), studio::request_limit),
                                                 64);
                if (rec.contains("response") && rec.at("response").contains("candidates")) {
                    for (const auto &c : rec.at("response").at("candidates")) {
                        if (c.contains("recordSha256")) {
                            string cs = c.at("recordSha256").get<string>();
                            live.insert(cs);
                            auto cr = get_json_blob(cs);
                            for (const auto &id : cr.value("sourceMaps", vector<string>{}))
                                live.insert(id);
                            for (const auto &id : vector_objects(cr))
                                live.insert(id);
                            for (auto f : {"vectorParts", "patch"})
                                if (cr.contains(f))
                                    live.insert(cr.at(f).get<string>());
                        }
                    }
                }
            } catch (const exception &) {
                throw DirectError(1, "CORRUPT_STORE", "cannot trace candidate objects during GC");
            }
        }
    }

    size_t total_objs = 0, unreferenced = 0, reclaimed_bytes = 0;
    for (const auto &e : fs::directory_iterator(root_ / "objects")) {
        if (!e.is_regular_file())
            continue;
        ++total_objs;
        string name = e.path().filename().string();
        if (!live.contains(name)) {
            ++unreferenced;
            reclaimed_bytes += e.file_size();
            if (!dry_run)
                fs::remove(e.path());
        }
    }
    return {{"schema", kDirectReportSchema},
            {"status", "ok"},
            {"publicReady", false},
            {"dryRun", dry_run},
            {"activeLeases", active_leases},
            {"totalObjects", total_objs},
            {"liveObjects", live.size()},
            {"unreferencedObjects", unreferenced},
            {"reclaimedBytes", reclaimed_bytes}};
}

} // namespace pw::direct
