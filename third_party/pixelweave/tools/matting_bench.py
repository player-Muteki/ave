"""Evaluate unknown pixels in both public Alpha Matting training trimaps.

Provide the three unmodified low- or high-resolution archives from
https://static.alphamatting.com/datasets.html (non-commercial experiments).
The solver never receives ground truth. Use --engine cf for PyMatting.
"""

import argparse
import contextlib
import io
import json
import subprocess
import sys
import tempfile
import time
import zipfile
from pathlib import Path
from shutil import which

import numpy as np
from PIL import Image


def array(blob, mode):
    with Image.open(io.BytesIO(blob)) as im:
        return np.asarray(im.convert(mode), dtype=np.float64) / 255


def metrics(estimate, reference, trimap):
    unknown = (trimap > 0) & (trimap < 1)
    if not np.array_equal(estimate[~unknown], trimap[~unknown]):
        raise ValueError("Known pixels changed")
    error = estimate[unknown] - reference[unknown]
    if not np.isfinite(error).all():
        raise ValueError("Non-finite prediction")
    grad = np.gradient(estimate)
    truth = np.gradient(reference)
    # Central-difference vector error, not the leaderboard's DoG metric.
    edges = np.hypot(grad[0] - truth[0], grad[1] - truth[1])
    return {
        "unknown": error.size,
        "mae": float(np.abs(error).mean()),
        "mse": float((error**2).mean()),
        "sad": float(np.abs(error).sum()) / 1000,
        "edge": float(edges[unknown].mean()),
    }


def pixelweave(exe, image, mask, w, h, prior=None, weight=1):
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / "input.png").write_bytes(image)
        (root / "mask.png").write_bytes(mask)
        empty = {"svg": f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}"/>'}
        extract = {"trimap": "mask.png"}
        if prior:
            (root / "prior.npy").write_bytes(prior.read_bytes())
            extract.update(prior="prior.npy", priorWeight=weight)
        request = {
            "schema": "pixelweave/0.1",
            "frames": [{"source": empty}],
            "operations": [{"op": "over", "layer": "input.png", "extract": extract}],
        }
        (root / "job.json").write_text(json.dumps(request))
        before = time.perf_counter()
        subprocess.run(
            [exe, "apply", "job.json", "out"],
            cwd=root,
            check=True,
            stdout=subprocess.DEVNULL,
            timeout=300,
        )
        elapsed = time.perf_counter() - before
        report = json.loads((root / "out/report.json").read_text())
        frame = report["frames"][0]
        raw = subprocess.check_output(
            [
                which("magick") or "convert",
                "out/0.png",
                "-alpha",
                "extract",
                "-depth",
                "16",
                "-endian",
                "MSB",
                "gray:-",
            ],
            cwd=root,
            timeout=120,
        )
        alpha = np.frombuffer(raw, dtype=">u2").reshape(h, w) / 65535
        return alpha, {
            "wall": elapsed,
            "compose": frame["composeMs"] / 1000,
            "extraction": frame.get("extractions", []),
        }


def evaluate(args):
    if args.engine == "cf":
        from pymatting import estimate_alpha_cf
    if args.engine == "vitmatte":
        from vitmatte import infer, load, torch

        torch.set_num_threads(4)
        net = load(args.weights, args.device)
        if args.save:
            args.save.mkdir()
    res = "highres" if args.highres else "lowres"
    with (
        zipfile.ZipFile(args.data / f"input_training_{res}.zip") as inputs,
        zipfile.ZipFile(args.data / f"trimap_training_{res}.zip") as masks,
        zipfile.ZipFile(args.data / f"gt_training_{res}.zip") as truths,
    ):
        for t in args.trimaps:
            for index in args.indices:
                name = f"GT{index:02d}.png"
                image = inputs.read(name)
                mask = masks.read(f"Trimap{t}/{name}")
                trimap = array(mask, "L")
                if args.engine == "cf":
                    rgb = array(image, "RGB")
                    before = time.perf_counter()
                    with contextlib.redirect_stdout(sys.stderr):
                        alpha = estimate_alpha_cf(rgb, trimap)
                    speed = {"solve": time.perf_counter() - before}
                elif args.engine == "vitmatte":
                    rgb = np.array(Image.open(io.BytesIO(image)).convert("RGB"))
                    seeds = np.array(Image.open(io.BytesIO(mask)).convert("L"))
                    before = time.perf_counter()
                    alpha = infer(net, rgb, seeds, args.device, args.passes)
                    speed = {"wall": time.perf_counter() - before, "passes": args.passes}
                    if args.save:
                        np.save(args.save / f"{t}-{index}.npy", alpha, allow_pickle=False)
                else:
                    prior = args.priors / f"{t}-{index}.npy" if args.priors else None
                    alpha, speed = pixelweave(
                        args.exe.resolve(),
                        image,
                        mask,
                        *trimap.shape[::-1],
                        prior,
                        args.prior_weight,
                    )
                errors = metrics(alpha, array(truths.read(name), "L"), trimap)
                yield dict(image=name, trimap=t, engine=args.engine, **errors, **speed)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data", type=Path)
    parser.add_argument("--exe", type=Path, default=Path("build/pixelweave"))
    parser.add_argument("--highres", action="store_true")
    parser.add_argument("--engine", choices=["pixelweave", "cf", "vitmatte"], default="pixelweave")
    parser.add_argument("--device", choices=["cpu", "cuda"], default="cpu")
    parser.add_argument("--passes", type=int, choices=[1, 2, 4, 8], default=4)
    parser.add_argument("--weights", type=Path)
    parser.add_argument("--save", type=Path, help="store predictions from the optional model")
    parser.add_argument("--priors", type=Path, help="directory of saved model predictions")
    parser.add_argument("--prior-weight", type=float, default=1)
    parser.add_argument("--trimaps", nargs="+", type=int, default=[1, 2])
    parser.add_argument("--indices", nargs="+", type=int, default=list(range(1, 28)))
    for row in evaluate(parser.parse_args()):
        print(json.dumps(row, allow_nan=False), flush=True)
