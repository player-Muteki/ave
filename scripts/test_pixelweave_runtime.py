from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
PREPARE = ROOT / "scripts" / "prepare_engines.py"
sys.path.insert(0, str(ROOT / "scripts"))
import prepare_engines as engines


def install_fake_runtime(tools: Path, version: str = "0.4.1-ave.1") -> Path:
    dest = tools / f"pixelweave-{engines.PW}"
    binary = dest / "bin" / "pixelweave"
    binary.parent.mkdir(parents=True)
    binary.write_text(
        "#!/bin/sh\n"
        "case \"$1\" in\n"
        f"  --version) echo 'pixelweave {version}' ;;\n"
        "  --help) echo 'import mask show edit authorize convert render observe verify audit serve' ;;\n"
        "esac\n",
        encoding="utf8",
    )
    binary.chmod(0o755)
    share = dest / "share" / "pixelweave"
    (share / "skill").mkdir(parents=True)
    (share / "licenses").mkdir()
    for name in ("manifest-direct-edit-0.4.json", "manifest-direct-edit-0.2.json", "LICENSE", "UPSTREAM.md"):
        (share / name).write_text("{}\n", encoding="utf8")
    (share / "build-info.json").write_text(json.dumps({
        "version": version,
        "dependencies": {"jpeg": "none", "compression": "zlib", "sha256": "GLib"},
    }) + "\n", encoding="utf8")
    (share / "source.json").write_text((ROOT / "third_party/pixelweave/source.json").read_text(encoding="utf8"), encoding="utf8")
    report = {
        "status": "passed",
        "version": version,
        "executableSha256": hashlib.sha256(binary.read_bytes()).hexdigest(),
        "capabilities": {
            "direct-edit/0.4": ["capabilities", "convert", "observe", "edit", "verify", "render", "audit"],
            "mcpTools": ["audit", "convert", "edit", "observe", "render", "verify"],
        },
        "synthetic": {
            "convertBands": "passed", "jpeg": "skipped", "observe": "passed", "draft": "passed",
            "diagnostics": 10, "mcpCommitBundle": "passed", "mcpAudit": "passed",
            "mcpNoOverwrite": "passed", "recovery": "passed",
        },
    }
    (share / "selfcheck.py").write_text(f"print({json.dumps(json.dumps(report))})\n", encoding="utf8")
    (share / "skill" / "SKILL.md").write_text("# Pixelweave\n", encoding="utf8")
    (share / "skill" / "mcp.json").write_text("{}\n", encoding="utf8")
    (share / "licenses" / "nlohmann_json-LICENSE.MIT").write_text("MIT\n", encoding="utf8")
    for name in ("librsvg", "cairo", "libpng", "jpeg", "zlib", "libxml2", "libdeflate", "openssl"):
        (share / "licenses" / f"{name}.copyright").write_text("copyright\n", encoding="utf8")
    return dest


def verify(tools: Path) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["AVE_ENGINE_DIR"] = str(tools)
    return subprocess.run(
        [sys.executable, str(PREPARE), "--only", "pixelweave", "--verify"],
        cwd=ROOT,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        timeout=30,
        check=False,
    )


class PixelweavePrepareTests(unittest.TestCase):
    def test_verify_accepts_complete_pinned_private_runtime(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            dest = install_fake_runtime(Path(tmp))
            self.assertEqual(dest.name, f"pixelweave-{engines.PW}")
            self.assertIn("-ave.", dest.name)
            result = verify(Path(tmp))
            self.assertEqual(result.returncode, 0, result.stdout)
            self.assertIn("0.4.1-ave.1", result.stdout)

    def test_verify_rejects_wrong_private_version(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            install_fake_runtime(Path(tmp), "0.4.1-ave.2")
            result = verify(Path(tmp))
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Unexpected Pixelweave version", result.stdout)

    def test_verify_rejects_missing_notice_and_tampered_provenance(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            dest = install_fake_runtime(root)
            notice = dest / "share/pixelweave/licenses/librsvg.copyright"
            if engines.OS == "linux":
                notice.unlink()
                result = verify(root)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Missing Pixelweave runtime file", result.stdout)
                notice.write_text("copyright\n", encoding="utf8")
            (dest / "share/pixelweave/source.json").write_text("{}\n", encoding="utf8")
            result = verify(root)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("source.json differs", result.stdout)

    def test_verify_propagates_selfcheck_failure(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            dest = install_fake_runtime(root)
            (dest / "share/pixelweave/selfcheck.py").write_text("raise SystemExit(1)\n", encoding="utf8")
            result = verify(root)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Pixelweave selfcheck failed", result.stdout)

    @unittest.skipIf(os.name == "nt", "requires POSIX symlinks")
    def test_verify_rejects_symlinked_binary(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            dest = install_fake_runtime(root)
            binary = dest / "bin/pixelweave"
            real = dest / "bin/real-pixelweave"
            binary.rename(real)
            binary.symlink_to(real.name)
            result = verify(root)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Missing", result.stdout)

    def test_main_source_tree_hash_detects_tampering(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source_file = root / "source.json"
            payload = root / "input.txt"
            payload.write_text("vetted\n", encoding="utf8")
            count, tree_hash = engines.pixelweave_tree(root, frozenset({"source.json"}))
            source_file.write_text(json.dumps({
                "closure": {
                    "hashedFiles": count,
                    "treeSha256": tree_hash,
                    "treeHashAlgorithm": engines.PIXELWEAVE_TREE_HASH_ALGORITHM + "; source.json excluded",
                },
                "dependencies": [],
            }), encoding="utf8")
            with patch.object(engines, "PW_SOURCE_FILE", source_file):
                self.assertEqual(engines.pixelweave_source()["closure"]["hashedFiles"], 1)
                payload.write_text("tampered\n", encoding="utf8")
                with self.assertRaisesRegex(RuntimeError, "source tree hash differs"):
                    engines.pixelweave_source()


if __name__ == "__main__":
    unittest.main()
