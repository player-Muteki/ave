"""Copy the runtime dependencies of the two pinned FFmpeg executables."""
from __future__ import annotations

import os
from pathlib import Path
import re
import shutil
import subprocess

from prepare_engines import require, run


def debian_licenses(library: Path, dest: Path) -> None:
    # Keep the distro notices for each codec DSO next to its copy.
    query = require("dpkg-query")
    try:
        entry = run(query, "-S", library.resolve(), output=True).splitlines()[0]
    except subprocess.CalledProcessError:
        # Some usr-merged distributions still record /lib in the dpkg database.
        entry = run(query, "-S", "/" + str(library.resolve()).removeprefix("/usr/"), output=True).splitlines()[0]
    package = entry.split(":", 1)[0]
    notice = Path("/usr/share/doc") / package / "copyright"
    dest.mkdir(exist_ok=True)
    shutil.copy2(notice, dest / (package + ".copyright"))


def linux_av(folder: Path) -> None:
    libs = folder / "lib"
    libs.mkdir()
    (folder / "libexec").mkdir()
    for binary in (folder / "bin").iterdir():
        needed = run(require("ldd"), binary, output=True)
        if "not found" in needed:
            raise RuntimeError(f"Missing shared libraries for {binary.name}")
        for name, path in re.findall(r"^\s*(\S+) => (/\S+) \(", needed, re.M):
            if re.fullmatch(r"lib(c|m|dl|rt|pthread|resolv|util)\.so\.\d+", name):
                continue
            if (libs / name).exists():
                continue
            shutil.copy2(path, libs / name)
            debian_licenses(Path(path), folder / "licenses")
        binary.rename(folder / "libexec" / binary.name)
        # The codecs are private to FFmpeg, never added to the GUI or worker environment.
        binary.write_text('#!/bin/sh\nroot=${0%/*}/..\nexport LD_LIBRARY_PATH="$root/lib"\n'
                          'exec "$root/libexec/' + binary.name + '" "$@"\n')
        binary.chmod(0o755)


def mac_av(folder: Path) -> None:
    libs = folder / "lib"
    libs.mkdir()
    queue = list((folder / "bin").iterdir())
    sources: dict[str, Path] = {}
    for binary in queue:
        paths = run(require("otool"), "-L", binary, output=True).splitlines()[1:]
        for entry in paths:
            path = entry.strip().split(" (compatibility")[0]
            if path.startswith(("/usr/lib/", "/System/Library/")):
                continue
            source = Path(path)
            name = source.name
            if name == binary.name and binary.parent == libs:
                continue
            if path.startswith(("@loader_path/", "@rpath/")) and binary.parent == libs:
                source = sources[binary.name].parent / path.split("/", 1)[1]
            if not source.is_absolute() or not source.is_file():
                raise ValueError(f"Unresolved dependency of {binary.name}: {path}")
            if name not in sources:
                sources[name] = source.resolve()
                shutil.copy2(source, libs / name)
                (libs / name).chmod(0o755)
                queue.append(libs / name)
            elif sources[name] != source.resolve():
                raise ValueError(f"Conflicting dependency {name}")
            run(require("install_name_tool"), "-change", path, "@loader_path/../lib/" + name, binary)
        if binary.parent == libs:
            run(require("install_name_tool"), "-id", "@loader_path/" + binary.name, binary)
        run(require("codesign"), "--force", "--sign", "-", binary)


def windows_av(folder: Path) -> None:
    # Only bundle non-system DLLs from the UCRT64 toolchain.
    binary_dir = folder / "bin"
    toolchain = Path(require("gcc")).resolve().parent
    system = Path(os.environ["SystemRoot"]) / "System32"
    queue = list(binary_dir.glob("*.exe"))
    for binary in queue:
        info = run(require("objdump"), "-p", binary, output=True)
        for name in re.findall(r"DLL Name:\s+(\S+)", info):
            if (binary_dir / name).exists() or name.lower().startswith(("api-ms-win-", "ext-ms-win-")):
                continue
            if (toolchain / name).is_file():
                shutil.copy2(toolchain / name, binary_dir / name)
                queue.append(binary_dir / name)
            elif not (system / name).is_file():
                raise RuntimeError(f"Missing Windows runtime DLL {name}")
