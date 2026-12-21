"""Independent native-size regression checks for vector geometry and opacity."""
import gzip
from pathlib import Path
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET

import numpy as np
from PIL import Image, ImageDraw


def cases():
    thin = Image.new("RGB", (192, 192), "white")
    draw = ImageDraw.Draw(thin)
    draw.rectangle((13, 14, 177, 174), fill="#124170")
    draw.rectangle((24, 25, 159, 148), fill="#124275")
    draw.rectangle((40, 40, 140, 124), fill="white")
    draw.line((42, 80, 90, 80), fill="black")
    draw.line((50, 22, 50, 23), fill="white")
    draw.rectangle((81, 37, 82, 41), fill="white")
    yield "thin", thin
    fade = Image.new("RGBA", (256, 64), (50, 105, 225))
    fade.putalpha(Image.fromarray(np.tile(np.arange(256, dtype=np.uint8), (64, 1))))
    yield "fade", fade
    icon = Image.new("RGBA", (113, 91), (255, 0, 255, 0))
    draw = ImageDraw.Draw(icon)
    draw.ellipse((2, 2, 110, 88), fill=(40, 130, 250, 127))
    draw.ellipse((25, 24, 84, 66), fill=(0, 255, 0, 0))
    draw.line((0, 0, 112, 90), fill=(83, 23, 19, 254))
    yield "ring", icon
    y, x = np.indices((47, 233))
    c = np.rint(255 * (x + 2*y) / 324).astype(np.uint8)
    yield "oblique", Image.fromarray(np.stack((c, 255-c, c), axis=-1))
    yield "empty", Image.new("RGBA", (37, 17), (255, 23, 18, 0))


def premultiply(image):
    data = np.array(image.convert("RGBA"), dtype=np.int32)
    data[:, :, :3] = (data[:, :, :3] * data[:, :, 3:] + 127) // 255
    return data


def check(exe, work, name, image):
    source = work / (name + ".png")
    image.save(source)
    original = premultiply(image)
    for mode, flags in (("exact", []), ("gradient", []), ("gradient", ["--fast"]), ("trace", [])):
        suffix = "-fast" if flags else ""
        output = work / f"{name}-{mode}{suffix}.svgz"
        subprocess.run([exe, "--mode", mode, *flags, source, output], check=True, timeout=90)
        svg = output.with_suffix(".svg")
        svg.write_bytes(gzip.decompress(output.read_bytes()))
        for element in ET.parse(svg).iter():
            assert element.tag.split("}")[-1] in {
                "svg", "defs", "mask", "g", "path", "rect",
                "linearGradient", "radialGradient", "stop"
            }, element.tag
        preview = svg.with_suffix(".png")
        subprocess.run(["inkscape", svg, "-o", preview], check=True, timeout=90)
        with Image.open(preview) as rendered:
            result = premultiply(rendered)
        assert result.shape == original.shape
        error = np.abs(result - original)
        assert not error[:, :, 3].any(), (output, error[:, :, 3].max())
        limit = {"exact": 0, "gradient": 8, "trace": 255}[mode]
        if name in ("fade", "thin", "ring") and mode == "trace":
            limit = 0
        assert error.max() <= limit, (output, error.max())


def replacement(exe, work):
    # A one-pixel border catches accidental clearing or off-by-one clipping.
    base = Image.new("RGBA", (258, 5), (32, 140, 90, 255))
    patch = Image.new("RGBA", (256, 3), (50, 105, 225))
    patch.putalpha(Image.fromarray(np.tile(np.arange(256, dtype=np.uint8), (3, 1))))
    base.save(work / "base.png")
    patch.save(work / "patch.png")
    subprocess.run([exe, "base.png", "base.svg"], cwd=work, check=True, timeout=90)
    subprocess.run([exe, "edit", "base.svg", "--replace", "--region", "1", "1", "256", "3",
                    "--overlay", "patch.png", "--at", "1", "1", "replaced.svg"],
                   cwd=work, check=True, timeout=90)
    subprocess.run(["inkscape", "replaced.svg", "-o", "replaced.png"], cwd=work,
                   check=True, timeout=90)
    base.paste(patch, (1, 1))
    with Image.open(work / "replaced.png") as result:
        assert np.array_equal(premultiply(result), premultiply(base))


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        replacement(Path(sys.argv[1]).resolve(), Path(directory))
        for sample, fixture in cases():
            check(Path(sys.argv[1]).resolve(), Path(directory), sample, fixture)
