import ast
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch

import package_desktop as package


class PackageTests(unittest.TestCase):
    def test_release_manifest_uses_only_verified_pi_tarballs(self):
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch)
            (root / "third_party/pi").mkdir(parents=True)
            (root / "package.json").write_text(json.dumps({
                "workspaces": ["packages/*", "third_party/pi/packages/*"],
                "overrides": {"vitest": "4.1.6"},
            }))
            (root / "third_party/pi/source.json").write_text(json.dumps({
                "packageVersion": "1.10.0-ave.1",
                "packages": [{"name": "@earendil-works/pi-ai"}],
            }))
            artifacts = root / "artifacts"
            tarballs = artifacts / "tarballs"
            tarballs.mkdir(parents=True)
            tarball = tarballs / "pi-ai.tgz"
            tarball.write_bytes(b"verified tarball")
            integrity = "sha512-" + base64.b64encode(hashlib.sha512(tarball.read_bytes()).digest()).decode("ascii")
            manifest = artifacts / "manifest.json"
            manifest.write_text(json.dumps({"packages": [{
                "name": "@earendil-works/pi-ai", "version": "1.10.0-ave.1",
                "tarball": "tarballs/pi-ai.tgz", "integrity": integrity,
            }]}))
            release = package.release_manifest(root, manifest)
            self.assertEqual(release["workspaces"], ["packages/*"])
            self.assertEqual(release["overrides"]["vitest"], "4.1.6")
            self.assertEqual(release["overrides"]["@earendil-works/pi-ai"], tarball.as_uri())
            manifest.write_text(json.dumps({"packages": [{
                "name": "@earendil-works/pi-ai", "version": "1.10.0-ave.1",
                "tarball": "tarballs/pi-ai.tgz", "integrity": "sha512-invalid",
            }]}))
            with self.assertRaisesRegex(ValueError, "integrity mismatch"):
                package.release_manifest(root, manifest)

    def test_pixelweave_runtime_is_verified_before_and_after_staging(self):
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch)
            tools = root / "tools"
            source = tools / f"pixelweave-{package.engines.PW}"
            binary = source / "bin" / ("pixelweave" + package.SUFFIX)
            binary.parent.mkdir(parents=True)
            binary.write_bytes(b"private runtime")
            share = source / "share/pixelweave"
            share.mkdir(parents=True)
            (share / "source.json").write_text("{}\n", encoding="utf8")
            dest = root / "app/.tools"
            dest.mkdir(parents=True)
            with patch.object(package.engines, "verify_pixelweave") as verify:
                package.add_pixelweave(tools, dest)
            self.assertEqual(verify.call_count, 2)
            staged = dest / source.name
            self.assertEqual((staged / "bin" / binary.name).read_bytes(), b"private runtime")
            self.assertEqual((staged / "share/pixelweave/source.json").read_text(), "{}\n")

    def test_runtime_copy_rejects_symlinks_and_python_caches(self):
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch)
            source = root / "source"
            source.mkdir()
            (source / "binary").write_bytes(b"runtime")
            target = root / "target"
            if os.name != "nt":
                (source / "link").symlink_to(source / "binary")
                with self.assertRaisesRegex(ValueError, "indirect runtime file"):
                    package.copy_runtime(source, target)
                (source / "link").unlink()
            cache = source / "__pycache__"
            cache.mkdir()
            (cache / "tool.pyc").write_bytes(b"cache")
            with self.assertRaisesRegex(ValueError, "Generated Python file"):
                package.copy_runtime(source, root / "cached-target")

    def test_desktop_worker_contains_only_the_modules_reachable_from_its_entry(self):
        root = package.ROOT / "services/media-worker"
        modules = {path.stem: path for path in root.glob("*.py")}
        used = {"__init__"}
        pending = ["worker"]
        while pending:
            name = pending.pop()
            if name in used:
                continue
            used.add(name)
            for node in ast.walk(ast.parse(modules[name].read_bytes())):
                if isinstance(node, ast.ImportFrom) and node.level:
                    self.assertIn(node.module, modules, f"missing local import in {name}")
                if isinstance(node, ast.ImportFrom) and node.module in modules:
                    pending.append(node.module)
                if isinstance(node, ast.Import):
                    pending.extend(item.name for item in node.names if item.name in modules)
        self.assertEqual({modules[name].name for name in used},
                         {file for file in package.WORKER if file.endswith(".py")})

    def test_private_and_development_artifacts_never_ship(self):
        with tempfile.TemporaryDirectory() as scratch:
            app = Path(scratch)
            for filename in (".env", ".env.local", "id.key", "master.mov", "output.fcproj", "project.ave",
                             "ave.sqlite-wal", "model.safetensors", "weights.pt", "session.jsonl"):
                with self.subTest(filename=filename):
                    file = app / filename
                    file.write_bytes(b"")
                    with self.assertRaises(ValueError):
                        package.audit(app)
                    file.unlink()
            (app / "LICENSE").write_text("ok")
            package.audit(app)
            if os.name != "nt":
                (app / "linked").symlink_to(app.parent)
                with self.assertRaises(ValueError):
                    package.audit(app)

    def test_retained_staging_is_a_new_tree_and_never_overwrites(self):
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch)
            tree = root / "tmp/staging"
            tree.mkdir(parents=True)
            (tree / "ave").write_text("new build")
            retained = package.retain_staging(tree, root / "evidence/installed")
            self.assertEqual((retained / "ave").read_text(), "new build")
            self.assertFalse(tree.exists())
            with self.assertRaises(ValueError):
                package.retain_staging(retained, root / "evidence/installed")
            with self.assertRaises(ValueError):
                package.retain_staging(retained, retained / "nested")

    def test_workspace_files_are_derived_from_the_source_set(self):
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch)
            (root / "src/app").mkdir(parents=True)
            (root / "dist/app").mkdir(parents=True)
            for name in ("src/app/main.ts", "src/types.d.ts", "src/preload.cjs",
                         "dist/app/main.js", "dist/app/main.js.map", "dist/removed.js", "dist/preload.cjs"):
                (root / name).write_text(name)
            package.compiled(root, root / "app")
            self.assertEqual([p.relative_to(root / "app").as_posix() for p in sorted((root / "app").rglob("*"))
                              if p.is_file()], ["app/main.js", "preload.cjs"])
            (root / "dist/preload.cjs").unlink()
            with self.assertRaises(FileNotFoundError):
                package.compiled(root, root / "app")

    @unittest.skipUnless(package.OS == "linux" and all(shutil.which(cmd) for cmd in ("dpkg-deb", "readelf", "true")),
                         "requires Debian packaging tools")
    def test_deb_declares_native_window_libraries_loaded_at_runtime(self):
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch)
            tree = root / "staging"
            target = tree / "opt/ave"
            target.mkdir(parents=True)
            # Use a small system ELF so the real glibc scan and dpkg build can run offline.
            shutil.copy2(package.require("true"), target / "ave")
            (target / "chrome-sandbox").touch()
            deb = package.debian(tree, target, root)
            depends = package.run(package.require("dpkg-deb"), "-f", deb, "Depends", output=True)
            libraries = set(depends.split(", "))
            for name in ("libx11-xcb1", "libxcursor1", "libxi6", "libxkbcommon-x11-0", "libvulkan1", "libegl1",
                         "librsvg2-2", "libcairo2", "libturbojpeg0", "zlib1g", "libdeflate0"):
                self.assertIn(name, libraries)
            for group in ("libpng16-16t64 | libpng16-16", "libjpeg-turbo8 | libjpeg62-turbo",
                          "libxml2-16 | libxml2", "libssl3t64 | libssl3"):
                self.assertIn(group, libraries)
            self.assertTrue(any("vulkan-icd" in group and "libgl1-mesa-dri" in group for group in libraries))

    def test_glibc_requirement_is_based_on_symbols_and_numeric_versions(self):
        self.assertEqual(package.glibc_minimum("GLIBC_2.9 GLIBC_2.38 GLIBC_2.34 GLIBCXX_3.4.32"), "2.38")
        self.assertIsNone(package.glibc_minimum("static binary"))
