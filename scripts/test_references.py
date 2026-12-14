"""Exercise pinning against an isolated Git remote, including annotated tags."""
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch
from urllib.error import HTTPError

import bootstrap_references as pins


class ReferenceTest(unittest.TestCase):
    def test_github_rate_limit_uses_same_repos_official_redirect_and_verifies_peeled_tag(self):
        pinned = "2" * 40
        ref = dict(tag="v1", commit=pinned, url="https://github.com/example/editor.git")
        page = MagicMock()
        page.__enter__.return_value.geturl.return_value = "https://github.com/example/editor/releases/tag/v1"
        limited = HTTPError("https://api.github.com", 403, "rate limit", {}, None)
        remote = "1" * 40 + " refs/tags/v1\n" + pinned + " refs/tags/v1^{}"
        with patch.object(pins, "urlopen", side_effect=[limited, page] * 2), patch.object(pins, "git", return_value=remote):
            pins.check_latest(ref)
            with self.assertRaisesRegex(RuntimeError, "远端"):
                pins.check_latest({**ref, "commit": "1" * 40})

    def test_invalid_release_redirect_and_unexpected_versions_are_not_stable(self):
        ref = dict(tag="v1", commit="a" * 40, url="https://github.com/example/editor.git")
        for url in ("https://github.com/another/editor/releases/tag/v1",
                    "https://github.com/example/editor/releases/latest",
                    "https://github.com/example/editor/releases/tag/v2"):
            page = MagicMock()
            page.__enter__.return_value.geturl.return_value = url
            with self.subTest(url=url), patch.object(pins, "urlopen", side_effect=[OSError(), page]), \
                    patch.object(pins, "git") as remote, self.assertRaises(RuntimeError):
                pins.check_latest(ref)
            remote.assert_not_called()

    def test_detached_checkout_refuses_to_overwrite_local_work_or_drift(self):
        with tempfile.TemporaryDirectory() as d, patch.object(pins, "ROOT", Path(d)):
            upstream = Path(d, "source")
            subprocess.run(["git", "init", "-q", upstream], check=True, timeout=30)
            for key, value in (("user.email", "pin@example.invalid"), ("user.name", "Fixture"), ("commit.gpgSign", "false")):
                pins.git("config", key, value, cwd=upstream)
            pins.git("commit", "--allow-empty", "-m", "release", cwd=upstream)
            pins.git("tag", "-a", "v1.0.0", "-m", "stable", cwd=upstream)
            ref = dict(path="pi", url=upstream.as_uri(), tag="v1.0.0",
                       commit=pins.git("rev-parse", "HEAD", cwd=upstream))
            checkout = Path(d, "pi")
            pins.restore(ref)
            self.assertEqual(pins.git("rev-parse", "v1.0.0^{}", cwd=checkout), ref["commit"])
            pins.git("switch", "-c", "local", cwd=checkout)
            with self.assertRaises(RuntimeError):
                pins.verify(ref)
            pins.git("switch", "--detach", cwd=checkout)
            work = checkout / "local"
            work.write_text("preserved")
            with self.assertRaises(RuntimeError):
                pins.restore(ref)
            self.assertEqual(work.read_text(), "preserved")


if __name__ == "__main__":
    unittest.main()
