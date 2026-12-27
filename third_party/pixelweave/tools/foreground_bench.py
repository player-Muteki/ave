"""Linear premultiplied foreground error on real partially transparent pixels.

Requires the original input_with_gt_fgd.zip and gt_training_highres.zip from
https://static.alphamatting.com/datasets.html for non-commercial experiments.
Build the optional CMake target foreground_bench first.
"""

import argparse
import json
import subprocess
import time
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile

import numpy as np
import tifffile
from PIL import Image


def scores(pred, target):
    residual = np.abs(pred - target)
    return {
        "mae": float(residual.mean(dtype=np.float64)),
        "mse": float(np.square(residual).mean(dtype=np.float64)),
        "p95": float(np.quantile(residual.max(axis=1), 0.95)),
    }


def measure(args, inputs, labels, index):
    name = f"GT{index:02d}"
    image = tifffile.imread(BytesIO(inputs.read(f"input/{name}.tif")))
    with Image.open(BytesIO(labels.read(f"{name}.png"))) as im:
        opacity = np.asarray(im.convert("L"))
    if image.dtype != np.uint16 or image.shape != (*opacity.shape, 3):
        raise ValueError("Expected aligned linear RGB16 photo and alpha")
    h, w = opacity.shape
    alpha = opacity.astype(np.float32) / 255
    edge = (opacity > 0) & (opacity < 255)
    a = alpha[edge, None]
    out = {"image": name, "pixels": w * h, "edgePixels": int(edge.sum())}
    predictions = {"naive": (image[edge].astype(np.float32) / 65535) * a}
    if args.ml:
        from pymatting import estimate_foreground_ml

        photo = image.astype(np.float32) / 65535
        before = time.perf_counter()
        estimate = estimate_foreground_ml(photo, alpha)
        out["mlSeconds"] = time.perf_counter() - before
        predictions["ml"] = estimate[edge].astype(np.float32) * a
        del estimate, photo
    raw = np.empty((h, w, 4), dtype=np.uint16)
    raw[:, :, :3] = image
    raw[:, :, 3] = opacity.astype(np.uint16) * 257
    r = subprocess.run(
        [args.exe.resolve(), str(w), str(h)],
        input=raw.tobytes(),
        capture_output=True,
        check=True,
        timeout=300,
    )
    out["seconds"] = float(r.stderr)
    data = np.frombuffer(r.stdout, dtype=np.float32).reshape(h, w, 4)
    if not np.allclose(data[:, :, 3], alpha, atol=1e-7, rtol=0):
        raise ValueError("Alpha changed")
    predictions["pw"] = data[:, :, :3][edge]
    reference = tifffile.imread(BytesIO(inputs.read(f"fgd/{name}.tif")))
    if reference.dtype != np.uint16 or reference.shape != image.shape:
        raise ValueError("Expected aligned linear RGB16 reference")
    truth = (reference[edge].astype(np.float32) / 65535) * a
    for engine, output in predictions.items():
        out[engine] = scores(output, truth)
    return out


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data", type=Path)
    parser.add_argument("--exe", type=Path, default=Path("build/foreground_bench"))
    parser.add_argument("--ml", action="store_true", help="also evaluate PyMatting")
    parser.add_argument("--indices", nargs="+", type=int, default=list(range(1, 28)))
    args = parser.parse_args()
    with (
        ZipFile(args.data / "input_with_gt_fgd.zip") as inputs,
        ZipFile(args.data / "gt_training_highres.zip") as labels,
    ):
        for index in args.indices:
            print(json.dumps(measure(args, inputs, labels, index), allow_nan=False), flush=True)
