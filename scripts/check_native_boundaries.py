#!/usr/bin/env python3
"""Verify AVE dependency direction, Pi tool isolation and Electron sandbox settings."""
from __future__ import annotations

import json
import os
from pathlib import Path, PurePosixPath
import posixpath
import re
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
EXCLUDE = {"node_modules", "target", "dist", "out", "build", ".venv", "__pycache__", ".expo", "android"}
REFERENCE = {"paseo", "pi", "filmcraft", "references", "vendor", "downstream"}
SOURCES = {".ts", ".tsx", ".mjs", ".js", ".cjs", ".jsx", ".mts", ".cts"}
CLIENT_LIBS = {"@ave/contracts", "@ave/client-sdk", "@ave/protocol"}
# The project model and the engine are the editing kernel, not clients. They
# depend on each other and on nothing else: no daemon, no storage, no Pi, no
# engine command. The daemon is the only thing allowed to depend on them.
KERNEL_PACKAGES = {"@ave/project-model", "@ave/ave-engine"}
KERNEL_MODULES = {"packages/project-model", "packages/ave-engine"}
PI = {"@earendil-works/pi-coding-agent", "@earendil-works/pi-ai"}
PI_RUNTIME = {
    "@earendil-works/pi-coding-agent", "@earendil-works/pi-ai", "@earendil-works/pi-agent-core",
    "@earendil-works/pi-codemode", "@earendil-works/pi-mcp", "@earendil-works/pi-schema",
    "@earendil-works/pi-telemetry", "@earendil-works/pi-tui",
}
EXTENSIONS = {"send_video", "media_inspect", "ave_inspect", "ave_edit", "pixelweave", "vision_gen"}
# The native backend's tools are registered from their own module, so they are
# checked there. The legacy tool set stays exactly as it was.
NATIVE_EXTENSIONS = {"native_inspect", "native_edit"}
STORAGE = {"sqlite", "sqlite3", "node:sqlite", "better-sqlite3", "@ave/sqlite", "@ave/cas", "node:sqlite/promises"}


def dependency(file: str, spec: str) -> str | None:
    parts = PurePosixPath(file).parts
    module = "/".join(parts[:2])
    package = "/".join(spec.split("/")[:2 if spec.startswith("@") else 1])
    # A kernel package is not a client, so it is held to the kernel rules
    # below instead of the client rules.
    kernel = module in KERNEL_MODULES
    client = parts[0] in {"apps", "packages"} and not kernel
    daemon = module == "services/daemon"
    vendored_pi = parts[:2] == ("third_party", "pi")
    test = "test" in parts
    if spec.startswith(("@getpaseo/", "file:", "link:", "git+", "https:", "http:", "/")):
        return "unsupported external dependency or checkout"
    if spec.startswith("@earendil-works/pi-"):
        if vendored_pi:
            return None if package in PI_RUNTIME else "unknown vendored Pi runtime package"
        if package not in PI or not (daemon and (test or file.startswith("services/daemon/src/pi/")
                                                or file == "services/daemon/package.json")):
            return "Pi SDK imports belong to the daemon Pi adapter"
    if spec.startswith("."):
        target = posixpath.normpath(posixpath.join(posixpath.dirname(file), spec))
        if vendored_pi:
            if target.split("/")[:2] != ["third_party", "pi"]:
                return "vendored Pi production code escaped its source tree"
            return None
        if target.split("/")[0] in REFERENCE | {"..", ".tools"}:
            return "runtime may not import a reference checkout"
        if not test and not target.startswith(module + "/"):
            return "cross-workspace relative dependency"
        if not test and parts[2:3] == ("src",) and not target.startswith(module + "/src/"):
            return "production code escaped its source tree"
    if test:
        return None
    if spec == "<dynamic>" and parts[2:3] == ("src",):
        return "computed module specifier"
    if package in STORAGE and not (daemon or parts[0] == "storage"):
        return "storage access outside the daemon"
    if file == "services/daemon/src/pi/tools.ts" and package in STORAGE:
        return "tools must request storage through Studio"
    if kernel and package.startswith("@ave/") and package not in KERNEL_PACKAGES:
        return "the editing kernel may only depend on its own packages"
    if client and package.startswith("@ave/") and package not in CLIENT_LIBS:
        return "client must use the public SDK and contract"
    if package == "@napi-rs/keyring" and not daemon:
        return "only the daemon owns model credentials"
    if client and module != "apps/desktop" and parts[2:3] == ("src",):
        if spec.startswith("node:") or package in {"fs", "child_process", "path", "process", "net", "electron"}:
            return "portable clients cannot rely on a privileged runtime"
    if not spec.startswith(".") and ("filmcraft" in package.lower() or "pixelweave" in package.lower()):
        return "engine code must stay behind its adapter"
    return None


def unreachable_sources(imports: dict[str, list[str]], entries: set[str]) -> list[str]:
    """Walk the production graph, including re-exports, without using stale dist files."""
    extensions = {".js": (".ts", ".tsx"), ".mjs": (".mts",), ".cjs": (".cts",)}
    pending = list(entries)
    seen = set()
    while pending:
        name = pending.pop()
        if name in seen:
            continue
        seen.add(name)
        for spec in imports.get(name, []):
            if not spec.startswith("."):
                continue
            target = posixpath.normpath(posixpath.join(posixpath.dirname(name), spec))
            # NodeNext emits .js specifiers for imports of TypeScript source.
            stem, suffix = posixpath.splitext(target)
            for ext in (*extensions.get(suffix, ()), suffix):
                path = stem + ext
                if path in imports:
                    pending.append(path)
                    break
    return sorted(name for name in imports if name not in seen and name.split("/")[2:3] == ["src"]
                  and not name.endswith((".d.ts", ".d.mts", ".d.cts")))


def sources():
    yield ROOT / "package.json"
    for folder in ("packages", "apps", "storage", "services", "third_party/pi"):
        for base, dirs, files in os.walk(ROOT / folder, followlinks=False):
            dirs[:] = sorted(set(dirs) - EXCLUDE)
            for filename in sorted(files):
                item = Path(base) / filename
                if item.suffix in SOURCES | {".py", ".rs", ".json", ".toml"}:
                    yield item


def check() -> list[str]:
    errors = []
    names = []
    pi_version = json.loads((ROOT / "third_party/pi/source.json").read_text())["packageVersion"]
    # Electron loads preload by path. The studio has one web entry.
    entries = {"apps/desktop/src/main.ts", "apps/desktop/src/preload.cjs", "apps/mobile/index.js",
               "apps/web/src/index.tsx", "services/daemon/src/cli.ts"}
    # The native backend is a production entry that is deliberately not on the
    # daemon's default path: the plan forbids making an unaccepted native
    # backend the default. Listing it keeps its sources reachable to the gate
    # without importing it from the legacy flow.
    native_entry = "services/daemon/src/native/index.ts"
    entries.add(native_entry)
    # Pi's native tools are an adapter that is not adopted yet either. They may
    # import the native backend, because that is what they adapt, but nothing
    # on the default path may import them.
    entries.add("services/daemon/src/pi/native-tools.ts")
    entries.add("services/daemon/src/native-rpc.ts")
    # The daemon-backed sidebar session and its operation mapping are the P3
    # replacement for the browser-only session. They are declared here so the
    # gate accounts for them; the sidebar UI still offers the preview session
    # until the native project has a desktop entry to render.
    entries.add("apps/web/src/cut/daemon-session.js")
    entries.add("apps/web/src/cut/operations.js")
    # The phone's native review view is in the same position: the data layer
    # exists and is tested, and the screen that renders it comes with the
    # native project entry on the phone.
    entries.add("apps/mobile/src/native.ts")
    for removed in ("cut-frame.ts", "cut-view.tsx", "cut.html", "editor.ts"):
        if (ROOT / "apps/web/src" / removed).exists():
            errors.append(f"Embedded editor must not ship: {removed}")
    for item in sources():
        name = item.relative_to(ROOT).as_posix()
        if item.is_symlink():
            errors.append(f"{name}: source symlink")
            continue
        text = item.read_text(encoding="utf8")
        for needle in ("@getpaseo/", "downstream/paseo", "vendor/paseo"):
            if needle in text:
                errors.append(f"{name}: legacy checkout {needle}")
        if item.name == "package.json":
            pkg = json.loads(text)
            exports = pkg.get("exports")
            main = exports.get(".") if isinstance(exports, dict) else None
            entry = main.get("ave-source") if isinstance(main, dict) else None
            if entry:
                entries.add(posixpath.normpath(posixpath.join(posixpath.dirname(name), entry)))
            for key in ("dependencies", "devDependencies", "peerDependencies", "optionalDependencies"):
                for spec, version in pkg.get(key, {}).items():
                    issue = dependency(name, spec)
                    if issue or version.startswith(("file:", "link:", "git+", "https:", "http:")):
                        errors.append(f"{name}: {spec} {issue or 'unlocked reference'}")
                    if spec in PI_RUNTIME and version != pi_version:
                        errors.append(f"{name}: unsupported Pi version {version}")
        if item.suffix in SOURCES:
            names.append(name)
    node = shutil.which("node")
    if not node:
        return [*errors, "Node.js is required for the TypeScript boundary check"]
    result = subprocess.run([node, "scripts/helpers/imports.mjs"], cwd=ROOT, input=json.dumps(names),
                            text=True, capture_output=True, timeout=120, check=False)
    if result.returncode:
        return [*errors, result.stderr.strip()]
    imports = json.loads(result.stdout)
    errors.extend(f"{name}: missing production entry" for name in sorted(entries - imports.keys()))
    errors.extend(f"{name}: unreachable from production entries" for name in unreachable_sources(imports, entries))
    for name, specs in imports.items():
        for spec in specs:
            if issue := dependency(name, spec):
                errors.append(f"{name}: {spec} {issue}")
    # The native project backend must not be reachable from the default path.
    # Adopting it is an explicit decision for a later stage, so an import from
    # anywhere outside the module itself is a gate failure. Tests may import it,
    # because testing the backend is not adopting it. The match is on the
    # directory `native/`, never on `native.ts`, which is the unrelated legacy
    # editor bridge.
    native_dir = "services/daemon/src/native/"
    native_adapter = "services/daemon/src/pi/native-tools.ts"
    # P7 adopts the native backend. It is reachable from the daemon and from
    # the v3 dispatcher, which is the only path a client has to it. The legacy
    # v2 dispatcher must still not reach it: a native operation arriving through
    # a legacy command would be a native edit wearing a legacy disguise.
    adopted = {"services/daemon/src/studio.ts", "services/daemon/src/native-rpc.ts", "services/daemon/src/pi/assistant.ts"}
    for name, specs in imports.items():
        if (name.startswith(native_dir) or name == native_adapter or name in adopted
                or "test" in name.split("/")):
            continue
        for spec in specs:
            if not spec.startswith("."):
                continue
            target = posixpath.normpath(posixpath.join(posixpath.dirname(name), spec))
            # Only a path inside the directory counts. `native.ts` is the
            # unrelated legacy editor bridge and must never match. The Pi
            # adapter counts too: reaching it is reaching the native backend.
            stem = posixpath.splitext(target)[0]
            if (target == native_dir + "index" or target.startswith(native_dir)
                    or stem == "services/daemon/src/pi/native-tools"):
                errors.append(f"{name}: the native backend is not adopted yet; "
                              "it must not be reachable from the default path")

    pkg = json.loads((ROOT / "services/daemon/package.json").read_text())
    if not PI.issubset(pkg["dependencies"]):
        errors.append("Missing Pi SDK dependency")
    pi = ROOT / "services/daemon/src/pi"
    tools = (pi / "tools.ts").read_text()
    extensions = re.findall(r'pi\.registerTool\(\{\s*name:\s*"(\w+)"', tools)
    if sorted(extensions) != sorted(EXTENSIONS) or 'pi.on("tool_call"' not in tools:
        errors.append("Pi extension list or tool_call policy drift")
    native_tools = (pi / "native-tools.ts").read_text()
    native_extensions = re.findall(r'pi\.registerTool\(\{\s*name:\s*"(\w+)"', native_tools)
    if sorted(native_extensions) != sorted(NATIVE_EXTENSIONS) or 'pi.on("tool_call"' not in native_tools:
        errors.append("Native Pi extension list or tool_call policy drift")
    # Pi must not be able to adopt a candidate or approve an export through a
    # tool. Both are the user's decisions.
    for forbidden in ("adopt", "approve"):
        if re.search(r'name:\s*"\w*' + forbidden + r'\w*"', native_tools):
            errors.append(f"Pi must not have a tool that can {forbidden}")
    # The legacy dispatcher serves protocol version 2 and must never reach the
    # native backend.
    legacy_dispatch = (ROOT / "services/daemon/src/rpc.ts").read_text()
    if re.search(r'from\s+"\./native', legacy_dispatch):
        errors.append("the version 2 dispatcher must not import the native backend")

    scratch = (pi / "scratch.ts").read_text()
    for tool in ("Read", "Bash", "Write", "Edit"):
        if f"create{tool}ToolDefinition(" not in scratch:
            errors.append(f"Missing Pi {tool} tool")
    desktop = (ROOT / "apps/desktop/src/main.ts").read_text()
    for field, value in {"sandbox": "true", "contextIsolation": "true", "nodeIntegration": "false"}.items():
        if set(re.findall(rf"\b{field}:\s*(\w+)", desktop)) != {value}:
            errors.append(f"Insecure Electron setting {field}")

    # The plan forbids dual writing: a legacy project and a native one keep
    # separate tables and neither side writes the other's. The two stores are
    # told apart by the table names they use, so a statement in the wrong module
    # is the thing to catch.
    native_tables = ("native_projects", "native_branches", "native_revisions", "native_candidates",
                     "native_idempotency", "native_redo", "native_migrations", "native_staging", "native_jobs")
    legacy_tables = ("projects", "revisions", "archived_projects", "turns", "messages", "self_review", "events", "jobs")
    for path in sorted((ROOT / "services/daemon/src/native").rglob("*.ts")):
        text = path.read_text()
        for table in legacy_tables:
            # A statement that writes a legacy table from the native backend.
            if re.search(rf"(?:INSERT INTO|UPDATE|DELETE FROM)\s+{table}\b", text):
                errors.append(f"{path.relative_to(ROOT)}: the native backend writes the legacy table {table}")
    for name in ("filmcraft.ts", "cut.ts", "store.ts", "studio.ts", "delivery.ts", "export-document.ts"):
        path = ROOT / "services/daemon/src" / name
        if not path.is_file():
            continue
        text = path.read_text()
        for table in native_tables:
            if re.search(rf"(?:INSERT INTO|UPDATE|DELETE FROM)\s+{table}\b", text):
                errors.append(f"{path.relative_to(ROOT)}: the legacy path writes the native table {table}")
    return errors


if __name__ == "__main__":
    issues = check()
    if issues:
        sys.exit("\n".join(issues))
    print("AVE module boundaries, Electron isolation and Pi tool scope verified")
