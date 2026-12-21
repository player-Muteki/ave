"""Verify a portrait kit independently. Requires NumPy and ImageMagick."""

import json
import subprocess
import sys
from hashlib import sha256
from pathlib import Path
from shutil import which

import numpy as np


def rgba(file):
    h, w = 1254, 1254
    raw = subprocess.check_output(
        [which("magick") or "convert", file, "-depth", "16", "-endian", "MSB", "rgba:-"],
        timeout=120,
    )
    return np.frombuffer(raw, dtype=">u2").reshape(h, w, 4)


def check(root, name, result, detail):
    original = rgba(root / f"{name}.png")
    output = rgba(root / f"{result}.png")
    cutout = rgba(root / f"{name}-cutout.png")
    changed = (original != output).any(axis=2)
    assert np.array_equal(original[:, :, 3], output[:, :, 3])
    # The C++ gate locks all certain foreground including near-white trimap labels.
    matte = root / f"{name}.npy"
    if matte.exists():
        alpha = np.load(matte, allow_pickle=False)
        codes = np.maximum(np.floor(alpha.astype(np.float64) * 65535 + 0.5), alpha > 0)
        assert np.array_equal(cutout[:, :, 3], codes)
        locked = codes == 65535
    else:
        labels = rgba(root / f"{name}-labels.png")[:, :, 0]
        locked = labels >= 65535 * 0.999
        assert (cutout[:, :, 3][locked] == 65535).all()
        assert (cutout[:, :, 3][labels == 0] == 0).all()
    assert locked.sum() > 200000 and changed.sum() > 450000
    assert not changed[locked].any()
    assert np.array_equal(cutout[locked], original[locked])
    assert (cutout[:, :, 3] > 0).sum() > locked.sum()
    if name == "cat":
        assert not changed[:, :195].any() and not changed[953:].any()
    for folder in (result, detail):
        report = json.loads((root / folder / "report.json").read_text())
        assert report["status"] in {"candidate", "passed"}, report["status"]
        frame = report["frames"][0]
        audit = frame["audit"]
        assert audit["changed"] == changed.sum()
        assert audit["passed"] and not audit["outsideChanged"] and not audit["alphaChanged"]
        for file, digest in report["inputs"].items():
            assert sha256((root / file).read_bytes()).hexdigest() == digest
    print(
        name,
        "locked",
        locked.sum(),
        "changed",
        changed.sum(),
        "protected changes",
        int(changed[locked].sum()),
    )


if __name__ == "__main__":
    root = Path(sys.argv[1])
    check(root, "cat", "teal", "whiskers")
    check(root, "dog", "autumn", "paws")
    assert (root / "proof.html").stat().st_size > 100000
