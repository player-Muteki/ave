"""Check native media-tool installation integrity without fetching releases."""
from pathlib import Path
import json
import tempfile
import unittest
from unittest.mock import patch
import prepare_engines as engines


class EngineTest(unittest.TestCase):
    def test_version_lock_contains_only_pinned_native_engines(self) -> None:
        refs = {r["path"]: r for r in json.loads(engines.REFERENCE_FILE.read_bytes())["references"]}
        lock = json.loads((engines.ROOT / "research/engines.json").read_bytes())
        self.assertEqual(lock, {"ffmpeg": engines.AV, "pixelweave": engines.PW})
        self.assertEqual("n" + engines.AV, refs["references/ffmpeg-upstream"]["tag"])
        source = json.loads(engines.PW_SOURCE_FILE.read_bytes())
        self.assertEqual(source["packageVersion"], engines.PW)
        self.assertEqual(source["upstream"]["version"], engines.PW.split("-ave.", 1)[0])
        self.assertRegex(engines.PW, r"-ave\.\d+$")
        self.assertNotIn("filmcraft", refs)

    def test_guard_is_built_from_the_ave_source(self) -> None:
        source = (engines.ROOT / "scripts/prepare_engines.py").read_text()
        self.assertIn("scripts/helpers/ave_guard.c", source)
        self.assertTrue((engines.ROOT / "scripts/helpers/ave_guard.c").is_file())
        self.assertNotIn("filmcraft", source.lower())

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


if __name__ == "__main__":
    unittest.main()
