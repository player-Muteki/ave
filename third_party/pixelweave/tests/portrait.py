"""Cross-check the v0.1.4 portrait kit using ImageMagick and Inkscape independently."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile

import numpy as np

root = Path(sys.argv[1]).resolve()


def decode(path, height=1674):
    raw = subprocess.check_output(["magick", str(path), "-depth", "16", "-endian", "MSB",
                                   "rgba:-"], timeout=120)
    return np.frombuffer(raw, dtype=">u2").reshape(height, 1254, 4)


def coverage(name, tmp):
    dest = Path(tmp) / (name + ".png")
    subprocess.run(["inkscape", str(root / (name + ".svg")), "-o", str(dest)],
                   check=True, timeout=120)
    return decode(dest)[:, :, 3]


base = decode(root / "plate.png")
candidate = decode(root / "finished.png")
assert np.array_equal(base[420:], decode(root / "dog.png", 1254))
assert np.array_equal(base[:, :, 3], candidate[:, :, 3])
changed = (base != candidate).any(axis=2)
assert changed.sum() == 230720
with tempfile.TemporaryDirectory() as tmp:
    locked = coverage("protect", tmp)
    allowed = coverage("allowed", tmp)
    assert not changed[locked > 0].any()
    assert not changed[allowed == 0].any()
assert not changed[584:].any()
report = json.loads((root / "sequence/report.json").read_text())
assert report["status"] == "review"
assert [(f["index"], f["pts"]) for f in report["frames"]
        if f.get("temporal", {}).get("flaggedBlocks")] == [(3, 3003)]
print("Verified original plate, 230720 edits, zero changes beyond mask, locked eyes and alpha, flash at PTS 3003")
