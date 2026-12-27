"""Reproduce the two-layer example and audit it with an independent renderer."""
from pathlib import Path
import subprocess
import sys
import tempfile

import numpy as np
from PIL import Image


ROOT = Path(__file__).resolve().parents[1]
EXE, BASE, OUT = [Path(p).resolve() for p in sys.argv[1:]]
ART = ROOT / "examples" / "wizard-hat.svg"


def run(*args):
    subprocess.run([EXE, *args], check=True, timeout=240)


def render(svg, out):
    subprocess.run(["inkscape", svg, "-o", out], check=True, timeout=240)
    with Image.open(out) as image:
        return np.asarray(image.convert("RGBA"))


def check(work):
    OUT.mkdir(parents=True, exist_ok=True)
    grove = work / "padded.svg"
    run("edit", BASE, "--overlay", ROOT / "examples" / "grove.svg", "--pad-top", "420",
        "--name", "grove", "--region", "0", "0", "1254", "420", grove)
    with Image.open(ROOT / "examples" / "dog.png") as im:
        original = np.asarray(im.convert("RGBA"))
    alpha = render(ART, work / "hat.png")[:, :, 3]
    assert alpha.shape == (1674, 1254)
    for name, base, flags in [("dog-wizard", BASE, ["--pad-top", "420"]),
                              ("dog-wizard-full", grove, [])]:
        dest = OUT / (name + ".svg")
        preview = dest.with_suffix(".png")
        if preview.exists():
            raise FileExistsError(preview)
        run("edit", base, "--overlay", ART, *flags, "--name", "wizard",
            "--region", "250", "0", "750", "548", dest)
        assert BASE.read_bytes() in dest.read_bytes()
        rendered = render(dest, preview)
        assert rendered.shape[:2] == alpha.shape
        changed = np.any(rendered[420:] != original, axis=2)
        assert not changed[128:].any()
        assert not changed[alpha[420:] == 0].any()
        assert changed.sum() > 40000
        if base == grove:
            assert np.all(rendered[:, :, 3] == 255)
        print(name, "changed in original", changed.sum(), "outside layer", 0)
        restored = work / (name + "-undo.svg")
        run("undo", dest, restored)
        assert restored.read_bytes() == base.read_bytes()
    run("undo", restored, work / "original.svg")
    assert (work / "original.svg").read_bytes() == BASE.read_bytes()


with tempfile.TemporaryDirectory() as directory:
    check(Path(directory))
