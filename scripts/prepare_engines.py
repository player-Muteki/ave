#!/usr/bin/env python3
"""Prepare the pinned Electron, FilmCraft, WASM, FFmpeg/ffprobe and Linux guard."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import platform
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
from zipfile import ZipFile

import bootstrap_references

ROOT = Path(__file__).resolve().parents[1]
REFERENCE_FILE = ROOT / "research/upstream.json"
LOCK = json.loads((ROOT / "research/engines.json").read_bytes())
FC, AV, ASSETS = LOCK["filmcraft"], LOCK["ffmpeg"], LOCK["assets"]
WEB = f"filmcraft-web-{FC}.zip"
OS = {"linux": "linux", "darwin": "macos", "win32": "windows"}.get(sys.platform, sys.platform)
MACHINE = {"amd64": "x86_64", "arm64": "aarch64"}.get(platform.machine().lower(), platform.machine().lower())
SUFFIX = ".exe" if OS == "windows" else ""


def archives(system: str, machine: str) -> list[str]:
    if machine not in {"x86_64", "aarch64"}:
        raise ValueError(f"Unsupported architecture: {machine}")
    if system == "linux":
        return [f"filmcraft-{FC}-linux-{machine}.tar.gz"]
    if system == "windows":
        arch = "x64" if machine == "x86_64" else "arm64"
        return [f"filmcraft-{FC}-windows-{arch}-portable.zip"]
    if system == "macos":
        return [f"filmcraft-cli-{FC}-macos-universal.zip", f"filmcraft-{FC}-macos-universal.dmg"]
    raise ValueError(f"Unsupported platform: {system}")


def require(command: str) -> str:
    executable = shutil.which(command)
    if not executable:
        raise RuntimeError(f"{command} not found")
    return executable


def run(*args: str | Path, cwd: Path | None = None, timeout: int = 120, output: bool = False) -> str:
    proc = subprocess.run(list(map(str, args)), cwd=cwd, check=True, timeout=timeout,
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE if output else None,
                          stderr=subprocess.STDOUT if output else None, text=True, errors="replace")
    return (proc.stdout or "").strip()


def digest(file: Path) -> str:
    with file.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def same_bytes(a: Path, b: Path) -> bool:
    return (all(f.is_file() and not f.is_symlink() for f in (a, b))
            and a.stat().st_size == b.stat().st_size and digest(a) == digest(b))


def artifact(name: str, dest: Path, verify: bool) -> Path:
    meta = ASSETS[name]
    target = dest / name

    def matches(file: Path) -> bool:
        return (file.is_file() and not file.is_symlink() and file.stat().st_size == meta["bytes"]
                and digest(file) == meta["sha256"])

    if not matches(target):
        if verify or target.exists() or target.is_symlink():
            raise RuntimeError(f"Missing or damaged archive, leaving it untouched: {target}")
        url = f"https://github.com/storytold/filmcraft/releases/download/v{FC}/{name}"
        with tempfile.TemporaryDirectory(dir=dest) as tmp:
            part = Path(tmp) / name
            run(require("curl"), "--proto", "=https", "--proto-redir", "=https", "-fsSL",
                "--connect-timeout", "45", "--retry", "4", "--retry-all-errors",
                "--max-time", "900", "--max-filesize", str(meta["bytes"]), "-o", part, url, timeout=4800)
            if not matches(part):
                raise RuntimeError(f"Release checksum mismatch for {name}")
            part.rename(target)
    return target


def extract(archive: Path, dest: Path) -> None:
    dest.mkdir(parents=True, exist_ok=True)
    if archive.name.endswith(".zip"):
        with ZipFile(archive) as bundle:
            for info in bundle.infolist():
                file = PurePosixPath(info.filename)
                if (file.is_absolute() or ".." in file.parts or "\\" in info.filename or ":" in info.filename
                        or stat.S_ISLNK(info.external_attr >> 16)):
                    raise ValueError(f"Unsafe archive entry: {file}")
                item = Path(bundle.extract(info, dest))
                if not item.is_dir() and info.external_attr >> 16 & 0o111:
                    item.chmod(0o755)
    else:
        with tarfile.open(archive, "r:gz") as bundle:
            for member in bundle.getmembers():
                if not (member.isdir() or member.isfile()):
                    raise ValueError(f"Unsafe archive link or device: {member.name}")
            bundle.extractall(dest, filter="data")


def find_one(folder: Path, filename: str) -> Path:
    items = [p for p in folder.rglob(filename) if p.is_file() and not p.is_symlink()]
    if len(items) != 1:
        raise RuntimeError(f"Expected one {filename} in {folder}")
    return items[0]


def publish(staging: Path, dest: Path, verify: bool) -> None:
    if not verify and not (dest.exists() or dest.is_symlink()):
        staging.rename(dest)
        return
    if not dest.is_dir() or dest.is_symlink():
        raise RuntimeError(f"Missing engine directory: {dest}")
    for file in staging.rglob("*"):
        if file.is_file():
            expected = dest / file.relative_to(staging)
            if not expected.resolve().is_relative_to(dest) or not same_bytes(file, expected):
                raise RuntimeError(f"Installed file differs from release: {expected}")


def unpack_filmcraft(tools: Path, verify: bool, web: bool, *, cli_only: bool = False) -> None:
    names = [WEB] if web else archives(OS, MACHINE)
    if cli_only and OS == "macos":
        names = names[:1]
    packages = [artifact(name, tools, verify) for name in names]
    target = f"filmcraft-web-{FC}" if web else f"filmcraft-{FC}-{OS}-{MACHINE}"
    with tempfile.TemporaryDirectory(dir=tools) as tmp:
        root = Path(tmp)
        extract(packages[0], root / "unpack")
        if web or OS == "linux":
            tree = root / "unpack" / target
        else:
            tree = root / "stage"
            binary = tree / "bin"
            binary.mkdir(parents=True)
            for file in ("filmcraft-cli" + SUFFIX, "filmcraft" + SUFFIX) if OS == "windows" and not cli_only else ("filmcraft-cli" + SUFFIX,):
                shutil.copy2(find_one(root / "unpack", file), binary / file)
                (binary / file).chmod(0o755)
            for pattern in ("LICENSE*", "NOTICE*", "OFL*", "*.dll"):
                for item in (root / "unpack").rglob(pattern):
                    if item.is_file():
                        shutil.copy2(item, binary / item.name)
            if OS == "macos" and not cli_only:
                image = require("hdiutil")
                mount = root / "mounted"
                run(image, "attach", "-readonly", "-nobrowse", "-mountpoint", mount, packages[1])
                try:
                    run(require("ditto"), mount / "FilmCraft.app", tree / "FilmCraft.app")
                finally:
                    run(image, "detach", mount)
        publish(tree, tools / target, verify)
    if not web:
        version = run(tools / target / "bin" / ("filmcraft-cli" + SUFFIX), "--version", output=True)
        if version != f"filmcraft-cli {FC}":
            raise RuntimeError(f"Unexpected FilmCraft build: {version}")
    print(f"Verified {target} against the release digest", flush=True)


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
        "-filters": ["scale", "select", "tile", "loudnorm", "silencedetect", "fps",
                     "ebur128", "showinfo", "lutrgb", "maskedmerge", "scdet", "settb", "setpts",
                     "sidedata", "metadata", "transpose", "hflip", "vflip"],
    }.items():
        lines = run(binary / ("ffmpeg" + SUFFIX), "-hide_banner", command, output=True).splitlines()
        offered = {line.split()[1] for line in lines if len(line.split()) >= 2}
        if missing := set(required) - offered:
            raise RuntimeError(f"{command} missing: {sorted(missing)}")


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
                 "--enable-libdav1d", "--extra-version=ave-" + ref["commit"][:12]]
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
                ROOT / "scripts/helpers/filmcraft_guard.c")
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
                raise RuntimeError("FilmCraft CLI read/write isolation failed")
        if not verify:
            os.replace(executable, tools / "ave-guard")
    print("Verified Linux FilmCraft native and CLI isolation", flush=True)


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
    parser.add_argument("--only", action="append", choices=["electron", "filmcraft", "web", "ffmpeg", "guard"])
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
    if refs["filmcraft"]["tag"] != "v" + FC or ref["tag"] != "n" + AV:
        raise RuntimeError("Engine versions differ from upstream lock")
    only = args.only or ["electron", "filmcraft", "ffmpeg", "guard"]
    for part in dict.fromkeys(only):
        if part == "electron":
            electron(verify=args.verify)
        elif part in ("web", "filmcraft"):
            unpack_filmcraft(tools, args.verify, part == "web")
        elif part == "guard":
            guard(tools, args.verify)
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
