import json
from pathlib import Path
import tempfile
import unittest

import package_desktop as package


RUNTIME_FIELDS = ("dependencies", "optionalDependencies", "peerDependencies")


def manifest(workspace: str) -> dict:
    return json.loads((package.ROOT / workspace / "package.json").read_bytes())


def runtime_ave_dependencies(value: dict) -> list[str]:
    return sorted({
        name
        for field in RUNTIME_FIELDS
        for name in value.get(field, {})
        if name.startswith("@ave/")
    })


def install_path(app: Path, workspace: str, name: str) -> Path:
    return package.staged_path(app, workspace, name)


class PackageClosureTests(unittest.TestCase):
    def test_every_runtime_ave_dependency_has_a_staged_path(self):
        staged = {}
        for workspace in package.MODULES + package.PROGRAMS:
            value = manifest(workspace)
            name = value["name"]
            self.assertNotIn(name, staged, f"duplicate staged workspace: {name}")
            staged[name] = (workspace, install_path(Path("app"), workspace, name))

        missing = []
        pending = list(package.PROGRAMS) + ["apps/web", "apps/mobile"]
        visited = set()
        while pending:
            workspace = pending.pop()
            if workspace in visited:
                continue
            visited.add(workspace)
            for dependency in runtime_ave_dependencies(manifest(workspace)):
                if dependency not in staged:
                    missing.append(f"{workspace} -> {dependency}")
                    continue
                pending.append(staged[dependency][0])

        self.assertEqual(missing, [], "runtime @ave dependencies without a staged path")
        for name, workspace in (("@ave/project-model", "packages/project-model"),
                                ("@ave/ave-engine", "packages/ave-engine")):
            self.assertIn(name, staged)
            self.assertEqual(staged[name][0], workspace)
            self.assertEqual(staged[name][1], Path("app/node_modules") / Path(*name.split("/")))

    def test_staged_workspaces_compile_to_their_install_paths(self):
        # Use synthetic dist files so this regression does not require a build.
        # The source enumeration and copy operation are the real packaging ones.
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch)
            app = root / "app"
            for workspace in package.MODULES + package.PROGRAMS:
                with self.subTest(workspace=workspace):
                    value = manifest(workspace)
                    actual_src = package.ROOT / workspace / "src"
                    synthetic = root / "source" / workspace
                    synthetic_src = synthetic / "src"
                    expected = []
                    for source in actual_src.rglob("*"):
                        if source.suffix not in (".ts", ".tsx", ".cjs") or source.name.endswith(".d.ts"):
                            continue
                        relative = source.relative_to(actual_src)
                        output = relative.with_suffix(".cjs" if source.suffix == ".cjs" else ".js")
                        source_copy = synthetic_src / relative
                        source_copy.parent.mkdir(parents=True, exist_ok=True)
                        source_copy.write_bytes(b"")
                        output_copy = synthetic / "dist" / output
                        output_copy.parent.mkdir(parents=True, exist_ok=True)
                        output_copy.write_text(output.as_posix(), encoding="utf8")
                        expected.append(output.as_posix())

                    destination = install_path(app, workspace, value["name"])
                    package.compiled(synthetic, destination / "dist")
                    actual = sorted(
                        path.relative_to(destination / "dist").as_posix()
                        for path in (destination / "dist").rglob("*") if path.is_file()
                    )
                    self.assertEqual(actual, sorted(expected))


if __name__ == "__main__":
    unittest.main()
