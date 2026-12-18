"""Stage a relocatable standalone CPython 3.12 and wheel directories for macOS."""
from pathlib import Path
import shutil
import sys

root, wheels = map(Path, sys.argv[1:])
dest = Path(__file__).resolve().parents[1] / ".tools/python-runtime"
if dest.exists():
    shutil.rmtree(dest)
(dest / "bin").mkdir(parents=True)
shutil.copy2(root / "bin/python3.12", dest / "bin")
lib = Path("lib/python3.12")
ignore = shutil.ignore_patterns("test", "tests", "__pycache__", "*.pyc", "*.pth", "*.pem", "*.key",
                                "site-packages", "tkinter", "idlelib", "ensurepip", "config-*")
shutil.copytree(root / lib, dest / lib, ignore=ignore)
site = lib / "site-packages"
for source, names in [(root / site, ("numpy", "PIL", "numpy-*.dist-info", "pillow-*.dist-info")),
                      (wheels, ("av", "av-*.dist-info"))]:
    for name in names:
        package, = source.glob(name)
        shutil.copytree(package, dest / site / package.name, ignore=ignore)
