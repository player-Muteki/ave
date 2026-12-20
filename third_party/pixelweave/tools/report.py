"""Package measured samples as a self-contained, offline visual comparison."""
import argparse
import base64
import csv
import json
from pathlib import Path

from PIL import Image, ImageChops

ROOT = Path(__file__).resolve().parents[1]


def data_url(path):
    return "data:image/png;base64," + base64.b64encode(path.read_bytes()).decode("ascii")


def collect(exports, previews):
    with (exports / "metrics.csv").open(encoding="utf-8") as f:
        rows = {row["file"]: row for row in csv.DictReader(f)}
    result = {}
    for name in ("cat", "dog"):
        source = ROOT / "examples" / (name + ".png")
        with Image.open(source) as im:
            original = im.convert("RGBA")
        photo = dict(src=data_url(source), width=original.width, height=original.height)
        for mode in ("exact", "gradient", "trace"):
            stem = f"{name}-{mode}"
            preview = previews / (stem + ".png")
            with Image.open(preview) as im:
                if im.size != original.size:
                    raise ValueError(f"Unexpected dimensions for {preview}")
                ranges = ImageChops.difference(im.convert("RGBA"), original).getextrema()
                peak = max(high for _, high in ranges)
                identical = peak == 0
            if mode == "exact" and not identical:
                raise ValueError("Exact render differs from the original")
            row = rows[stem + ".svg"]
            if peak != int(row["inkscape_max"]):
                raise ValueError(f"Preview does not match measured peak for {preview}")
            data = dict(peak=peak, ssim=float(row["ssim_y"]),
                        src=None if identical else data_url(preview))
            for ext in ("svg", "svgz"):
                file = stem + "." + ext
                size = (exports / file).stat().st_size
                if size != int(rows[file]["bytes"]):
                    raise ValueError(f"Measurements are out of date for {file}")
                data[ext] = size
            photo[mode] = data
        result[name] = photo
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("exports", type=Path)
    parser.add_argument("previews", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    template = Path(__file__).with_name("compare.html").read_text(encoding="utf-8")
    payload = json.dumps(collect(args.exports, args.previews), allow_nan=False)
    with args.output.open("x", encoding="utf-8") as f:
        f.write(template.replace("__SAMPLES__", payload))
