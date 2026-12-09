"""Build a native installer on its target OS from the compiled workspace and media runtime."""
import argparse
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]


def stage_planner_dependencies(payload):
    npm = shutil.which("npm")
    if not npm:
        raise RuntimeError("npm is required to resolve packaged planner dependencies")
    installed = subprocess.check_output(
        [npm, "ls", "--workspace", "@ave/planner-worker", "--all", "--omit=dev", "--parseable"],
        cwd=ROOT,
        text=True,
    )
    for entry in installed.splitlines():
        source = Path(entry)
        relative = source.relative_to(ROOT)
        if not relative.parts or relative.parts[0] != "node_modules":
            continue
        if relative.parts[1] == "@ave":
            continue  # Workspace packages are staged from their compiled output.
        shutil.copytree(source, payload / relative, dirs_exist_ok=True,
                        ignore=shutil.ignore_patterns("node_modules"))


def stage(payload):
    editor = ROOT / "apps/desktop/dist/manual-editor"
    for resource in ("index.html", "ave-host.js", "filmcraft_web_bg.wasm", "NOTICE", "LICENSE-MIT", "LICENSE-APACHE"):
        if not (editor / resource).is_file():
            raise RuntimeError("缺少桌面手动剪辑资源，请先运行 release/desktop/native/build-manual-editor.sh")

    modules = payload / "node_modules"
    modules.mkdir(parents=True)
    shutil.copy2(ROOT / "package.json", payload)
    for group in ("apps", "services", "packages", "storage"):
        for manifest in (ROOT / group).glob("*/package.json"):
            source = manifest.parent
            if source.name == "mobile":
                continue
            dest = payload / source.relative_to(ROOT)
            dist = source / "dist"
            if not dist.is_dir():
                raise RuntimeError(f"Missing compiled workspace {dist}")
            shutil.copytree(dist, dest / "dist")
            shutil.copy2(manifest, dest)
            if group not in ("services", "apps") or source.name == "planner-worker":
                name = json.loads(manifest.read_bytes())["name"]
                shutil.copytree(dest, modules / name)
    worker = payload / "services/media-worker"
    worker.mkdir(exist_ok=True)
    for pattern in ("*.py", "*.json"):
        for source in (ROOT / "services/media-worker").glob(pattern):
            shutil.copy2(source, worker)
    for package in ("ws", "zod"):
        shutil.copytree(ROOT / "node_modules" / package, modules / package)
    stage_planner_dependencies(payload)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--media", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--builder", default="electron-builder")
    parser.add_argument("--headless-dmg", action="store_true", help="Create a macOS DMG without mounting a writable disk image")
    parser.add_argument("--builder-cli", type=Path)
    parser.add_argument("--electron-dist", type=Path)
    args = parser.parse_args()
    suffix = ".exe" if os.name == "nt" else ""
    media = args.media.resolve()
    for file in ("bin/ffmpeg" + suffix, "bin/ffprobe" + suffix, "python/python.exe" if suffix else "python/bin/python3"):
        if not (media / file).is_file():
            parser.error(f"Missing bundled runtime {media / file}")
    with tempfile.TemporaryDirectory(prefix="ave-native-") as temporary:
        work = Path(temporary)
        entry = work / "entry"
        entry.mkdir()
        payload = work / "payload"
        stage(payload)
        sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
        (payload / "SOURCE_SHA").write_text(sha + "\n")
        shutil.copy2(HERE / "main.mjs", entry)
        (entry / "package.json").write_text(json.dumps({"name":"ave","productName":"AVE","version":"0.1.0","main":"main.mjs","author":"AVE contributors","description":"AVE desktop video editor"}))
        config = {"appId":"io.github.player-muteki.ave","productName":"AVE","electronVersion":"44.2.0",
                  "directories":{"output":str(args.output.resolve())},"files":["main.mjs","package.json"],
                  "npmRebuild":False, "afterPack":str(HERE / "resources.cjs"),
                  "mac":{"target":"dmg","identity":"-","extendInfo":{"AVESourceCommit":sha}},
                  "win":{"target":"nsis"},"linux":{"target":"AppImage","category":"Video"}}
        if args.electron_dist:
            config["electronDist"] = str(args.electron_dist.resolve())
        config_path = work / "builder.json"
        config_path.write_text(json.dumps(config))
        builder = ["node", str(args.builder_cli.resolve())] if args.builder_cli else [args.builder]
        command = [*builder, "--projectDir", str(entry), "--config", str(config_path), "--publish", "never"]
        command.append("--arm64" if platform.machine().lower() in ("arm64","aarch64") else "--x64")
        if args.headless_dmg:
            if platform.system() != "Darwin":
                parser.error("--headless-dmg requires macOS")
            command.append("--dir")
        subprocess.run(command, check=True, env={**os.environ, "AVE_PACKAGE_PAYLOAD":str(payload),"AVE_PACKAGE_MEDIA":str(media)})
        if args.headless_dmg:
            folder = "mac-arm64" if platform.machine() == "arm64" else "mac"
            app = args.output.resolve() / folder / "AVE.app"
            image_root = work / "disk"
            image_root.mkdir()
            subprocess.run(["ditto", str(app), str(image_root / "AVE.app")], check=True)
            (image_root / "Applications").symlink_to("/Applications")
            final = args.output.resolve() / f"AVE-{sha[:8]}-{platform.machine()}.dmg"
            subprocess.run(
                ["hdiutil", "create", "-fs", "APFS", "-volname", "AVE", "-format", "UDZO",
                 "-srcfolder", str(image_root), str(final)],
                check=True,
            )
            subprocess.run(["hdiutil","verify",str(final)],check=True)



if __name__ == "__main__":
    main()
