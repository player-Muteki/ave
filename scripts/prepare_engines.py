#!/usr/bin/env python3
"""Prepare pinned Electron, FFmpeg/ffprobe, Pixelweave and the Linux AVE guard."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tempfile

import bootstrap_references

ROOT = Path(__file__).resolve().parents[1]
REFERENCE_FILE = ROOT / "research/upstream.json"
ENGINES = json.loads((ROOT / "research/engines.json").read_bytes())
AV = ENGINES["ffmpeg"]
PW = ENGINES["pixelweave"]
PW_SOURCE_FILE = ROOT / "third_party/pixelweave/source.json"
OS = {"linux": "linux", "darwin": "macos", "win32": "windows"}.get(sys.platform, sys.platform)
MACHINE = {"amd64": "x86_64", "arm64": "aarch64"}.get(platform.machine().lower(), platform.machine().lower())
SUFFIX = ".exe" if OS == "windows" else ""


def require(command: str) -> str:
    executable = shutil.which(command)
    if not executable:
        raise RuntimeError(f"{command} not found")
    return executable


def run(*args: str | Path, cwd: Path | None = None, timeout: int = 120, output: bool = False,
        env: dict[str, str] | None = None) -> str:
    proc = subprocess.run(list(map(str, args)), cwd=cwd, check=True, timeout=timeout, env=env,
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE if output else None,
                          stderr=subprocess.STDOUT if output else None, text=True, errors="replace")
    return (proc.stdout or "").strip()


def digest(file: Path) -> str:
    with file.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def verify_av(directory: Path) -> None:
    binary = directory / "bin"
    for name in ("ffmpeg", "ffprobe"):
        file = binary / (name + SUFFIX)
        if not file.is_file() or file.is_symlink():
            raise RuntimeError(f"Missing {file}")
        version = run(file, "-version", output=True).splitlines()[0]
        if not re.search(r"^" + name + r" version n?" + re.escape(AV) + r"(?:\s|-|$)", version):
            raise RuntimeError(f"Unexpected {name} version: {version}")
    for command, required in {
        "-encoders": ["libx264", "libx265", "aac", "mjpeg", "rawvideo", "qtrle", "flac", "pcm_s16le", "png", "srt"],
        "-decoders": ["h264", "aac", "hevc", "prores", "rawvideo", "qtrle", "png", "subrip", "webvtt"],
        "-muxers": ["srt"],
        "-demuxers": ["srt", "webvtt"],
        "-filters": ["drawtext", "scale", "select", "tile", "loudnorm", "silencedetect", "fps",
                     "ebur128", "showinfo", "lutrgb", "maskedmerge", "scdet", "settb", "setpts",
                     "sidedata", "metadata", "transpose", "hflip", "vflip"],
    }.items():
        lines = run(binary / ("ffmpeg" + SUFFIX), "-hide_banner", command, output=True).splitlines()
        offered = {line.split()[1] for line in lines if len(line.split()) >= 2}
        if missing := set(required) - offered:
            raise RuntimeError(f"{command} missing: {sorted(missing)}")


PIXELWEAVE_TREE_HASH_ALGORITHM = "SHA-256 over each sorted relative path, NUL, then file bytes"


def pixelweave_tree(root: Path, excluded: frozenset[str] = frozenset()) -> tuple[int, str]:
    """Hash every source input, rejecting links and generated Python files."""
    files: list[tuple[str, Path]] = []
    for path in root.rglob("*"):
        relative = path.relative_to(root).as_posix()
        if path.is_symlink():
            raise RuntimeError(f"Symbolic link in Pixelweave source closure: {path}")
        if not path.is_file() or relative in excluded:
            continue
        if "__pycache__" in path.parts or path.suffix in {".pyc", ".pyo"}:
            raise RuntimeError(f"Generated Python file in Pixelweave source closure: {path}")
        files.append((relative, path))
    tree = hashlib.sha256()
    for relative, path in sorted(files):
        tree.update(relative.encode())
        tree.update(b"\0")
        tree.update(path.read_bytes())
    return len(files), tree.hexdigest()


def pixelweave_source() -> dict:
    source = json.loads(PW_SOURCE_FILE.read_bytes())
    try:
        closure = source["closure"]
        algorithm = PIXELWEAVE_TREE_HASH_ALGORITHM + "; source.json excluded"
        if closure["treeHashAlgorithm"] != algorithm:
            raise RuntimeError("Unsupported Pixelweave source tree hash algorithm")
        count, digest = pixelweave_tree(PW_SOURCE_FILE.parent, frozenset({"source.json"}))
        if count != closure["hashedFiles"]:
            raise RuntimeError(f"Pixelweave source file count differs: {count} != {closure['hashedFiles']}")
        if digest != closure["treeSha256"]:
            raise RuntimeError("Pixelweave source tree hash differs from source.json")
        for dependency in source["dependencies"]:
            if dependency["treeHashAlgorithm"] != PIXELWEAVE_TREE_HASH_ALGORITHM:
                raise RuntimeError(f"Unsupported Pixelweave dependency hash algorithm: {dependency['name']}")
            root = PW_SOURCE_FILE.parent / dependency["path"]
            count, digest = pixelweave_tree(root)
            if count != dependency["files"]:
                raise RuntimeError(f"Pixelweave dependency file count differs for {root}")
            if digest != dependency["treeSha256"]:
                raise RuntimeError(f"Pixelweave dependency tree hash differs for {root}")
    except (KeyError, IndexError, TypeError) as error:
        raise RuntimeError("Invalid Pixelweave source.json integrity metadata") from error
    return source


def pixelweave_notice_candidates(build: dict) -> dict[str, tuple[str, ...]]:
    """Return notices for dependencies this build actually uses on Debian Linux."""
    dependencies = build.get("dependencies", {})
    candidates = {
        "librsvg": ("librsvg2-2",),
        "cairo": ("libcairo2",),
        "libpng": ("libpng16-16t64", "libpng16-16"),
        "zlib": ("zlib1g",),
        "libxml2": ("libxml2-16", "libxml2"),
    }
    jpeg = dependencies.get("jpeg", "none")
    if jpeg != "none":
        candidates["jpeg"] = (("libturbojpeg0", "libjpeg-turbo8", "libjpeg62-turbo")
                              if "turbojpeg" in jpeg else ("libjpeg-turbo8", "libjpeg62-turbo"))
    if dependencies.get("compression") == "libdeflate":
        candidates["libdeflate"] = ("libdeflate0",)
    if dependencies.get("sha256", "").startswith("OpenSSL"):
        candidates["openssl"] = ("libssl3t64", "libssl3")
    return candidates


def copy_pixelweave_notices(directory: Path) -> None:
    if OS != "linux":
        return
    share = directory / "share" / "pixelweave"
    build = json.loads((share / "build-info.json").read_bytes())
    licenses = share / "licenses"
    licenses.mkdir(parents=True, exist_ok=True)
    for name, packages in pixelweave_notice_candidates(build).items():
        for package in packages:
            notice = Path("/usr/share/doc") / package / "copyright"
            if notice.is_file():
                shutil.copy2(notice, licenses / f"{name}.copyright")
                break
        else:
            raise RuntimeError(f"Missing copyright notice for Pixelweave dependency {name}: {packages}")


def verify_pixelweave(directory: Path) -> dict:
    source = pixelweave_source()
    expected = source["packageVersion"]
    if directory.is_symlink():
        raise RuntimeError(f"Refusing symlink for Pixelweave runtime: {directory}")
    binary = directory / "bin" / ("pixelweave" + SUFFIX)
    if not binary.is_file() or binary.is_symlink():
        raise RuntimeError(f"Missing {binary}")
    version = run(binary, "--version", output=True).strip()
    if version != f"pixelweave {expected}":
        raise RuntimeError(f"Unexpected Pixelweave version: {version}; expected pixelweave {expected}")
    help_text = run(binary, "--help", output=True)
    required = ("import", "mask", "show", "edit", "authorize", "convert", "render",
                "observe", "audit", "serve")
    missing = [command for command in required if not re.search(rf"\b{command}\b", help_text)]
    if missing:
        raise RuntimeError(f"Pixelweave help is missing commands: {missing}")
    share = directory / "share" / "pixelweave"
    build_info = json.loads((share / "build-info.json").read_bytes())
    if build_info.get("version") != expected:
        raise RuntimeError("Installed Pixelweave build-info.json has the wrong version")
    notices = pixelweave_notice_candidates(build_info) if OS == "linux" else {}
    required_files = [
        "manifest-direct-edit-0.4.json", "manifest-direct-edit-0.2.json", "build-info.json",
        "LICENSE", "UPSTREAM.md", "source.json", "selfcheck.py", "skill/SKILL.md", "skill/mcp.json",
        "licenses/nlohmann_json-LICENSE.MIT",
        *(f"licenses/{name}.copyright" for name in notices),
    ]
    for name in required_files:
        file = share / name
        if not file.is_file() or file.is_symlink():
            raise RuntimeError(f"Missing Pixelweave runtime file: {file}")
    if json.loads((share / "source.json").read_bytes()) != source:
        raise RuntimeError("Installed Pixelweave source.json differs from the vetted source")
    if OS == "linux":
        with binary.open("rb") as stream:
            elf = stream.read(4) == b"\x7fELF"
        if elf:
            linked = run(require("ldd"), binary, output=True)
            if "not found" in linked:
                raise RuntimeError(f"Pixelweave has unresolved dynamic libraries:\n{linked}")
    env = os.environ.copy()
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    try:
        raw = run(require("python3"), share / "selfcheck.py", cwd=directory,
                  timeout=300, output=True, env=env)
        report = json.loads(raw)
    except subprocess.CalledProcessError as error:
        raise RuntimeError(f"Pixelweave selfcheck failed:\n{error.stdout or ''}") from error
    except json.JSONDecodeError as error:
        raise RuntimeError(f"Pixelweave selfcheck returned invalid JSON: {raw[:500]}") from error
    try:
        if report["status"] != "passed" or report["version"] != expected:
            raise RuntimeError("Pixelweave selfcheck reported the wrong status or version")
        if report["executableSha256"] != digest(binary):
            raise RuntimeError("Pixelweave selfcheck hashed a different executable")
        capabilities = report["capabilities"]
        rpc_methods = set(capabilities["direct-edit/0.4"])
        mcp_tools = set(capabilities["mcpTools"])
        expected_rpc = {"capabilities", "convert", "observe", "edit", "verify", "render", "audit"}
        if rpc_methods != expected_rpc or mcp_tools != expected_rpc - {"capabilities"}:
            raise RuntimeError("Pixelweave selfcheck reported an unexpected tool surface")
        synthetic = report["synthetic"]
        for name in ("convertBands", "observe", "draft", "mcpCommitBundle", "mcpAudit",
                     "mcpNoOverwrite", "recovery"):
            if synthetic[name] != "passed":
                raise RuntimeError(f"Pixelweave selfcheck did not pass: {name}")
        if synthetic["diagnostics"] != 10 or synthetic["jpeg"] not in {"passed", "skipped"}:
            raise RuntimeError("Pixelweave selfcheck reported incomplete diagnostics")
    except (KeyError, TypeError) as error:
        raise RuntimeError("Pixelweave selfcheck report is incomplete") from error
    return report


def build_pixelweave(tools: Path, jobs: int) -> None:
    source = pixelweave_source()
    dest = tools / f"pixelweave-{PW}"
    if dest.exists() or dest.is_symlink():
        raise RuntimeError(f"Refusing to overwrite Pixelweave runtime: {dest}")
    jobs = min(jobs, 2)
    with tempfile.TemporaryDirectory(dir=tools) as tmp:
        build = Path(tmp) / "build"
        prefix = Path(tmp) / "prefix"
        cmake = require("cmake")
        require("ninja")
        run(cmake, "-S", PW_SOURCE_FILE.parent, "-B", build, "-G", "Ninja",
            "-DCMAKE_BUILD_TYPE=Release", f"-DPW_VERSION_SUFFIX={source['build']['versionSuffix']}",
            cwd=ROOT, timeout=300)
        run(cmake, "--build", build, "--parallel", str(jobs), cwd=ROOT, timeout=7200)
        env = os.environ.copy()
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        run(require("ctest"), "--test-dir", build, "--output-on-failure", f"-j{jobs}",
            cwd=ROOT, timeout=7200, env=env)
        run(cmake, "--install", build, "--prefix", prefix, cwd=ROOT, timeout=300)
        copy_pixelweave_notices(prefix)
        verify_pixelweave(prefix)
        prefix.rename(dest)


def build_av(tools: Path, ref: dict, jobs: int) -> None:
    dest = tools / f"ffmpeg-{AV}"
    source = ROOT / ref["path"]
    bootstrap_references.restore(ref)
    configure = source / "configure"
    if not configure.is_file():
        raise RuntimeError("FFmpeg configure is missing")
    with tempfile.TemporaryDirectory(dir=tools) as tmp:
        build = Path(tmp)
        staging = build / "staging"
        prefix = staging / "usr"
        flags = ["--prefix=/usr", "--disable-debug", "--disable-doc", "--disable-ffplay", "--disable-autodetect",
                 "--enable-zlib", "--enable-bzlib", "--enable-lzma", "--enable-iconv", "--enable-gpl",
                 "--enable-libx264", "--enable-libx265", "--enable-libopus", "--enable-libvpx", "--enable-libmp3lame",
                 "--enable-libdav1d", "--enable-libfreetype", "--enable-libharfbuzz", "--extra-version=ave-" + ref["commit"][:12]]
        if OS == "windows":
            # Run in an MSYS2 UCRT64 shell with the mingw codec development packages installed.
            posix = lambda path: run(require("cygpath"), "-u", path, output=True)
            cmd = [require("bash"), posix(configure)]
            install_root = posix(staging)
        else:
            cmd = [configure]
            install_root = str(staging)
        run(*cmd, *flags, cwd=build, timeout=600)
        make = require("make")
        run(make, f"-j{jobs}", cwd=build, timeout=7200)
        run(make, "install", "DESTDIR=" + install_root, cwd=build, timeout=600)
        verify_av(prefix)
        for name in ("COPYING.GPLv2", "COPYING.GPLv3", "LICENSE.md"):
            if (source / name).is_file():
                shutil.copy2(source / name, prefix / name)
        prefix.rename(dest)


def guard(tools: Path, verify: bool) -> None:
    if OS != "linux":
        return
    executable = tools / "ave-guard"
    if executable.is_symlink():
        raise RuntimeError("Refusing symlink for native guard")
    with tempfile.TemporaryDirectory(dir=tools) as tmp:
        if not verify:
            executable = Path(tmp) / "ave-guard"
            run(require("cc"), "-O2", "-Wall", "-Wextra", "-Werror", "-o", executable,
                ROOT / "scripts/helpers/ave_guard.c")
        if not executable.is_file() or not os.access(executable, os.X_OK):
            raise RuntimeError("Missing Linux native guard")
        # Check both success within the workspace and denial outside it.
        with tempfile.TemporaryDirectory(dir=tools) as outside:
            shell = Path(require("sh")).resolve()
            run(executable, tmp, shell.parent, shell, "-c",
                'echo inside > "$1/write" && ! (echo escaped > "$2/deny") 2>/dev/null',
                "guard-test", tmp, outside, timeout=30)
            if (Path(outside) / "deny").exists() or not (Path(tmp) / "write").is_file():
                raise RuntimeError("Native editor write isolation failed")
            media = Path(outside) / "media"
            media.write_text("original\n")
            private = Path(outside) / "private"
            private.write_text("private\n")
            run(executable, "--cli", tmp, shell.parent, media, "--", shell, "-c",
                'read -r value < "$1" && echo "$value" > "$3/snapshot" && '
                '! (echo overwritten > "$1") 2>/dev/null && '
                '! (read -r denied < "$2") 2>/dev/null && '
                '! (echo escaped > "$2") 2>/dev/null',
                "batch-test", media, private, tmp, timeout=30)
            if ((Path(tmp) / "snapshot").read_text() != "original\n" or
                    media.read_text() != "original\n" or private.read_text() != "private\n"):
                raise RuntimeError("Native media read/write isolation failed")
        if not verify:
            os.replace(executable, tools / "ave-guard")
    print("Verified Linux AVE workspace and read-only media isolation", flush=True)


def electron(*, offline: bool = False, verify: bool = False) -> Path:
    """Electron 45 defers the runtime install until the first require('electron')."""
    module = ROOT / "node_modules/electron"
    expected = json.loads((ROOT / "apps/desktop/package.json").read_bytes())["devDependencies"]["electron"]
    if (not (module / "package.json").is_file()
            or json.loads((module / "package.json").read_bytes())["version"] != expected):
        raise RuntimeError("Run npm ci to install the locked Electron package")
    dest = module / "dist"
    binary = {"linux": "electron", "macos": "Electron.app/Contents/MacOS/Electron", "windows": "electron.exe"}[OS]

    def check(directory: Path) -> None:
        version = directory / "version"
        executable = directory / binary
        if (directory.is_symlink() or not version.is_file() or version.is_symlink()
                or version.read_text().strip().removeprefix("v") != expected
                or not executable.is_file() or executable.is_symlink() or not os.access(executable, os.X_OK)):
            raise RuntimeError(f"Missing or damaged Electron {expected} runtime at {directory}")

    if not verify and not dest.exists() and not dest.is_symlink():
        archive = os.environ.get("AVE_ELECTRON_ARCHIVE")
        if archive:
            platform_id = {"linux": "linux", "macos": "darwin", "windows": "win32"}[OS]
            arch = {"x86_64": "x64", "aarch64": "arm64"}[MACHINE]
            name = f"electron-v{expected}-{platform_id}-{arch}.zip"
            checksums = json.loads((module / "checksums.json").read_bytes())
            with tempfile.TemporaryDirectory(dir=module) as tmp:
                local, staged = Path(tmp) / name, Path(tmp) / "dist"
                shutil.copyfile(archive, local)
                if digest(local) != checksums.get(name):
                    raise RuntimeError(f"Electron checksum mismatch for {name}")
                # Use the locked installer's extractor for native permissions
                # and framework links, without any network or shell fallback.
                run(require("node"), "-e", "require('@electron-internal/extract-zip').extract(process.argv[1], "
                    "{dir:process.argv[2]}).catch(e=>{console.error(e.message);process.exitCode=1})",
                    local, staged, cwd=module, timeout=300)
                check(staged)
                marker = Path(tmp) / "path.txt"
                marker.write_text(binary, encoding="utf-8")
                staged.rename(dest)
                marker.replace(module / "path.txt")
        elif offline:
            raise RuntimeError("Electron runtime missing. Run npm run engines -- --only electron "
                               "or supply AVE_ELECTRON_ARCHIVE for an offline install")
        else:
            run(require("node"), module / "install.js", cwd=module, timeout=900)
    check(dest)
    marker = module / "path.txt"
    if not marker.is_file() or marker.is_symlink() or marker.read_text().strip() != binary:
        raise RuntimeError("Invalid Electron executable path. Run npm ci before preparing the runtime")
    print(f"Verified Electron {expected} ({OS}, {MACHINE})", flush=True)
    return dest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verify", action="store_true", help="offline check of existing artifacts")
    parser.add_argument("--only", action="append", choices=["electron", "ffmpeg", "guard", "pixelweave"])
    parser.add_argument("--jobs", type=int, default=min(2, os.cpu_count() or 1))
    args = parser.parse_args()
    if args.jobs < 1:
        parser.error("--jobs must be positive")
    tools = Path(os.environ.get("AVE_ENGINE_DIR", ROOT / ".tools")).resolve()
    if not args.verify:
        tools.mkdir(parents=True, exist_ok=True)
    if not tools.is_dir():
        raise RuntimeError(f"Missing engine directory: {tools}")
    refs = {r["path"]: r for r in json.loads(REFERENCE_FILE.read_bytes())["references"]}
    ref = refs["references/ffmpeg-upstream"]
    if ref["tag"] != "n" + AV:
        raise RuntimeError("FFmpeg version differs from upstream lock")
    only = args.only or ["electron", "ffmpeg", "guard", "pixelweave"]
    for part in dict.fromkeys(only):
        if part == "electron":
            electron(verify=args.verify)
        elif part == "guard":
            guard(tools, args.verify)
        elif part == "pixelweave":
            dest = tools / f"pixelweave-{PW}"
            built = False
            if not (args.verify or dest.exists() or dest.is_symlink()):
                build_pixelweave(tools, args.jobs)
                built = True
            if not built:
                verify_pixelweave(dest)
            source = json.loads(PW_SOURCE_FILE.read_bytes())
            print(f"Verified Pixelweave {source['packageVersion']}, commands and runtime files", flush=True)
        else:
            dest = tools / f"ffmpeg-{AV}"
            if not (args.verify or dest.exists() or dest.is_symlink()):
                build_av(tools, ref, args.jobs)
            verify_av(dest)
            print(f"Verified FFmpeg and ffprobe {AV}, codecs and filters", flush=True)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
