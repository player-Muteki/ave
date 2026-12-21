"""Run command-line fixtures in an isolated directory, including on Windows."""

import os
import tempfile
from contextlib import contextmanager
from pathlib import Path


@contextmanager
def workspace(child="."):
    previous = Path.cwd()
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp) / child
        root.mkdir(exist_ok=True)
        os.chdir(root)
        try:
            yield
        finally:
            # Windows refuses to remove the current working directory.
            os.chdir(previous)
