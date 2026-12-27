#!/usr/bin/env python3
"""Fail when production, build inputs, or an installation contain the legacy engine.

Documentation and rejection tests may discuss the old format. Production source,
package manifests, engine locks, build scripts, workflows, and optional package
payloads may not, except for audited literal signatures in explicit refusal
modules. This gate complements, rather than replaces, runtime process and
independent decode checks.
"""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import re
import sys
from typing import Iterable

ROOT = Path(__file__).resolve().parents[1]
SOURCE_SUFFIXES = {".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".rs", ".py", ".json"}
PRODUCTION_SUFFIXES = SOURCE_SUFFIXES | {".md"}
BUILD_SUFFIXES = SOURCE_SUFFIXES | {".sh", ".ps1", ".toml", ".yaml", ".yml"}
EXCLUDED_DIRS = {"node_modules", "dist", "out", "build", "target", ".git", ".artifacts", "__pycache__", ".expo"}
REFERENCE_DIRS = {"filmcraft", "paseo", "pi", "references", "vendor", "downstream"}
PRODUCTION_ROOTS = (
    "services/daemon/src",
    "services/daemon/skills",
    "services/relay/src",
    "packages/contracts/src",
    "packages/client-sdk/src",
    "packages/project-model/src",
    "packages/ave-engine/src",
    "apps/desktop/src",
    "apps/web/src",
    "apps/mobile/src",
    "storage",
)
FORBIDDEN_PATHS = tuple(
    "services/daemon/src/" + name for name in (
        "filmcraft.ts", "process.ts", "document.ts", "rpc.ts", "cut.ts", "delivery.ts",
        "queue.ts", "workers.ts", "cloud-workers.ts", "local-workers.ts", "visual-worker.ts",
        "transfers.ts", "native.ts", "workspace.ts", "command-policy.ts", "validate-document.ts",
        "export-document.ts", "pixelweave.ts", "review.ts", "review-coverage.ts", "observe.ts",
        "observation-stream.ts", "still.ts", "subtitles.ts", "diff.ts", "decode.ts", "assets.ts",
        "limits.ts", "frame-sheet.ts", "protect.ts", "worker-evidence.ts", "worker-output.ts",
        "pi/tools.ts", "pi/video-link.ts", "native/delivery-formats.ts", "native/migration-records.ts",
    )
)
LEGACY_METHOD = re.compile(
    r"[\"'](?:project\.(?:run|list|get|create|rename|archive|notify|navigate)|"
    r"branch\.[A-Za-z0-9_.-]+|chat\.(?:ask|steer|stop|page)|review\.(?:list|current|decide)|"
    r"job\.[A-Za-z0-9_.-]+|cut\.[A-Za-z0-9_.-]+|upload\.[A-Za-z0-9_.-]+|"
    r"download\.chunk|voice\.transcribe|native\.migration\.[A-Za-z0-9_.-]+)[\"']"
)
LEGACY_IMPORT = re.compile(
    r"(?:from\s*|import\s*\(\s*|require\s*\(\s*)[\"'][^\"']*/"
    r"(?:filmcraft|document|rpc|cut|delivery|export-document|process|queue|workers|cloud-workers|"
    r"local-workers|visual-worker|transfers|workspace|command-policy|validate-document|"
    r"observe|observation-stream|still|subtitles|diff|decode|assets|limits|"
    r"frame-sheet|protect|worker-evidence|worker-output|legacy-[^\"'/]+?)(?:\.[A-Za-z0-9]+)?[\"']",
    re.IGNORECASE,
)
BRAND = re.compile(r"filmcraft", re.IGNORECASE)
OLD_FORMAT = re.compile(r"\.fcproj\b", re.IGNORECASE)
# Only these audited refusal modules may name the old format. Imports, RPC
# methods and every other production reference remain forbidden in them too.
REFUSAL_LITERALS = {
    "services/daemon/src/native/input.ts": (BRAND, OLD_FORMAT),
    "services/daemon/src/pi/scratch.ts": (OLD_FORMAT,),
}
# The package auditor must name project suffixes in order to exclude user
# projects. Only its banned-set declaration is exempt; any other build-script
# reference remains an error.
AUDITED_DENIAL_LINES = {
    "scripts/package_desktop.py": ("banned = {",),
}
# Compiled refusal code needs the old content marker to reject disguised
# uploads. This exception is exact-path and exact-literal; any other legacy
# brand bytes in the same payload still fail the package audit.
PACKAGE_REFUSAL_LITERALS = {
    "services/daemon/dist/native/input.js": (b"filmcraft\\.project",),
}


def relative(path: Path, root: Path) -> str:
    try:
        return path.relative_to(root).as_posix()
    except ValueError:
        return path.as_posix()


def excluded(path: Path) -> bool:
    """Excluded build output anywhere, but reference checkouts only at root."""
    return (any(part in EXCLUDED_DIRS for part in path.parts)
            or bool(path.parts) and path.parts[0] in REFERENCE_DIRS)


def excluded_child(base: Path, root: Path, name: str) -> bool:
    if name in EXCLUDED_DIRS:
        return True
    try:
        relative_base = base.relative_to(root)
    except ValueError:
        return False
    # A nested daemon directory named `pi` is production code, not the root
    # reference checkout. Only the repository root gets the reference exclusion.
    return not relative_base.parts and name in REFERENCE_DIRS


def files_under(root: Path, folder: str, suffixes: set[str]) -> Iterable[Path]:
    base = root / folder
    if not base.is_dir():
        return
    for base, dirs, files in os.walk(base, followlinks=False):
        dirs[:] = sorted(d for d in dirs if not excluded_child(Path(base), root, d))
        for name in sorted(files):
            path = Path(base) / name
            if path.suffix in suffixes and not path.is_symlink():
                yield path


def production_files(root: Path) -> Iterable[Path]:
    for folder in PRODUCTION_ROOTS:
        yield from files_under(root, folder, PRODUCTION_SUFFIXES)


def build_files(root: Path) -> Iterable[Path]:
    scripts = root / "scripts"
    if scripts.is_dir():
        for path in sorted(scripts.rglob("*")):
            if not path.is_file() or path.is_symlink() or excluded(path.relative_to(root)):
                continue
            if path.suffix not in BUILD_SUFFIXES:
                continue
            # Gates, test entries and their fixtures necessarily name the thing
            # they forbid. The desktop smoke is a test entry, not a build input.
            if path.name.startswith(("check_", "test_")) or path.name == "desktop-smoke.mjs":
                continue
            # This documentation statistic generator neither builds nor runs the
            # product; its reference-checkout exclusion is not an engine dependency.
            if path.name == "update_division.py":
                continue
            yield path
    yield from files_under(root, ".github/workflows", BUILD_SUFFIXES)
    yield from files_under(root, "apps/web/scripts", BUILD_SUFFIXES)
    for name in ("apps/mobile/metro.config.cjs", "apps/web/vite.config.mjs"):
        path = root / name
        if path.is_file() and not path.is_symlink():
            yield path


def manifest_files(root: Path) -> Iterable[Path]:
    if not root.is_dir():
        return
    for base, dirs, files in os.walk(root, followlinks=False):
        dirs[:] = sorted(d for d in dirs if not excluded_child(Path(base), root, d))
        if "package.json" in files:
            path = Path(base) / "package.json"
            if not path.is_symlink():
                yield path
    for name in ("package-lock.json", "research/engines.json", "research/upstream.json"):
        path = root / name
        if path.is_file() and not path.is_symlink():
            yield path


def text_errors(path: Path, root: Path, text: str, *, production: bool) -> list[str]:
    errors: list[str] = []
    name = relative(path, root)
    allowed_literals = REFUSAL_LITERALS.get(name, ())
    denial_prefixes = AUDITED_DENIAL_LINES.get(name, ())
    for number, line in enumerate(text.splitlines(), 1):
        found: list[str] = []
        audited_denial = any(line.lstrip().startswith(prefix) for prefix in denial_prefixes)
        if BRAND.search(line) and BRAND not in allowed_literals:
            found.append("legacy engine reference")
        if OLD_FORMAT.search(line) and OLD_FORMAT not in allowed_literals and not audited_denial:
            found.append("legacy project format reference")
        if production and LEGACY_METHOD.search(line):
            found.append("legacy RPC method")
        if production and LEGACY_IMPORT.search(line):
            found.append("legacy runtime import")
        for issue in found:
            errors.append(f"{name}:{number}: {issue}")
    return errors


def exact_refusal_payload(item: Path, literals: tuple[bytes, ...]) -> bool:
    """Accept only a tiny audited refusal file with no other legacy brand bytes."""
    try:
        if item.stat().st_size > 1024 * 1024:
            return False
        data = item.read_bytes().lower()
    except OSError:
        return False
    for literal in literals:
        data = data.replace(literal, b"")
    return b"filmcraft" not in data


def package_errors(path: Path) -> list[str]:
    """Inspect names, links, and payloads, streaming all but tiny refusal files."""
    errors: list[str] = []
    if not path.exists():
        return [f"package payload does not exist: {path}"]
    root_is_dir = path.is_dir()
    candidates = [path] if path.is_file() else sorted(p for p in path.rglob("*"))
    for item in candidates:
        name = item.as_posix()
        if BRAND.search(name) or OLD_FORMAT.search(name):
            errors.append(f"package payload name contains a legacy reference: {name}")
        if item.is_symlink():
            target = os.readlink(item)
            if BRAND.search(target) or OLD_FORMAT.search(target):
                errors.append(f"package symlink contains a legacy reference: {name} -> {target}")
            continue
        if not item.is_file():
            continue
        relative_name = item.relative_to(path).as_posix() if root_is_dir else ""
        allowed = ()
        for prefix in ("", "resources/app/", "AVE.app/Contents/Resources/app/"):
            if relative_name.startswith(prefix):
                allowed = PACKAGE_REFUSAL_LITERALS.get(relative_name[len(prefix):], ())
                if allowed:
                    break
        if allowed and exact_refusal_payload(item, allowed):
            continue
        overlap = b""
        try:
            with item.open("rb") as stream:
                while True:
                    chunk = stream.read(1024 * 1024)
                    if not chunk:
                        break
                    data = (overlap + chunk).lower()
                    if b"filmcraft" in data:
                        errors.append(f"package binary payload contains legacy engine bytes: {name}")
                        break
                    overlap = data[-9:]
        except OSError as error:
            errors.append(f"cannot inspect package payload {name}: {error}")
    return errors


def check(root: Path, packages: Iterable[Path] = ()) -> list[str]:
    errors: list[str] = []
    for name in FORBIDDEN_PATHS:
        if (root / name).exists():
            errors.append(f"legacy runtime module still exists: {name}")
    native = root / "services/daemon/src/native"
    if native.is_dir():
        for path in sorted(native.glob("legacy-*")):
            errors.append(f"legacy format module still exists: {relative(path, root)}")
    for path in production_files(root):
        try:
            text = path.read_text(encoding="utf8")
        except (OSError, UnicodeError) as error:
            errors.append(f"cannot inspect {relative(path, root)}: {error}")
            continue
        errors.extend(text_errors(path, root, text, production=True))
    for path in build_files(root):
        try:
            text = path.read_text(encoding="utf8")
        except (OSError, UnicodeError) as error:
            errors.append(f"cannot inspect {relative(path, root)}: {error}")
            continue
        errors.extend(text_errors(path, root, text, production=False))
    for path in manifest_files(root):
        try:
            text = path.read_text(encoding="utf8")
        except (OSError, UnicodeError) as error:
            errors.append(f"cannot inspect {relative(path, root)}: {error}")
            continue
        errors.extend(text_errors(path, root, text, production=False))
    for package in packages:
        errors.extend(package_errors(package))
    return sorted(set(errors))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=ROOT, help="repository root (defaults to this checkout)")
    parser.add_argument("--package", type=Path, action="append", default=[], help="installed tree or package payload to inspect")
    parser.add_argument("--max-errors", type=int, default=200)
    args = parser.parse_args(argv)
    errors = check(args.root.resolve(), [path.resolve() for path in args.package])
    for error in errors[: args.max_errors]:
        print(error, file=sys.stderr)
    if len(errors) > args.max_errors:
        print(f"... {len(errors) - args.max_errors} further errors", file=sys.stderr)
    if errors:
        print(f"native-only gate failed: {len(errors)} legacy references", file=sys.stderr)
        return 1
    print("native-only gate passed: production, build inputs, locks, and requested payloads are legacy-free")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
