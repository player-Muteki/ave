"""Deterministic download tests, no weights or network required."""
import hashlib
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import prepare_models as models


class ModelIntegrity(unittest.TestCase):
    def test_resume_with_exact_content_range(self) -> None:
        source = b"abcdefgh"
        offsets = []
        def curl(args, **_kwargs):
            request = args[args.index("--range") + 1]
            start, end = map(int, request.split("-"))
            offsets.append(start)
            headers = Path(args[args.index("--dump-header") + 1])
            headers.write_bytes(f"HTTP/2 206\r\ncontent-range: bytes {start}-{end}/8\r\n\r\n".encode())
            Path(args[args.index("-o") + 1]).write_bytes(source[start:(3 if start == 0 else end + 1)])
            return subprocess.CompletedProcess(args, 56 if not start else 0, b"206")
        with tempfile.TemporaryDirectory() as tmp, patch.object(models, "CACHE", Path(tmp)), \
                patch.object(models, "BLOCK", 5), patch.object(subprocess, "run", side_effect=curl):
            dest = Path(tmp) / "out"
            models.fetch("curl", dest, models.HF + "fixture", len(source), hashlib.sha256(source).hexdigest(), "1M")
            self.assertEqual(dest.read_bytes(), source)
            self.assertEqual(offsets, [0, 3])

    def test_reject_wrong_or_missing_range(self) -> None:
        self.assertTrue(models.correct_range(b"HTTP/2 206\r\nContent-Range: bytes 4-6/7\r\n\r\n", 4, 7, 7))
        self.assertFalse(models.correct_range(b"Content-Range: bytes 0-2/7\r\n\r\n", 4, 7, 7))
        self.assertFalse(models.correct_range(b"Content-Range: bytes 4-6/7\r\n\r\nHTTP/1.1 200 OK\r\n\r\n", 4, 7, 7))
        self.assertFalse(models.correct_range(b"", 4, 7, 7))


if __name__ == "__main__":
    unittest.main()
