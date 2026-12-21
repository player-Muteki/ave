#pragma once
#include "svg_safety.hpp"
#include "delivery/span_index.hpp"
#include "diag_v19.hpp"
#include "studio/runtime.hpp"
#include <filesystem>
#include <map>
#include <set>
#include <stdexcept>
#include <string>
#include <vector>

namespace pw::direct {

namespace fs = std::filesystem;

inline constexpr const char *kDirectSchema = "pixelweave/direct-edit/0.1-draft.1";
inline constexpr const char *kDirectReportSchema = "pixelweave.direct-edit.report/0.1-draft.1";
inline constexpr const char *kDirectSchema2 = "pixelweave/direct-edit/0.2";
inline constexpr const char *kDirectReportSchema2 = "pixelweave.direct-edit.report/0.2";
inline constexpr const char *kDirectSchema3 = "pixelweave/direct-edit/0.3";
inline constexpr const char *kDirectReportSchema3 = "pixelweave.direct-edit.report/0.3";
inline constexpr const char *kDirectSchema4 = "pixelweave/direct-edit/0.4";
inline constexpr const char *kDirectReportSchema4 = "pixelweave.direct-edit.report/0.4";

struct DirectError : std::runtime_error {
    int exit_code = 1;
    std::string code;
    studio::J extra;

    DirectError(int exit_c, std::string err_code, const std::string &msg,
                studio::J details = studio::J::object())
        : std::runtime_error(msg), exit_code(exit_c), code(std::move(err_code)),
          extra(std::move(details)) {}
};

bool valid_direct_id(std::string_view id);

class DirectProject {
    fs::path root_;
    std::string project_id_;
    std::string project_name_;
    std::string doc_class_ = "A"; // unified lossless SpanIndex
    std::string source_format_;
    std::string original_blob_;
    bool migrated_ = false;
    bool derived_lossy_ = false;
    int width_ = 0, height_ = 0;

    std::string last_ledger_hash_;
    uint64_t sequence_ = 0; // monotonic ledger sequence == epoch!
    std::string active_branch_ = "main";

    struct Branch {
        std::string current; // SHA-256 revision id
        std::vector<std::string> redo;
    };
    std::map<std::string, Branch> branches_;
    std::map<std::string, std::string> parents_;       // rev_sha -> parent_sha
    std::map<std::string, std::string> alias_to_sha_;  // "r01" -> rev_sha
    std::map<std::string, std::string> sha_to_alias_;  // rev_sha -> "r01"
    std::vector<std::string> revisions_;
    std::map<std::string, std::string> masks_;         // name -> blob_sha
    std::map<std::string, std::string> guides_;        // name -> blob_sha
    std::set<std::string> consumed_decisions_;
    std::map<std::string, studio::J> committed_requests_;

    static std::string ledger_name(uint64_t seq);
    void replay_event(const studio::J &body);
    void append_event(studio::J body);

    std::string put_blob(const std::string &data) const;
    std::string get_blob(const std::string &sha) const;
    studio::J get_json_blob(const std::string &sha) const;

    std::string resolve_revision(const std::string &rev_or_alias) const;
    studio::J load_revision_doc(const std::string &rev_sha) const;
    studio::Raster reconstruct_master(const std::string &rev_sha) const;
    void store_vector(studio::J &record, const std::string &xml) const;
    std::string read_vector(const studio::J &record) const;
    std::vector<std::string> vector_objects(const studio::J &record) const;
    std::string load_vector_root(const std::string &rev_sha) const;

    void write_delivery_record(const std::string &req_id, const studio::J &rec) const;
    bool read_delivery_record(const std::string &req_id, studio::J &out) const;
    void write_idempotency_record(const std::string &req_id, const studio::J &rec) const;
    bool read_idempotency_record(const std::string &req_id, studio::J &out) const;
    bool revision_is_redacted(const std::string &rev_sha) const;
    studio::J publish_or_verify_bundle(const std::string &req_id, const std::string &rev_sha,
                                       uint64_t saved_epoch, const studio::J &audit_report,
                                       const std::string &request_hash, bool unchanged,
                                       const fs::path &deliver_path, const fs::path &deliver_dir,
                                       bool compress, Order order,
                                       const studio::J *prev_receipt) const;

    studio::J edit_impl(const studio::J &request, const fs::path &preview_dir,
                           bool draft_mode);

    studio::J deliver_artifact(const std::string &req_id, const std::string &rev_sha,
                               const std::string &rev_alias, uint64_t epoch,
                               const std::string &format, const std::string &precision,
                               const std::string &privacy, const std::string &bytes,
                               const studio::J &audit_report, const fs::path &deliver_path,
                               size_t max_bytes, const std::string &request_hash,
                               bool unchanged = false,
                               const std::string &report_schema = kDirectReportSchema) const;

  public:
    explicit DirectProject(const fs::path &directory);

    static studio::J import_file(const fs::path &directory, const fs::path &source,
                                 const std::string &project_name = {});
    static studio::J migrate_legacy(const fs::path &directory, const fs::path &source,
                                    const std::string &project_name, bool allow_derived);

    const fs::path &directory() const { return root_; }
    const std::string &name() const { return project_name_; }
    const std::string &id() const { return project_id_; }
    const std::string &doc_class() const { return doc_class_; }
    const std::string &current_sha() const { return branches_.at(active_branch_).current; }
    const std::string &current_alias() const { return sha_to_alias_.at(current_sha()); }
    uint64_t epoch() const { return sequence_; }
    int width() const { return width_; }
    int height() const { return height_; }

    studio::J describe(bool include_history = false) const;
    studio::J verify_revision(const std::string &revision) const;
    studio::J observe(const studio::J &options, const fs::path &preview_dir = {}) const;

    studio::J register_mask(const std::string &name, const fs::path &png_file);
    studio::J register_guide(const std::string &name, const studio::J &guide_doc);
    studio::J authorize(const std::string &prepared_request_id, const std::string &candidate_id,
                        const std::string &decision_ref, const std::string &reason,
                        const std::string &target = {});

    studio::J prepare(const studio::J &request, const fs::path &preview_dir = {});
    // 0.2.0 draft phase: in-memory previews only, no ledger write, no epoch bump.
    studio::J draft(const studio::J &request, const fs::path &preview_dir = {});
    studio::J commit(const studio::J &request, const fs::path &deliver_path = {},
                     bool host_auto_authorize = false, size_t max_bytes = delivery::byte_limit,
                     const fs::path &deliver_dir = {}, bool compress_bundle = false);
    // 0.3.0+ atomic 4-artifact bundle delivery (original.png, original.svg[z], edited.svg[z], edited.png).
    studio::J deliver_bundle(const fs::path &bundle_dir,
                             const std::string &revision_opt = {},
                             bool compress = false,
                             Order order = Order::color) const;

    studio::J undo(const std::string &expected_rev, uint64_t expected_epoch);
    studio::J redo(const std::string &expected_rev, uint64_t expected_epoch);
    studio::J branch(const std::string &expected_rev, uint64_t expected_epoch,
                     const std::string &branch_name);
    studio::J checkout(const std::string &expected_rev, uint64_t expected_epoch,
                       const std::string &branch_name);

    studio::J restore(const fs::path &output_file, bool original,
                      const std::string &revision_opt = {}) const;
    studio::J audit_public_file(const fs::path &public_file, const std::string &format,
                                const std::string &precision, const std::string &privacy,
                                const std::string &revision_opt = {}) const;

    studio::J pack_private(const fs::path &archive_file) const;
    static studio::J unpack_private(const fs::path &archive_file, const fs::path &destination);
    studio::J gc(bool dry_run) const;
};

} // namespace pw::direct
