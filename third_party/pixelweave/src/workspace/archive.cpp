#include "store.hpp"
#include "workspace/progress.hpp"
#include <charconv>
#include <fstream>
#include <set>
namespace pw::workspace {
using namespace std;
using studio::require;
namespace {
// A sequence of length-delimited, individually hashed records. The format
// never embeds OS paths. Filenames are derived locally from order or digest.
constexpr string_view magic = "pixelweave.private/0.1\n";
constexpr size_t max_entries = 1000000;
void valid(bool ok) {
    if (!ok)
        throw Refusal("INVALID_ARCHIVE", "damaged or incomplete private archive");
}
struct Writer {
    ofstream stream;
    string seal;
    explicit Writer(const fs::path &path) : stream(path, ios::binary) {
        stream.exceptions(ios::failbit | ios::badbit);
        stream << magic;
    }
    void record(const string &data) {
        require(!data.empty() && data.size() <= delivery::byte_limit, "oversized archive object");
        auto digest = studio::hash(data);
        auto length = to_string(data.size());
        auto header = string(10 - length.size(), '0') + length + digest;
        stream << header;
        stream.write(data.data(), data.size());
        seal = studio::hash(seal + header);
    }
    void finish() {
        stream << seal;
        stream.close();
    }
};
struct Reader {
    ifstream stream;
    string seal;
    explicit Reader(const fs::path &path) : stream(path, ios::binary) {
        valid(read(magic.size()) == magic);
    }
    string read(size_t n) {
        string buffer(n, '\0');
        valid(bool(stream.read(buffer.data(), n)));
        return buffer;
    }
    string record(size_t max) {
        auto header = read(74);
        size_t size = 0;
        auto [end, ec] = from_chars(header.data(), header.data() + 10, size);
        valid(ec == errc{} && end == header.data() + 10 && size && size <= max);
        auto data = read(size);
        valid(studio::hash(data) == header.substr(10));
        seal = studio::hash(seal + header);
        return data;
    }
    void finish() { valid(read(64) == seal && stream.peek() == EOF && !stream.bad()); }
};
} // namespace

set<string> Store::closure(const vector<string> &ids, map<string, string> &pins) const {
    set<string> required{original};
    for (const auto &id : ids) {
        required.insert(id);
        auto node = revision(id);
        if (node.contains("checkpoint"))
            required.insert(node.at("checkpoint").get<string>());
        if (node.at("parent") == "") {
            valid(node.at("original") == original);
            continue;
        }
        string proof = node.at("evidence");
        required.insert(proof);
        required.insert(node.at("patch").get<string>());
        auto evidence = object(proof);
        auto &decision = evidence.at("decision");
        string candidate = decision.at("candidate"), verification = decision.at("verification");
        required.insert(candidate);
        required.insert(verification);
        auto record = object(candidate);
        auto checked = object(verification);
        valid(record.at("projectId") == project && record.at("parent") == node.at("parent") &&
              record.at("pixels") == node.at("pixels") && record.at("patch") == node.at("patch") &&
              checked == evidence.at("checked") && checked.at("candidate") == candidate);
        required.insert(record.at("request").get<string>());
        for (const auto &source : record.at("sources"))
            required.insert(source.get<string>());
        for (const auto &[name, key] : record.at("pins").items()) {
            valid(key == asset(name));
            pins[name] = key.get<string>();
        }
    }
    for (const auto &[_, key] : pins)
        required.insert(key);
    return required;
}

J Store::pack(const fs::path &file, const string &selected) const {
    require(file.extension() == ".pwproject", "private archives use .pwproject");
    Staging stage(file);
    vector<string> ids;
    map<string, string> pins;
    vector<string> events;
    if (selected.empty()) {
        ids = revisions;
        pins = assets;
    } else {
        require(parents.contains(selected), "unknown revision");
        for (auto id = selected; !id.empty(); id = parents.at(id))
            ids.push_back(id);
        reverse(ids.begin(), ids.end());
    }
    auto objects = closure(ids, pins);
    if (!selected.empty()) {
        // A selected export carries a new linear cursor, no other branches,
        // no unrelated registered masks, no unapproved repair candidates.
        string previous;
        auto push = [&](J body) {
            body.update({{"sequence", events.size()},
                         {"previous", previous},
                         {"schema", "pixelweave.project/0.1"}});
            previous = studio::hash(body.dump());
            events.push_back(J{{"body", body}, {"sha256", previous}}.dump());
        };
        push({{"action", "import"},
              {"format", type},
              {"projectId", project},
              {"original", original},
              {"revision", ids.front()}});
        for (const auto &[name, blob] : pins)
            push({{"action", "asset"}, {"name", name}, {"blob", blob}});
        for (size_t i = 1; i < ids.size(); ++i)
            push({{"action", "accept"},
                  {"revision", ids[i]},
                  {"parent", ids[i - 1]},
                  {"branch", "main"}});
    }
    size_t count = selected.empty() ? sequence : events.size();
    require(count <= max_entries && objects.size() <= max_entries, "archive entry limit exceeded");
    auto path = stage.path() / "private.pwproject";
    Writer writer(path);
    auto expected = selected.empty() ? current() : selected;
    writer.record(J{
        {"entries", objects.size()},
        {"events", count},
        {"projectId", project},
        {"revision",
         expected}}.dump());
    for (size_t i = 0; i < count; ++i)
        writer.record(selected.empty() ? studio::read_file(root / "ledger" / event_path(i),
                                                           studio::request_limit)
                                       : events[i]);
    size_t written = 0;
    for (const auto &key : objects) {
        progress("pack", written++, objects.size());
        writer.record(get(key));
    }
    writer.finish();
    auto test = unpack(path, stage.path() / "rehearsal", writer.seal, true);
    valid(test.at("revision") == expected && test.at("archiveSeal") == writer.seal);
    auto bytes = fs::file_size(path);
    commit_point();
    stage.publish_file(path.filename());
    persist(file.parent_path());
    return {{"projectId", project},     {"revision", expected},       {"profile", "project"},
            {"includesOriginal", true}, {"archiveSeal", writer.seal}, {"bytes", bytes},
            {"versions", ids.size()},   {"assets", pins.size()},      {"objects", objects.size()}};
}

J Store::unpack(const fs::path &file, const fs::path &destination, const string &expected,
                bool rehearsal) {
    require(fs::is_regular_file(leaf_status(file)) && file.extension() == ".pwproject",
            "expected private .pwproject");
    Reader reader(file);
    auto header = studio::parse_request(reader.record(4096));
    studio::fields(header, {"projectId", "revision", "events", "entries"});
    auto number = [&](const char *key) {
        auto &n = header.at(key);
        valid(n.is_number_unsigned() && n > 0 && n <= max_entries);
        return n.get<size_t>();
    };
    auto count = number("events"), entries = number("entries");
    Staging stage(destination);
    auto dir = stage.path();
    fs::create_directory(dir / "ledger");
    fs::create_directory(dir / "objects");
    for (size_t i = 0; i < count; ++i)
        save(dir / "ledger" / event_path(i), reader.record(studio::request_limit), false);
    set<string> seen;
    for (size_t i = 0; i < entries; ++i) {
        progress("unpack", i, entries);
        auto data = reader.record(delivery::byte_limit);
        auto key = studio::hash(data);
        valid(seen.insert(key).second);
        save(dir / "objects" / key, data, false);
    }
    reader.finish();
    valid(expected.empty() || reader.seal == expected);
    Store recovered(dir);
    valid(header.at("projectId") == recovered.id() && header.at("revision") == recovered.current());
    auto pins = recovered.assets;
    valid(recovered.closure(recovered.revisions, pins) == seen);
    for (const auto &key : seen)
        recovered.get(key);
    for (const auto &id : recovered.revisions)
        recovered.frame(id);
    auto report = recovered.describe();
    report["archiveSeal"] = reader.seal;
    persist(dir / "objects");
    persist(dir / "ledger");
    persist(dir);
    if (!rehearsal)
        commit_point();
    stage.publish();
    persist(destination.parent_path());
    return report;
}
} // namespace pw::workspace
