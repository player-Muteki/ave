"""Negative fixtures for dependency and authorization policy."""
import unittest
from check_native_boundaries import dependency, unreachable_sources


class BoundaryTests(unittest.TestCase):
    def test_only_production_entries_can_make_source_modules_reachable(self):
        graph = {
            "apps/web/src/index.tsx": ["./view.js"],
            "apps/web/src/view.tsx": ["./library.js"],
            "apps/web/src/library.ts": [],
            "apps/web/src/global.d.ts": [],
            "apps/web/src/a.ts": ["./b.js"],
            "apps/web/src/b.ts": ["./a.js"],
            "apps/web/test/old.test.ts": ["../src/a.js"],
        }
        self.assertEqual(unreachable_sources(graph, {"apps/web/src/index.tsx"}),
                         ["apps/web/src/a.ts", "apps/web/src/b.ts"])
        self.assertEqual(unreachable_sources(graph, {"apps/web/src/index.tsx", "apps/web/src/a.ts"}), [])

    def test_reject_cross_layer_imports(self) -> None:
        for name in ["@ave/cas", "node:sqlite", "better-sqlite3", "@ave/daemon/src/network",
                     "@napi-rs/keyring", "../../../storage/cas/src/index.js", "@earendil-works/pi-ai",
                     "node:child_process", "@ave/sqlite", "file:///tmp/plugin.js", "electron", "<dynamic>"]:
            self.assertTrue(dependency("apps/web/src/monitor.tsx", name), name)
        self.assertTrue(dependency("apps/desktop/src/main.ts", "@ave/daemon"))
        self.assertTrue(dependency("packages/client-sdk/src/index.ts", "../../storage/cas"))
        self.assertTrue(dependency("services/daemon/src/pi/tools.ts", "@ave/cas"))
        self.assertTrue(dependency("services/daemon/src/filmcraft.ts", "../../../filmcraft/src"))
        self.assertTrue(dependency("apps/mobile/src/App.tsx", "../dist/daemon.js"))

    def test_accept_client_and_host_dependencies(self) -> None:
        for file, name in [
            ("apps/desktop/src/main.ts", "electron"),
            ("apps/mobile/src/App.tsx", "@ave/client-sdk"),
            ("services/daemon/src/pi/assistant.ts", "@earendil-works/pi-coding-agent"),
            ("services/daemon/src/delivery.ts", "./filmcraft.js"),
            ("services/daemon/src/store.ts", "node:sqlite"),
        ]:
            self.assertFalse(dependency(file, name), name)

    def test_vendored_pi_packages_stay_inside_their_source_tree(self) -> None:
        self.assertFalse(dependency("third_party/pi/packages/agent/src/index.ts", "@earendil-works/pi-ai"))
        self.assertFalse(dependency("third_party/pi/packages/agent/src/index.ts", "../../ai/src/index.js"))
        self.assertTrue(dependency("third_party/pi/packages/agent/src/index.ts", "@earendil-works/pi-unknown"))
        self.assertTrue(dependency("third_party/pi/packages/agent/src/index.ts", "../../../../services/daemon/src/studio.js"))
        self.assertTrue(dependency("apps/web/src/monitor.tsx", "@earendil-works/pi-agent-core"))


if __name__ == "__main__":
    unittest.main()
