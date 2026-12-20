"""Exercise a staged install without relying on the source or build tree."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


def test_install(cmake, build, config):
    with tempfile.TemporaryDirectory(prefix="pw-install-") as tmp:
        root = Path(tmp)
        prefix = root / "local 安装"
        args = [cmake, "--install", build, "--prefix", prefix]
        if config:
            args.extend(["--config", config])
        subprocess.run(args, check=True, timeout=45)
        share = prefix / "share/pixelweave"
        check = [sys.executable, share / "selfcheck.py"]
        p = subprocess.run([*check, "--example", "exercise"], cwd=root,
                           stdout=subprocess.PIPE, check=True, timeout=90)
        report = json.loads(p.stdout)
        assert report["status"] == "passed" and report["synthetic"]["recovery"] == "passed"
        installed = json.loads((share / "build-info.json").read_text())
        assert report["version"] == installed["version"]
        assert report["synthetic"]["directEdit"] == "passed"
        assert report["synthetic"]["vectorEdit"] == report["synthetic"]["retry"] == "passed"
        exe = Path(report["executable"])
        assert exe.is_file() and exe.parent == (prefix / "bin").resolve()
        assert report["dependencies"]["sha256"].startswith(("OpenSSL ", "GLib"))
        assert (root / "exercise/vector_clean.svg").is_file()
        shadow = root / "other"
        shadow.mkdir()
        shutil.copy2(exe, shadow / exe.name)
        for directory, matches in [(shadow, False), (exe.parent, True)]:
            env = dict(os.environ, PATH=str(directory) + os.pathsep + os.environ.get("PATH", ""))
            probe = json.loads(subprocess.check_output(check, cwd=root, env=env, timeout=60))
            assert probe["pathMatches"] is matches
            assert Path(probe["pathExecutable"]) == (directory / exe.name).resolve()
        assert len(report["capabilities"]) == 4 and all(report["dependencies"].values())
        assert (share / "docs/projects.md").is_file()
        assert (share / "docs/offline.md").is_file()
        assert (prefix / "share/bash-completion/completions/pixelweave").is_file()
        run = root / "exercise"
        subprocess.run([sys.executable, share / "proof.py", "review.html", "--report", "Synthetic",
                        "exercise/choices", "--request", "exercise/repair.json"],
                       cwd=root, check=True, timeout=20)
        assert "data:image/png;base64," in (root / "review.html").read_text(encoding="utf-8")
        subprocess.run([sys.executable, share / "proof.py", "summary.html", "--public",
                        "--report", "Synthetic", "."], cwd=run, check=True, timeout=20)
        summary = (run / "summary.html").read_text(encoding="utf-8")
        original = json.loads((run / "report.json").read_bytes())
        assert original["manifestSha256"] in summary and original["revision"] not in summary
        for name in ("studio-v0.1.json", "report-v0.2-draft.1.json", "rpc-v0.2-draft.2.json",
                     "direct-edit-request-0.1-draft.1.json", "proof.html"):
            path = share / name
            saved = path.read_bytes()
            path.write_bytes(saved + b" ")
            fail = subprocess.run(check, cwd=root, capture_output=True, timeout=30)
            assert fail.returncode == 1 and name in json.loads(fail.stderr)["message"], fail
            path.write_bytes(saved)


if __name__ == "__main__":
    test_install(*sys.argv[1:])
