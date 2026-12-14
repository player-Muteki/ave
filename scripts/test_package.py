import ast
import os
from pathlib import Path
import shutil
import tempfile
import unittest

import package_desktop as package


class PackageTests(unittest.TestCase):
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
            for filename in (".env", ".env.local", "id.key", "master.mov", "output.fcproj",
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
            for name in ("libx11-xcb1", "libxcursor1", "libxi6", "libxkbcommon-x11-0", "libvulkan1", "libegl1"):
                self.assertIn(name, libraries)
            self.assertTrue(any("vulkan-icd" in group and "libgl1-mesa-dri" in group for group in libraries))

    def test_glibc_requirement_is_based_on_symbols_and_numeric_versions(self):
        self.assertEqual(package.glibc_minimum("GLIBC_2.9 GLIBC_2.38 GLIBC_2.34 GLIBCXX_3.4.32"), "2.38")
        self.assertIsNone(package.glibc_minimum("static binary"))
