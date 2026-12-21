#pragma once
#include "project.hpp"
#include "studio/runtime.hpp"
#include <filesystem>
#include <iostream>
#include <string>

namespace pw::direct {

struct DispatchResult {
    int code = 0;
    studio::J body;
};

// Single unified dispatcher used by CLI (`pixelweave edit`), JSON-RPC 2.0
// (`serve --stdio --protocol direct-edit`), and MCP (`serve --stdio --protocol mcp`).
class Dispatcher {
    fs::path root_;
    bool host_auto_authorize_ = false;

  public:
    explicit Dispatcher(fs::path root, bool host_auto_authorize = false)
        : root_(std::move(root)), host_auto_authorize_(host_auto_authorize) {}

    // The ONLY project-ledger visual write operation exposed to Agents.
    DispatchResult edit(const studio::J &request, const fs::path &deliver_path = {},
                        const fs::path &preview_dir = {},
                        size_t max_bytes = delivery::byte_limit,
                        const fs::path &deliver_dir = {},
                        bool compress_bundle = false) const;

    // Read-only inspection & verification methods.
    DispatchResult observe(const studio::J &params) const;
    DispatchResult verify(const studio::J &params) const;
    DispatchResult audit(const studio::J &params) const;
    // File-output format helpers (write explicit output file; force defaults to false).
    DispatchResult convert(const studio::J &params) const;
    DispatchResult render(const studio::J &params) const;

    static studio::J capabilities();
    static studio::J mcp_tools_list();
};

// CLI entry for `pixelweave edit REQUEST.json ...` (structured 0.1.9 direct-edit).
int edit_cli(int argc, char **argv);

// CLI entry for `pixelweave direct <subcommand> ...` (host management & read-only tools).
int direct_cli(int argc, char **argv);

// JSON-RPC 2.0 stdio server for `--protocol direct-edit`.
int serve_direct_rpc(const fs::path &root, bool host_auto_authorize, std::istream &in,
                     std::ostream &out);

// MCP (2025-11-25) stdio server for `--protocol mcp`.
int serve_mcp(const fs::path &root, bool host_auto_authorize, std::istream &in, std::ostream &out);

} // namespace pw::direct
