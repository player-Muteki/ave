#!/usr/bin/env python3
"""Verify the vendored Pi source, version, lockfile, model data and licenses."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
PI = ROOT / "third_party/pi"
SECTIONS = ("dependencies", "devDependencies", "peerDependencies", "optionalDependencies")


def load(path: Path):
    return json.loads(path.read_text(encoding="utf8"))


def check() -> list[str]:
    errors: list[str] = []
    source = load(PI / "source.json")
    version = source["packageVersion"]
    packages = source["packages"]
    names = {pkg["name"] for pkg in packages}
    if len(names) != 8 or len(packages) != 8:
        errors.append("source.json must list exactly eight unique Pi packages")
    if not re.fullmatch(r"\d+\.\d+\.\d+-ave\.[1-9]\d*", version):
        errors.append("invalid AVE Pi package version")
    if not re.fullmatch(r"[0-9a-f]{40}", source["upstream"]["commit"]):
        errors.append("invalid upstream baseline commit")

    for entry in packages:
        directory = PI / entry["directory"]
        manifest_path = directory / "package.json"
        if not manifest_path.is_file():
            errors.append(f"missing {manifest_path.relative_to(ROOT)}")
            continue
        manifest = load(manifest_path)
        if manifest.get("name") != entry["name"] or manifest.get("version") != version:
            errors.append(f"{entry['directory']}: name/version differs from source.json")
        if manifest.get("private") is not True:
            errors.append(f"{entry['directory']}: package must be private")
        if not (directory / "LICENSE").is_file():
            errors.append(f"{entry['directory']}: LICENSE is missing")
        for section in SECTIONS:
            for name, spec in manifest.get(section, {}).items():
                if name in names and spec != version:
                    errors.append(f"{entry['directory']}: {name} has wrong {section} version {spec}")
        if entry["build"] not in manifest.get("scripts", {}):
            errors.append(f"{entry['directory']}: missing build script {entry['build']}")

    daemon = load(ROOT / "services/daemon/package.json")
    for name in ("@earendil-works/pi-coding-agent", "@earendil-works/pi-ai"):
        if daemon["dependencies"].get(name) != version:
            errors.append(f"Daemon dependency {name} differs from source.json")
    version_file = PI / "packages/ai/src/utils/version.ts"
    if f'export const PI_AI_VERSION = "{version}";' not in version_file.read_text(encoding="utf8"):
        errors.append("PI_AI_VERSION differs from source.json")

    root_manifest = load(ROOT / "package.json")
    workspaces = root_manifest.get("workspaces", [])
    for pattern in ("third_party/pi/packages/*", "third_party/pi/packages/coding-agent/examples/extensions/*"):
        if pattern not in workspaces:
            errors.append(f"missing workspace pattern {pattern}")
    if "third_party/pi" in workspaces:
        errors.append("Pi root must not be registered as a workspace")
    if root_manifest.get("overrides", {}).get("vitest") != "4.1.6":
        errors.append("Vitest override must remain pinned to 4.1.6")

    lock = load(ROOT / "package-lock.json")
    locked = lock.get("packages", {})
    for entry in packages:
        key = f"node_modules/{entry['name']}"
        item = locked.get(key, {})
        expected = Path("third_party/pi") / entry["directory"]
        if item.get("link") is not True or Path(item.get("resolved", "")) != expected:
            errors.append(f"lockfile {key} does not resolve to {expected}")
    for key, item in locked.items():
        package_name = key.rsplit("node_modules/", 1)[-1]
        if not package_name.startswith("@earendil-works/pi-"):
            continue
        resolved = str(item.get("resolved", ""))
        if resolved.startswith(("http:", "https:")) or "registry.npmjs.org" in resolved:
            errors.append(f"registry Pi package remains in lockfile: {key}")
        if item.get("link") is not True and key.startswith("node_modules/@earendil-works/pi-"):
            errors.append(f"non-workspace Pi package remains in lockfile: {key}")

    data = PI / source["modelData"]["path"]
    manifest_file = data / ".manifest.json"
    if not manifest_file.is_file():
        errors.append("provider model data manifest is missing")
    else:
        model_manifest = load(manifest_file)
        actual_files = {path.name for path in data.glob("*.json") if path.name != ".manifest.json"}
        if actual_files != set(model_manifest.get("files", {})):
            errors.append("provider model data files differ from manifest")
        for name, expected in model_manifest.get("files", {}).items():
            path = data / name
            if not path.is_file():
                continue
            actual = hashlib.sha256(path.read_bytes()).hexdigest()
            if actual != expected:
                errors.append(f"provider model data hash mismatch: {name}")

    excluded = {"node_modules", "dist", ".git", ".artifacts", "coverage", "__pycache__", "prebuilds"}
    for base, dirs, files in os.walk(PI):
        dirs[:] = [name for name in dirs if name not in excluded]
        for name in dirs + files:
            path = Path(base) / name
            if path.is_symlink():
                errors.append(f"source symlink: {path.relative_to(ROOT)}")
            if path.suffix == ".node" and "prebuilds" not in path.parts:
                errors.append(f"native build artifact: {path.relative_to(ROOT)}")
    for entry in packages:
        for path in (PI / entry["directory"]).rglob("package-lock.json"):
            errors.append(f"nested runtime npm lockfile is not allowed: {path.relative_to(ROOT)}")
    return errors


if __name__ == "__main__":
    issues = check()
    if issues:
        sys.exit("\n".join(issues))
    print("Vendored Pi source, versions, lockfile, model data and licenses verified")
