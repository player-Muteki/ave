#!/usr/bin/env python3
"""Build a host-native AVE package from compiled workspaces and the pinned engines."""
from __future__ import annotations

import argparse
import base64
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile

from desktop_libs import linux_av, mac_av, windows_av
import prepare_engines as engines
from prepare_engines import AV, MACHINE, OS, ROOT, SUFFIX, digest, require, run

VERSION = json.loads((ROOT / "package.json").read_bytes())["version"]
MODULES = ["packages/contracts", "packages/project-model", "packages/protocol", "packages/client-sdk",
           "packages/ave-engine", "storage/cas"]
PROGRAMS = ["apps/desktop", "services/daemon"]
WORKER = ["__init__.py", "worker.py", "memory_budget.py", "visual.py", "sam2_shot.py", "generate_masked_shot.py",
          "vace_model.py", "vace_shot.py", "vace-1.3b.json", "pyproject.toml"]


def audit(app: Path) -> None:
    banned = {".fcproj", ".ave", ".key", ".pem", ".jsonl", ".mov", ".mp4", ".mkv", ".safetensors", ".pth",
              ".pt", ".onnx", ".sqlite", ".sqlite-wal", ".sqlite-shm", ".db", ".db-wal", ".db-shm"}
    for path in app.rglob("*"):
        if path.is_symlink() and (not path.resolve(strict=True).is_relative_to(app) or os.readlink(path).startswith("/")):
            raise ValueError(f"External resource link in package: {path}")
        if (path.suffix.lower() in banned or path.name.lower().startswith(".env")
                or path.name in {".git", ".npmrc", ".venv", "auth.json", "credentials.json", "__pycache__"}):
            raise ValueError(f"Private artifact in package: {path}")


def retain_staging(tree: Path, destination: Path) -> Path:
    """Move a newly built tree to an explicit, previously unused evidence path."""
    source = tree.resolve()
    target = destination.resolve()
    if target == source or source in target.parents:
        raise ValueError("Retained staging path cannot be inside the staging tree")
    if target.exists():
        raise ValueError(f"Retained staging path already exists: {target}")
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(source), str(target))
    return target


def copy(source: Path, dest: Path) -> None:
    if source.is_symlink():
        raise ValueError(f"Refusing indirect file {source}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, dest)


def compiled(workspace: Path, target: Path) -> None:
    # Never publish stale output files left by a deleted or renamed module.
    for source in (workspace / "src").rglob("*"):
        if source.suffix not in (".ts", ".tsx", ".cjs") or source.name.endswith(".d.ts"):
            continue
        output = source.relative_to(workspace / "src").with_suffix(".cjs" if source.suffix == ".cjs" else ".js")
        copy(workspace / "dist" / output, target / output)


def staged_path(app: Path, workspace: str, name: str) -> Path:
    """Return the runtime destination for a staged module or program."""
    return app / "node_modules" / name if workspace in MODULES else app / workspace


def release_manifest(root: Path, artifact_set: Path) -> dict:
    package = json.loads((root / "package.json").read_bytes())
    package["workspaces"] = [pattern for pattern in package["workspaces"]
                             if not pattern.startswith("third_party/pi")]
    source = json.loads((root / "third_party/pi/source.json").read_bytes())
    artifacts = json.loads(artifact_set.read_bytes())
    entries = artifacts["packages"]
    if {entry["name"] for entry in entries} != {entry["name"] for entry in source["packages"]}:
        raise ValueError("Pi artifact set does not match source.json")
    overrides = package.setdefault("overrides", {})
    for entry in entries:
        tarball = (artifact_set.parent / entry["tarball"]).resolve()
        tarball.relative_to(artifact_set.parent.resolve())
        digest = hashlib.sha512(tarball.read_bytes()).digest()
        integrity = "sha512-" + base64.b64encode(digest).decode("ascii")
        if integrity != entry["integrity"]:
            raise ValueError(f"Pi tarball integrity mismatch: {entry['name']}")
        if entry["version"] != source["packageVersion"]:
            raise ValueError(f"Pi tarball version mismatch: {entry['name']}")
        overrides[entry["name"]] = tarball.as_uri()
    return package


def install(app: Path, offline: bool) -> None:
    # No workspace links escape the staging area. The CLI and Electron run from
    # their normal paths so Pi skills and media adapters resolve the same way.
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        run(require("npm"), "run", "pack:pi", "--", "--skip-build", cwd=ROOT, timeout=900)
        manifest = release_manifest(ROOT, ROOT / ".artifacts/pi/manifest.json")
        (work / "package.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf8")
        for file in [*(w + "/package.json" for w in MODULES + PROGRAMS + ["apps/web", "apps/mobile"])]:
            copy(ROOT / file, work / file)
        # npm resolves direct workspace dependencies before root overrides.
        daemon_file = work / "services/daemon/package.json"
        daemon = json.loads(daemon_file.read_bytes())
        daemon["dependencies"].update({name: uri for name, uri in manifest["overrides"].items()
                                       if name.startswith("@earendil-works/pi-")})
        daemon_file.write_text(json.dumps(daemon), encoding="utf8")
        # Keep locked registry dependencies, replacing only Pi workspace links with tarballs.
        lock = json.loads((ROOT / "package-lock.json").read_bytes())
        lock["packages"] = {
            name: entry for name, entry in lock["packages"].items()
            if not name.startswith("third_party/pi/") and not entry.get("resolved", "").startswith("third_party/pi/")
        }
        lock["packages"][""]["workspaces"] = manifest["workspaces"]
        (work / "package-lock.json").write_text(json.dumps(lock), encoding="utf8")
        run(require("npm"), "install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund",
            "--offline" if offline else "--prefer-offline", cwd=work, timeout=900)
        run(require("npm"), "ci", "--omit=dev", "--ignore-scripts", "--no-bin-links", "--no-audit", "--no-fund",
            "--workspace=@ave/desktop", "--workspace=@ave/daemon",
            "--offline" if offline else "--prefer-offline", cwd=work, timeout=900)
        source = json.loads((ROOT / "third_party/pi/source.json").read_bytes())
        for entry in source["packages"]:
            installed = work / "node_modules" / Path(*entry["name"].split("/"))
            if installed.is_symlink() or not installed.is_dir():
                raise ValueError(f"Pi package was not installed from its tarball: {entry['name']}")
            packaged = json.loads((installed / "package.json").read_bytes())
            if packaged["version"] != source["packageVersion"]:
                raise ValueError(f"Unexpected packaged Pi version: {entry['name']}")
        # Remove npm's @ave junctions before copy, including absolute Windows links.
        shutil.rmtree(work / "node_modules/@ave")
        shutil.copytree(work / "node_modules", app / "node_modules", symlinks=True)
        for workspace in MODULES + PROGRAMS:
            package = json.loads((ROOT / workspace / "package.json").read_bytes())
            dest = staged_path(app, workspace, package["name"])
            copy(ROOT / workspace / "package.json", dest / "package.json")
            compiled(ROOT / workspace, dest / "dist")
            nested = work / workspace / "node_modules"
            if nested.is_dir():
                shutil.copytree(nested, dest / "node_modules", symlinks=True)
    for version in (4,):
        name = f"v{version}.schema.json"
        copy(ROOT / "packages/contracts/src" / name, app / "node_modules/@ave/contracts/src" / name)
    for name in ("index.html", "app.css", "app.js", "app.js.LEGAL.txt"):
        copy(ROOT / "apps/web/dist" / name, app / "apps/web/dist" / name)
    speech = ROOT / "apps/web/dist/speech"
    if speech.is_dir():
        for file in speech.rglob("*"):
            if file.is_file():
                copy(file, app / "apps/web/dist/speech" / file.relative_to(speech))
    for file in (ROOT / "apps/web/assets/fonts").iterdir():
        if file.suffix in (".ttf", ".txt"):
            copy(file, app / "apps/web/dist/fonts" / file.name)
    for skill in ("story-cut", "shot-review"):
        path = Path("services/daemon/skills") / skill / "SKILL.md"
        copy(ROOT / path, app / path)
    for name in WORKER:
        copy(ROOT / "services/media-worker" / name, app / "services/media-worker" / name)
    copy(ROOT / "third_party/pi/LICENSE", app / "licenses/pi/LICENSE")
    for package in ("mcp", "schema"):
        notices = ROOT / f"third_party/pi/packages/{package}/THIRD_PARTY_NOTICES"
        target = app / f"licenses/pi/{package}-THIRD_PARTY_NOTICES"
        if notices.is_dir():
            shutil.copytree(notices, target, symlinks=True)
        else:
            copy(notices, target)
    copy(ROOT / "third_party/pi/source.json", app / "licenses/pi/source.json")
    copy(ROOT / "research/engines.json", app / "research/engines.json")
    (app / "package.json").write_text(json.dumps({
        "name": "ave", "productName": "AVE", "version": VERSION, "type": "module", "main": "apps/desktop/dist/main.js"
    }, indent=2) + "\n", encoding="utf8")


def copy_runtime(source: Path, target: Path) -> None:
    """Copy a verified runtime without following links or packaging caches."""
    if source.is_symlink() or not source.is_dir():
        raise ValueError(f"Invalid runtime directory: {source}")
    if target.exists() or target.is_symlink():
        raise ValueError(f"Refusing to overwrite runtime: {target}")
    for path in source.rglob("*"):
        relative = path.relative_to(source)
        if path.is_symlink():
            raise ValueError(f"Refusing indirect runtime file: {path}")
        if path.is_dir():
            (target / relative).mkdir(parents=True, exist_ok=True)
        elif path.is_file():
            if "__pycache__" in path.parts or path.suffix in {".pyc", ".pyo"}:
                raise ValueError(f"Generated Python file in runtime: {path}")
            copy(path, target / relative)


def add_pixelweave(tools: Path, dest: Path) -> None:
    source = tools / f"pixelweave-{engines.PW}"
    target = dest / f"pixelweave-{engines.PW}"
    engines.verify_pixelweave(source)
    copy_runtime(source, target)
    if OS == "macos":
        mac_av(target)
    engines.verify_pixelweave(target)


def add_engines(tools: Path, dest: Path) -> None:
    dest.mkdir()
    # Stage only the AVE guard and verified, daemon-owned media tools.
    engines.guard(dest, False)
    add_pixelweave(tools, dest)
    source, target = tools / f"ffmpeg-{AV}", dest / f"ffmpeg-{AV}"
    engines.verify_av(source)
    reference = next(r for r in json.loads(engines.REFERENCE_FILE.read_bytes())["references"]
                     if r["path"] == "references/ffmpeg-upstream")
    for tool in ("ffmpeg", "ffprobe"):
        binary = Path("bin") / (tool + SUFFIX)
        version = run(source / binary, "-version", output=True).splitlines()[0]
        if "-ave-" + reference["commit"][:12] not in version:
            raise ValueError("Rebuild the locked FFmpeg source using scripts/prepare_engines.py before packaging")
        copy(source / binary, target / binary)
    for name in ("COPYING.GPLv2", "COPYING.GPLv3", "LICENSE.md"):
        copy(source / name, target / name)
    for name in ("libx264.copyright", "libx265.copyright", "libmp3lame.copyright",
                 "libnuma.copyright", "libstdc++.copyright"):
        if (source / name).is_file():
            copy(source / name, target / "licenses" / name)
    {"linux": linux_av, "macos": mac_av, "windows": windows_av}[OS](target)
    engines.verify_av(target)
    copy(ROOT / "research/engines.json", dest / "engines.json")
    (target / "source.json").write_text(json.dumps(reference, indent=2) + "\n", encoding="utf8")


def shell(target: Path, offline: bool) -> Path:
    electron = engines.electron(offline=offline)
    if OS == "macos":
        bundle = target / "AVE.app"
        run(require("ditto"), electron / "Electron.app", bundle)
        info = bundle / "Contents/Info.plist"
        plist = plistlib.loads(info.read_bytes())
        binary = bundle / "Contents/MacOS/Electron"
        binary.rename(binary.with_name("AVE"))
        plist.update(CFBundleExecutable="AVE", CFBundleName="AVE", CFBundleDisplayName="AVE", CFBundleIdentifier="studio.ave.desktop",
                     CFBundleShortVersionString=VERSION, CFBundleVersion=VERSION)
        info.write_bytes(plistlib.dumps(plist))
        resources = bundle / "Contents/Resources"
        for name in ("LICENSE", "LICENSES.chromium.html"):
            if (electron / name).is_file():
                copy(electron / name, resources / name)
    else:
        shutil.copytree(electron, target)
        (target / ("electron" + SUFFIX)).rename(target / ("ave" if OS == "linux" else "AVE.exe"))
        resources = target / "resources"
    (resources / "default_app.asar").unlink(missing_ok=True)
    return resources / "app"


def glibc_minimum(symbols: str) -> str | None:
    versions = re.findall(r"\bGLIBC_(\d+\.\d+(?:\.\d+)?)\b", symbols)
    return max(versions, key=lambda v: tuple(map(int, v.split("."))), default=None)


def debian(tree: Path, target: Path, dest: Path) -> Path:
    arch = {"x86_64": "amd64", "aarch64": "arm64"}[MACHINE]
    control = tree / "DEBIAN"
    control.mkdir(mode=0o755)
    binaries = []
    for path in target.rglob("*"):
        if path.is_symlink():
            continue
        path.chmod(0o755 if path.is_dir() or path.stat().st_mode & 0o111 else 0o644)
        if path.is_file():
            with path.open("rb") as f:
                if f.read(4) == b"\x7fELF":
                    binaries.append(path)
    # dpkg owns the helper as root. No unsandboxed Electron fallback.
    (target / "chrome-sandbox").chmod(0o4755)
    glibc = glibc_minimum(run(require("readelf"), "--version-info", *binaries, output=True))
    if not glibc:
        raise ValueError("Unrecognized Linux binaries")
    # Electron loads X11 input and the graphics backend at runtime. Pixelweave
    # also uses system dynamic libraries (and dlopens libturbojpeg); none of
    # these is claimed as a statically embedded dependency.
    (control / "control").write_text(
        f"Package: ave\nVersion: {VERSION}\nArchitecture: {arch}\nSection: video\nPriority: optional\n"
        "Maintainer: AVE Developers\n"
        f"Depends: libc6 (>= {glibc}), libgtk-3-0 | libgtk-3-0t64, libasound2 | libasound2t64, "
        "libnss3, libgbm1, libxss1, libx11-6, libxkbcommon0, libdrm2, libxrandr2, libxdamage1, "
        "libx11-xcb1, libxcursor1, libxi6, libxkbcommon-x11-0, libvulkan1, libegl1, "
        "mesa-vulkan-drivers | vulkan-icd | libgl1-mesa-dri, "
        "libxcomposite1, libxfixes3, libxcb1, libxext6, libdbus-1-3, libsecret-1-0, libstdc++6, libgcc-s1, "
        "librsvg2-2, libcairo2, libpng16-16t64 | libpng16-16, libjpeg-turbo8 | libjpeg62-turbo, "
        "libturbojpeg0, zlib1g, libxml2-16 | libxml2, libdeflate0, libssl3t64 | libssl3\n"
        "Description: AVE local video editing and review workstation\n")
    desktop = tree / "usr/share/applications"
    desktop.mkdir(parents=True)
    (desktop / "ave.desktop").write_text(
        "[Desktop Entry]\nType=Application\nName=AVE\nComment=Video editing and review\n"
        "Comment[zh_CN]=剪辑和审片工作台\nExec=/opt/ave/ave\nIcon=ave\nTerminal=false\n"
        "Categories=AudioVideo;Video;AudioVideoEditing;\n", encoding="utf-8")
    copy(ROOT / "apps/desktop/assets/ave.svg", tree / "usr/share/icons/hicolor/scalable/apps/ave.svg")
    result = dest / f"ave_{VERSION}_{arch}.deb"
    run(require("dpkg-deb"), "--root-owner-group", "-Zxz", "-z3", "--build", tree, result, timeout=1800)
    return result


def package(offline: bool, keep_staging: Path | None = None) -> Path:
    dist = ROOT / "dist/release"
    dist.mkdir(parents=True, exist_ok=True)
    with ExitStack() as stack:
        if keep_staging is None:
            tmp = Path(stack.enter_context(tempfile.TemporaryDirectory(dir=dist)))
        else:
            tmp = Path(tempfile.mkdtemp(dir=dist))
            stack.callback(shutil.rmtree, tmp, ignore_errors=True)
        tree = tmp / "staging"
        target = tree / "opt/ave" if OS == "linux" else tree / "AVE"
        app = shell(target, offline)
        install(app, offline)
        add_engines(Path(os.environ.get("AVE_ENGINE_DIR", ROOT / ".tools")).resolve(), app / ".tools")
        audit(app)
        base = f"AVE-{VERSION}-{OS}-{MACHINE}"
        if OS == "linux":
            result = debian(tree, target, tmp)
        elif OS == "macos":
            result = tmp / (base + ".dmg")
            # Finder metadata copied from mounted app bundles prevents signing.
            run(require("xattr"), "-cr", target / "AVE.app", timeout=300)
            run(require("codesign"), "--force", "--deep", "--sign", "-", target / "AVE.app", timeout=600)
            run(require("codesign"), "--verify", "--deep", "--strict", target / "AVE.app", timeout=300)
            (target / "Applications").symlink_to("/Applications")
            run(require("hdiutil"), "create", "-volname", "AVE", "-srcfolder", target,
                "-format", "UDZO", result, timeout=1800)
        else:
            result = Path(shutil.make_archive(str(tmp / base), "zip", root_dir=tree, base_dir="AVE"))
        if keep_staging is not None:
            retained = retain_staging(tree, keep_staging)
            print(f"Retained staging tree: {retained}", file=sys.stderr)
        final = dist / result.name
        checksum = digest(result)
        result.replace(final)
        final.with_name(final.name + ".sha256").write_text(checksum + "  " + final.name + "\n", encoding="ascii")
        return final


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--offline", action="store_true", help="use cached npm packages and the local Electron runtime or archive")
    parser.add_argument("--keep-staging", type=Path, help="retain the new installation tree at this unused path for auditing")
    args = parser.parse_args()
    try:
        print(package(args.offline, args.keep_staging))
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
