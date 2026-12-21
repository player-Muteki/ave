"""Cross-check the v0.1.6 framed portraits using Inkscape, ImageMagick and NumPy."""

import json
import subprocess
import sys
import tempfile
from hashlib import sha256
from pathlib import Path
from shutil import which

import numpy as np


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def rgba(path):
    data = subprocess.check_output(
        [which("magick") or "convert", path, "-depth", "16", "-endian", "MSB", "rgba:-"],
        timeout=120,
    )
    return np.frombuffer(data, dtype=">u2").reshape(1024, 1536, 4)


def check(root):
    def read(name):
        return json.loads((root / name).read_bytes())

    messages = read("session.json")
    for request, response in messages:
        assert response["id"] == request["id"] and response["jsonrpc"] == "2.0"
        result = response["result"]
        if "report" not in result:
            continue
        folder = root / request["params"]["output"]
        assert result["exitCode"] == 0 and result["status"] != "review"
        assert result["output"] == folder.name
        assert digest(folder / "report.json") == result["reportSha256"]
        report = read(folder / "report.json")
        assert report["action"] == request["method"]
        assert digest(root / request["params"]["requestFile"]) == report["requestSha256"]
        assert digest(folder / "replay.json") == report["replaySha256"]
        for name, pin in report["inputs"].items():
            assert digest(root / name) == pin
        for frame in report["frames"]:
            for view in frame.get("views", {}).values():
                assert digest(folder / view["file"]) == view["sha256"]
            if "sha256" in frame:
                assert digest(folder / frame["candidate"]) == frame["sha256"]
    assert messages[-1][1]["result"]["hits"] >= 2
    assert read("replay.json") == read("render/replay.json")
    assert digest(root / "render/0.png") == digest(root / "finished.png")
    mask = read("matte-info.json")["frames"][0]
    assert digest(root / "sprig.npy") == mask["sha256"]
    assert digest(root / "labels/0-source.png") == mask["trimapSha256"]
    assert digest(root / "frames.png") == mask["sourceSha256"]

    source, final = rgba(root / "frames.png"), rgba(root / "finished.png")
    changed = np.any(source != final, axis=-1)
    assert np.array_equal(source[:, :, 3], final[:, :, 3])
    alpha = np.load(root / "sprig.npy", allow_pickle=False)
    held = np.floor(alpha.astype(np.float64) * 65535 + 0.5) == 65535
    assert held.any() and not changed[held].any()
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "apertures.png"
        subprocess.run(["inkscape", root / "gate.svg", "-o", path], timeout=120, check=True)
        allowed = rgba(path)[:, :, 3] > 0
    assert not changed[~allowed].any() and not changed[held & allowed].any()
    # Independently check both photos and the exposed parts of the olive branch.
    assert held[allowed].any() and changed[:, :750].any() and changed[:, 850:].any()
    assert changed.sum() == 323323
    for name in ("render", "verified", "eye"):
        report = read(name + "/report.json")
        assert report["status"] == ("candidate" if name == "render" else "passed")
        audit = report["frames"][0]["audit"]
        assert audit["passed"] and audit["changed"] == changed.sum()
        assert audit["outsideChanged"] == audit["outsideMaxError16"] == audit["alphaChanged"] == 0
    print(
        "Changed",
        changed.sum(),
        "held foreground",
        held.sum(),
        "protected changes 0, alpha changes 0",
    )


if __name__ == "__main__":
    check(Path(sys.argv[1]).resolve())
