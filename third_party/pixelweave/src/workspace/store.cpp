#include "store.hpp"
#include "workspace/progress.hpp"
#include <random>
#include <system_error>
#ifndef _WIN32
#include <fcntl.h>
#include <unistd.h>
#endif

namespace pw::workspace {
using namespace std;
using studio::require;
namespace {
bool digest(const string &s) {
    return s.size() == 64 && s.find_first_not_of("0123456789abcdef") == string::npos;
}
string canvas_blob(const Raster &raster) {
    auto bytes = studio::encode_png(raster);
    auto readback = studio::decode_png(bytes);
    if (readback.depth != raster.depth || readback.linear != raster.linear ||
        readback.w != raster.w || readback.h != raster.h || readback.data != raster.data)
        throw Refusal("LOSSY_TARGET", "checkpoint would alter samples");
    return bytes;
}
void intact(bool value) {
    if (!value)
        throw Refusal("STALE_INPUT", "missing or inconsistent project record");
}
string read_blob(const fs::path &file, size_t limit) {
    intact(fs::is_regular_file(leaf_status(file)));
    return studio::read_file(file, limit);
}
void checked_write(const fs::path &file, const string &bytes) {
    save(file, bytes, false,
         [&](const fs::path &tmp) { intact(read_blob(tmp, delivery::byte_limit) == bytes); });
}
} // namespace

void persist(const fs::path &dir) {
#ifndef _WIN32
    int fd = open(dir.empty() ? "." : dir.c_str(), O_RDONLY | O_DIRECTORY);
    if (fd < 0)
        throw system_error(errno, generic_category(), "open directory");
    int status = fsync(fd);
    int code = errno;
    close(fd);
    if (status)
        throw system_error(code, generic_category(), "sync directory");
#else
    // save and Staging use FlushFileBuffers and write-through moves on Windows.
    (void)dir;
#endif
}
string Store::event_path(size_t sequence) {
    auto digits = to_string(sequence);
    return string(12 - digits.size(), '0') + digits + ".json";
}

// Only the next consecutive ledger name can become visible. The exclusive
// publish of that file is the compare-and-swap. There is no lock file to
// recover, and incomplete blobs have no effect on readers.
Store::Store(const fs::path &directory) : root(directory) {
    require(fs::is_directory(leaf_status(root)) &&
                fs::is_directory(leaf_status(root / "objects")) &&
                fs::is_directory(leaf_status(root / "ledger")),
            "expected an existing project");
    for (;;) {
        auto file = root / "ledger" / event_path(sequence);
        if (!fs::exists(leaf_status(file)))
            break;
        auto envelope = studio::parse_request(read_blob(file, studio::request_limit));
        const auto &body = envelope.at("body");
        auto checksum = studio::hash(body.dump());
        intact(envelope.at("sha256") == checksum && body.at("previous") == last &&
               body.at("sequence") == sequence && body.at("schema") == "pixelweave.project/0.1");
        replay(body);
        last = checksum;
        ++sequence;
    }
    // A gap in the middle of a journal must never turn an old version into
    // the apparent current one. Later writers may append while we are reading.
    intact(sequence > 0);
    for (const auto &entry : fs::directory_iterator(root / "ledger")) {
        auto name = entry.path().filename().string();
        if (name.starts_with(".pixelweave.tmp."))
            continue;
        intact(name.size() == 17 && name.ends_with(".json") &&
               name.find_first_not_of("0123456789") == 12);
        if (name > event_path(sequence))
            intact(fs::is_regular_file(leaf_status(root / "ledger" / event_path(sequence))));
    }
}
void Store::replay(const J &body) {
    string op = body.at("action");
    if (!sequence) {
        intact(op == "import");
        project = body.at("projectId");
        original = body.at("original");
        type = body.at("format");
        intact(digest(original) && digest(project));
        active = "main";
        branches[active] = {body.at("revision").get<string>(), {}};
        parents.emplace(current(), "");
        revisions.push_back(current());
    } else if (op == "asset") {
        auto name = body.at("name").get<string>();
        studio::valid_name(name);
        string blob = body.at("blob");
        intact(digest(blob) && assets.emplace(name, blob).second);
    } else {
        intact(body.at("parent") == current() && body.at("branch") == active);
        auto &cursor = branches.at(active);
        if (op == "accept") {
            string revision = body.at("revision");
            intact(digest(revision));
            auto [it, created] = parents.emplace(revision, current());
            intact(it->second == current());
            if (created)
                revisions.push_back(revision);
            cursor = {revision, {}};
        } else if (op == "undo") {
            auto prior = parents.at(current());
            intact(!prior.empty());
            cursor.redo.push_back(current());
            cursor.current = prior;
        } else if (op == "redo") {
            intact(!cursor.redo.empty() && parents.at(cursor.redo.back()) == current());
            cursor.current = cursor.redo.back();
            cursor.redo.pop_back();
        } else if (op == "branch" || op == "checkout") {
            auto name = body.at("name").get<string>();
            studio::valid_name(name);
            if (op == "branch")
                intact(branches.emplace(name, Branch{current(), {}}).second);
            intact(branches.contains(name));
            active = name;
        } else
            intact(false);
    }
}
void Store::commit(J body) {
    body.update({{"schema", "pixelweave.project/0.1"}, {"sequence", sequence}, {"previous", last}});
    auto checksum = studio::hash(body.dump());
    auto file = root / "ledger" / event_path(sequence);
    auto record = J{{"body", body}, {"sha256", checksum}}.dump();
    require(record.size() <= studio::request_limit, "project event too large");
    persist(root / "objects");
    commit_point();
    try {
        checked_write(file, record);
    } catch (const system_error &) {
        if (fs::exists(leaf_status(file)))
            throw Conflict();
        throw;
    }
    persist(root / "ledger");
    replay(body);
    last = checksum;
    ++sequence;
}
string Store::put(const string &data) const {
    require(!data.empty() && data.size() <= delivery::byte_limit, "invalid object size");
    auto id = studio::hash(data);
    auto file = root / "objects" / id;
    if (!fs::exists(leaf_status(file))) {
        try {
            checked_write(file, data);
            return id;
        } catch (const system_error &) {
            if (!fs::exists(leaf_status(file)))
                throw;
        }
    }
    intact(get(id) == data);
    return id;
}
string Store::get(const string &id) const {
    require(digest(id), "expected SHA-256 object ID");
    auto data = read_blob(root / "objects" / id, delivery::byte_limit);
    intact(studio::hash(data) == id);
    return data;
}
J Store::object(const string &id) const {
    auto data = get(id);
    require(data.size() <= studio::request_limit, "oversized JSON object");
    return studio::parse_request(data);
}
J Store::revision(const string &id) const {
    require(parents.contains(id), "unknown project revision");
    auto doc = object(id);
    intact(doc.at("parent") == parents.at(id) && doc.at("projectId") == project &&
           doc.at("schema") == "pixelweave.revision/1");
    return doc;
}
Raster Store::frame(const string &id) const {
    vector<J> chain;
    auto which = id;
    for (;;) {
        auto &node = chain.emplace_back(revision(which));
        if (node.contains("checkpoint"))
            break;
        which = node.at("parent");
        intact(chain.size() <= 20 && !which.empty());
    }
    // A checkpoint may avoid forward replay, but the reverse patch is still
    // part of its recovery contract. Verify it against the parent's samples.
    const auto &checkpoint = chain.back();
    auto frame = studio::decode_png(get(checkpoint.at("checkpoint")));
    if (checkpoint.contains("patch")) {
        auto previous = frame;
        apply_patch(previous, get(checkpoint.at("patch")));
        intact(revision(checkpoint.at("parent")).at("pixels") == pixel_id(previous));
    }
    for (auto it = chain.rbegin(); it != chain.rend(); ++it) {
        if (it != chain.rbegin())
            apply_patch(frame, get(it->at("patch")));
        intact(it->at("pixels") == pixel_id(frame));
    }
    return frame;
}
J Store::create(const fs::path &directory, const fs::path &source, const string &expected) {
    Staging stage(directory);
    auto format = delivery::format_of(source);
    auto bytes = studio::read_file(source, delivery::byte_limit);
    auto input = studio::hash(bytes);
    intact(expected.empty() || expected == input);
    progress("decode");
    auto raster = delivery::decode(bytes, format);
    string nonce;
    random_device random;
    for (int i = 0; i < 8; ++i)
        nonce += to_string(random()) + "-";
    auto uuid = studio::hash(input + nonce);
    const auto &tmp = stage.path();
    fs::create_directory(tmp / "objects");
    fs::create_directory(tmp / "ledger");
    auto write = [&](const string &data) {
        auto key = studio::hash(data);
        if (auto path = tmp / "objects" / key; !fs::exists(leaf_status(path)))
            checked_write(path, data);
        return key;
    };
    auto master = write(canvas_blob(raster));
    auto original = write(bytes);
    auto revision = write(J{{"schema", "pixelweave.revision/1"},
                            {"projectId", uuid},
                            {"parent", ""},
                            {"engine", PW_VERSION},
                            {"checkpoint", master},
                            {"pixels", pixel_id(raster)},
                            {"distance", 0},
                            {"deltaBytes", 0},
                            {"original", original},
                            {"width", raster.w},
                            {"height", raster.h},
                            {"depth", raster.depth},
                            {"transfer", raster.linear ? "linear" : "srgb"}}
                              .dump());
    J body = {{"action", "import"},
              {"projectId", uuid},
              {"original", original},
              {"format", format},
              {"schema", "pixelweave.project/0.1"},
              {"sequence", 0},
              {"previous", ""},
              {"revision", revision}};
    checked_write(tmp / "ledger" / event_path(0),
                  J{{"body", body}, {"sha256", studio::hash(body.dump())}}.dump());
    persist(tmp / "objects");
    persist(tmp / "ledger");
    persist(tmp);
    Store imported(tmp);
    intact(imported.frame(revision).data == raster.data);
    auto response = imported.describe();
    commit_point();
    stage.publish();
    persist(directory.parent_path());
    return response;
}
void Store::check_parent(const string &parent) const {
    if (parent != current())
        throw Conflict();
}
string Store::asset(const string &name) const {
    require(assets.contains(name), "unregistered asset: " + name);
    return assets.at(name);
}
J Store::register_asset(const string &name, const fs::path &file, const string &expected) {
    studio::valid_name(name);
    auto bytes = studio::read_file(file, delivery::byte_limit);
    require(delivery::format_of(file) == "png", "expected a PNG asset");
    intact(expected.empty() || expected == studio::hash(bytes));
    studio::decode_png(bytes, true);
    auto blob = put(bytes);
    if (assets.contains(name)) {
        require(assets.at(name) == blob, "asset name already bound to another digest");
    } else
        commit({{"action", "asset"}, {"name", name}, {"blob", blob}});
    return {{"asset", name}, {"sha256", blob}, {"projectId", project}, {"revision", current()}};
}
J Store::describe(bool history) const {
    J heads = J::object();
    for (const auto &[name, branch] : branches)
        heads[name] = {{"revision", branch.current}, {"redo", branch.redo.size()}};
    auto info = revision(current());
    J report = {{"projectId", project},
                {"branch", active},
                {"branches", heads},
                {"revision", current()},
                {"parent", info.at("parent")},
                {"sourceFormat", type},
                {"sourceSha256", original},
                {"assets", assets},
                {"transaction", sequence - 1},
                {"revisionCount", revisions.size()},
                {"canUndo", !parents.at(current()).empty()},
                {"canRedo", !branches.at(active).redo.empty()}};
    for (auto field : {"pixels", "width", "height", "transfer", "depth", "approval"})
        if (info.contains(field))
            report[field] = info.at(field);
    if (history) {
        report["versions"] = J::array();
        for (const auto &id : revisions) {
            auto node = revision(id);
            node["revision"] = id;
            report["versions"].push_back(std::move(node));
        }
    }
    return report;
}
J Store::move(const string &action, const string &parent, const string &name) {
    check_parent(parent);
    const auto &cursor = branches.at(active);
    J body = {{"action", action}, {"parent", parent}, {"branch", active}};
    if (action == "branch" || action == "checkout") {
        studio::valid_name(name);
        require(branches.contains(name) == (action == "checkout"),
                "branch already exists or unknown");
        body["name"] = name;
    } else if (action == "undo")
        require(!parents.at(parent).empty(), "no earlier version");
    else if (action == "redo")
        require(!cursor.redo.empty(), "no later version");
    else
        throw invalid_argument("unknown history action");
    string target = action == "undo"       ? parents.at(parent)
                    : action == "redo"     ? cursor.redo.back()
                    : action == "checkout" ? branches.at(name).current
                                           : parent;
    frame(target);
    commit(body);
    return describe();
}
J Store::restore(const string &id, const fs::path &file, bool source) const {
    require(!fs::exists(leaf_status(file)), "restore destination exists");
    string bytes;
    if (source) {
        require(delivery::format_of(file) == type, "restore original with the same file format");
        bytes = get(original);
    } else {
        require(delivery::format_of(file) == "png", "restore a checkpoint as PNG");
        bytes = canvas_blob(frame(id));
    }
    commit_point();
    checked_write(file, bytes);
    return {{"projectId", project},
            {"revision", source ? revisions.front() : id},
            {"restored", source ? "original" : "samples"},
            {"sha256", studio::hash(bytes)}};
}
J Store::accept(const string &parent, const Raster &before, const Raster &after,
                const J &evidence) {
    check_parent(parent);
    auto prior = revision(parent);
    intact(prior.at("pixels") == pixel_id(before));
    auto patch = difference(before, after);
    auto new_id = pixel_id(after);
    auto delta = put(patch.bytes);
    auto replayed = before;
    apply_patch(replayed, get(delta));
    intact(replayed.data == after.data);
    apply_patch(replayed, patch.bytes);
    intact(replayed.data == before.data);
    size_t distance = prior.at("distance").get<size_t>() + 1;
    size_t total = prior.at("deltaBytes").get<size_t>() + patch.expanded;
    J node = {{"projectId", project},
              {"parent", parent},
              {"schema", "pixelweave.revision/1"},
              {"pixels", new_id},
              {"patch", delta},
              {"changed", patch.samples},
              {"runs", patch.runs},
              {"patchBytes", patch.bytes.size()},
              {"engine", PW_VERSION},
              {"evidence", put(evidence.dump())},
              {"approval", studio::hash(evidence.dump() + parent + new_id)},
              {"width", after.w},
              {"height", after.h},
              {"depth", after.depth},
              {"transfer", after.linear ? "linear" : "srgb"}};
    if (distance >= 20 || total > after.data.size() * sizeof(studio::Sample) / 2) {
        node["checkpoint"] = put(canvas_blob(after));
        total = distance = 0;
    }
    node["distance"] = distance;
    node["deltaBytes"] = total;
    auto id = put(node.dump());
    commit({{"action", "accept"}, {"parent", parent}, {"branch", active}, {"revision", id}});
    return describe();
}
} // namespace pw::workspace
