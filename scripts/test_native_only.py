from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import check_native_only as gate


class NativeOnlyGateTests(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory()
        self.root = Path(self.scratch.name)

    def tearDown(self):
        self.scratch.cleanup()

    def write(self, name: str, content: str = "") -> Path:
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf8")
        return path

    def test_empty_native_tree_passes(self):
        self.write("services/daemon/src/studio.ts", "export class Studio {}\n")
        self.write("research/engines.json", '{"ffmpeg":"9.1"}\n')
        self.assertEqual(gate.check(self.root), [])

    def test_documentation_and_rejection_tests_may_name_the_old_format(self):
        self.write("README.md", "FilmCraft and .fcproj are no longer supported.\n")
        self.write("services/daemon/test/legacy-rejection.test.ts", '"native.migration.execute"; ".fcproj"; FilmCraft\n')
        self.write("scripts/test_legacy_rejection.py", "FILMCRAFT = '.fcproj'\n")
        self.write("scripts/desktop-smoke.mjs", 'const old = "FilmCraft .fcproj";\n')
        self.write("scripts/update_division.py", "EXCLUDED_ROOTS = ('filmcraft/',)\n")
        self.assertEqual(gate.check(self.root), [])

    def test_root_reference_exclusion_does_not_hide_daemon_pi(self):
        self.write("pi/package.json", '{"name":"filmcraft-reference"}\n')
        self.assertEqual(gate.check(self.root), [])
        self.write("services/daemon/src/pi/package.json", '{"name":"filmcraft"}\n')
        self.assertTrue(any("services/daemon/src/pi/package.json" in error for error in gate.check(self.root)))

    def test_production_brand_format_and_legacy_rpc_are_rejected(self):
        cases = {
            "services/daemon/src/studio.ts": 'import { FilmCraft } from "./filmcraft.js";\n',
            "services/daemon/src/loader.ts": 'import { parse } from "./document.js";\n',
            "services/daemon/src/native/isolated.ts": 'import { run } from "../process.js";\n',
            "services/daemon/src/pi/assistant.ts": 'import { repository } from "../process.js";\n',
            "apps/web/src/App.tsx": 'const legacy = "project.fcproj";\n',
            "packages/contracts/src/native-rpc.ts": '"native.migration.execute";\n',
            "packages/client-sdk/src/native.ts": '"project.run";\n',
        }
        for name, content in cases.items():
            with self.subTest(name=name):
                with tempfile.TemporaryDirectory() as scratch:
                    root = Path(scratch)
                    path = root / name
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_text(content, encoding="utf8")
                    self.assertTrue(gate.check(root), name)

    def test_legacy_modules_are_rejected_even_without_imports(self):
        self.write("services/daemon/src/filmcraft.ts", "export {};\n")
        self.write("services/daemon/src/process.ts", "export {};\n")
        self.write("services/daemon/src/native/legacy-execute.ts", "export {};\n")
        errors = gate.check(self.root)
        self.assertTrue(any("legacy runtime module still exists: services/daemon/src/filmcraft.ts" in error for error in errors))
        self.assertTrue(any("legacy runtime module still exists: services/daemon/src/process.ts" in error for error in errors))
        self.assertTrue(any("legacy format module" in error for error in errors))

    def test_build_workflow_and_locks_are_rejected(self):
        cases = {
            "scripts/prepare_engines.py": "prepare('FilmCraft')\n",
            "scripts/package_desktop.py": "unpack_filmcraft()\n",
            ".github/workflows/native-tests.yml": "run: prepare_engines.py --only filmcraft\n",
            "research/engines.json": '{"filmcraft":"0.21.1"}\n',
            "package.json": '{"dependencies":{"filmcraft":"1.0.0"}}\n',
        }
        for name, content in cases.items():
            with self.subTest(name=name):
                with tempfile.TemporaryDirectory() as scratch:
                    root = Path(scratch)
                    path = root / name
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_text(content, encoding="utf8")
                    self.assertTrue(gate.check(root), name)

    def test_package_audit_exemption_is_only_its_banned_set_declaration(self):
        path = "scripts/package_desktop.py"
        self.write(path, 'banned = {".fcproj", ".ave"}\n')
        self.assertEqual(gate.check(self.root), [])
        self.write(path, 'banned = {".fcproj", ".ave"}\nlegacy = ".fcproj"\n')
        errors = gate.check(self.root)
        self.assertTrue(any(f"{path}:2" in error for error in errors), errors)
        self.write(path, 'banned = {".fcproj", ".ave"}  # FilmCraft\n')
        self.assertTrue(any("legacy engine reference" in error for error in gate.check(self.root)))

    def test_refusal_literals_are_limited_to_audited_modules(self):
        self.write(
            "services/daemon/src/native/input.ts",
            'const old = /\\.fcproj/i; const brand = /filmcraft/i;\n',
        )
        self.write("services/daemon/src/pi/scratch.ts", 'const old = /\\.fcproj/i;\n')
        self.assertEqual(gate.check(self.root), [])
        self.write("apps/web/src/App.tsx", 'const old = "project.fcproj";\n')
        self.assertTrue(any("apps/web/src/App.tsx" in error for error in gate.check(self.root)))

    def test_native_pixelweave_and_sdk_review_helpers_are_not_false_positives(self):
        self.write(
            "services/daemon/src/native/service.ts",
            'import { probeCapabilities } from "./pixelweave.js";\n',
        )
        self.write("packages/client-sdk/src/index.ts", 'export * from "./review.js";\n')
        self.assertEqual(gate.check(self.root), [])

    def test_refusal_module_still_cannot_import_the_legacy_runtime(self):
        self.write(
            "services/daemon/src/native/input.ts",
            'import { run } from "./filmcraft.js"; // .fcproj refusal\n',
        )
        errors = gate.check(self.root)
        self.assertTrue(any("legacy runtime import" in error for error in errors), errors)

    def test_skill_prompts_build_configs_and_all_legacy_methods_are_scanned(self):
        cases = {
            "services/daemon/skills/story-cut/SKILL.md": "Use FilmCraft item ids\n",
            "apps/mobile/metro.config.cjs": 'const excluded = ["filmcraft"]\n',
            "packages/contracts/src/native-rpc.ts": '"project.list"; "job.export"; "upload.chunk";\n',
            "services/daemon/src/studio.ts": 'import { rpc } from "./rpc.js";\n',
        }
        for name, content in cases.items():
            with self.subTest(name=name):
                with tempfile.TemporaryDirectory() as scratch:
                    root = Path(scratch)
                    path = root / name
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_text(content, encoding="utf8")
                    self.assertTrue(gate.check(root), name)

    def test_package_names_links_and_binary_bytes_are_inspected(self):
        clean = self.root / "clean"
        clean.mkdir()
        (clean / "ave").write_bytes(b"native executable")
        self.assertEqual(gate.package_errors(clean), [])

        branded = self.root / "branded"
        branded.mkdir()
        (branded / "ffmpeg").write_bytes(b"prefix FilmCraft suffix")
        self.assertTrue(any("binary payload" in error for error in gate.package_errors(branded)))

        named = self.root / "named"
        named.mkdir()
        (named / "filmcraft-cli").write_bytes(b"")
        self.assertTrue(any("payload name" in error for error in gate.package_errors(named)))

        linked = self.root / "linked"
        linked.mkdir()
        (linked / "engine").symlink_to("../filmcraft/engine")
        self.assertTrue(any("symlink" in error for error in gate.package_errors(linked)))

    def test_package_refusal_literal_exception_is_exact_and_narrow(self):
        payload = b'const marker = /filmcraft\\.project/; const suffix = /\\.fcproj/;'
        refusal = self.root / "refusal"
        target = refusal / "services/daemon/dist/native/input.js"
        target.parent.mkdir(parents=True)
        target.write_bytes(payload)
        self.assertEqual(gate.package_errors(refusal), [])

        electron = self.root / "electron"
        packaged = electron / "resources/app/services/daemon/dist/native/input.js"
        packaged.parent.mkdir(parents=True)
        packaged.write_bytes(payload)
        self.assertEqual(gate.package_errors(electron), [])

        target.write_bytes(payload + b"\nFilmCraft\n")
        self.assertTrue(any("binary payload" in error for error in gate.package_errors(refusal)))

        wrong_path = self.root / "wrong-path"
        other = wrong_path / "services/daemon/dist/native/other.js"
        other.parent.mkdir(parents=True)
        other.write_bytes(payload)
        self.assertTrue(any("binary payload" in error for error in gate.package_errors(wrong_path)))

        wrong_prefix = self.root / "wrong-prefix"
        other = wrong_prefix / "other/resources/app/services/daemon/dist/native/input.js"
        other.parent.mkdir(parents=True)
        other.write_bytes(payload)
        self.assertTrue(any("binary payload" in error for error in gate.package_errors(wrong_prefix)))


if __name__ == "__main__":
    unittest.main()
