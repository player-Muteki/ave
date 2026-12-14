"""Check installation integrity without fetching release archives."""
from pathlib import Path
import json
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile
import prepare_engines as engines


class EngineTest(unittest.TestCase):
    def test_version_lock(self) -> None:
        refs = {r["path"]: r for r in json.loads(engines.REFERENCE_FILE.read_bytes())["references"]}
        self.assertEqual("v" + engines.FC, refs["filmcraft"]["tag"])
        self.assertEqual("n" + engines.AV, refs["references/ffmpeg-upstream"]["tag"])
        for os_name in ("linux", "windows", "macos"):
            for machine in ("x86_64", "aarch64"):
                packages = engines.archives(os_name, machine)
                self.assertGreaterEqual(len(packages), 1)
                for package in packages:
                    self.assertIn(engines.FC, package)
                    self.assertRegex(engines.ASSETS[package]["sha256"], r"^[a-f0-9]{64}$")
                    self.assertGreater(engines.ASSETS[package]["bytes"], 10_000_000)

    def test_electron_offline_preflight_never_falls_back_to_download(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            module = root / "node_modules/electron"
            module.mkdir(parents=True)
            (module / "package.json").write_text('{"version":"45.7.0"}')
            (module / "checksums.json").write_text('{"electron-v45.7.0-linux-x64.zip":"bad"}')
            (root / "apps/desktop").mkdir(parents=True)
            (root / "apps/desktop/package.json").write_text('{"devDependencies":{"electron":"45.7.0"}}')
            with patch.object(engines, "ROOT", root), patch.object(engines, "run") as run:
                with patch.dict(engines.os.environ, {"AVE_ELECTRON_ARCHIVE": ""}):
                    with self.assertRaisesRegex(RuntimeError, "Electron"):
                        engines.electron(offline=True)
                archive = root / "wrong.zip"
                archive.write_bytes(b"truncated")
                with patch.dict(engines.os.environ, {"AVE_ELECTRON_ARCHIVE": str(archive)}):
                    with self.assertRaisesRegex(RuntimeError, "checksum"):
                        engines.electron(offline=True)
                self.assertFalse((module / "dist").exists())
                run.assert_not_called()

    def test_bad_zip_never_escapes_staging(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with ZipFile(root / "bad.zip", "w") as archive:
                archive.writestr("../out", b"do not write this")
            with self.assertRaises(ValueError):
                engines.extract(root / "bad.zip", root / "staging")
            self.assertFalse((root / "out").exists())

    def test_offline_asset_digest_and_unrelated_file_preservation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            name = engines.WEB
            path = folder / name
            path.write_bytes(b"user owned")
            with self.assertRaises(RuntimeError):
                engines.artifact(name, folder, True)
            self.assertEqual(path.read_bytes(), b"user owned")
            self.assertFalse(engines.same_bytes(path, path.with_name("missing")))


if __name__ == "__main__":
    unittest.main()
