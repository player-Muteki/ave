"""Optional photo regression. Needs Inkscape, NumPy and Pillow."""
import argparse
import gzip
from pathlib import Path
import subprocess
import tempfile

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]


def ssim(x, y):
    # Single scale on BT.601 luma, valid 11x11 Gaussian windows.
    weights = np.exp(-np.arange(-5, 6, dtype=float)**2 / (2 * 1.5**2))
    weights /= weights.sum()

    def blur(a):
        for axis in (0, 1):
            a = np.apply_along_axis(np.convolve, axis, a, weights, "valid")
        return a

    u, v = blur(x), blur(y)
    c1, c2 = 2.55**2, 7.65**2
    var = blur(x*x) - u*u + blur(y*y) - v*v
    cov = blur(x*y) - u*v
    return (((2*u*v+c1)*(2*cov+c2))/((u*u+v*v+c1)*(var+c2))).mean()


def measure(source, svg, name, save=None):
    with tempfile.TemporaryDirectory() as tmp:
        preview = Path(tmp) / "render.png"
        if svg.suffix == ".svgz":
            unpacked = Path(tmp) / "image.svg"
            unpacked.write_bytes(gzip.decompress(svg.read_bytes()))
            svg = unpacked
        subprocess.run(["inkscape", svg, "-o", preview], check=True, timeout=240)
        with Image.open(preview) as img:
            result = np.asarray(img.convert("RGBA"), dtype=float)
        if save is not None:
            save.write_bytes(preview.read_bytes())
        assert result.shape == source.shape
        assert np.all(result[:, :, 3] == 255)
        # A small but distinctive hue can disappear while global SSIM barely moves.
        if name == "cat":
            patch = result[219:233, 597:613, :3].mean(axis=(0, 1))
            assert patch[2] - patch[0] > 25, ("blue iris", patch)
        else:
            patch = result[340:370, 610:670, :3].mean(axis=(0, 1))
            assert patch[0] - patch[1] > 25 and patch[2] > patch[1], ("tongue", patch)
        diff = source[:, :, :3] - result[:, :, :3]
        peak = int(np.abs(diff).max())
        if not peak:
            return 0, float("inf"), 1.0
        psnr = 10*np.log10(255**2/np.mean(diff**2))
        weights = np.array([.299, .587, .114, 0])
        return peak, psnr, ssim(source @ weights, result @ weights)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("exe", type=Path)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--reuse", action="store_true", help="measure existing exports")
    parser.add_argument("--previews", type=Path, help="retain lossless Inkscape renders for the viewer")
    args = parser.parse_args()
    if args.previews:
        args.previews.mkdir(parents=True,exist_ok=True)
    args.directory.mkdir(parents=True, exist_ok=True)
    print("file,bytes,inkscape_max,psnr_rgb,ssim_y", flush=True)
    for name in ("cat", "dog"):
        png = ROOT / "examples" / (name + ".png")
        with Image.open(png) as im:
            source = np.asarray(im.convert("RGBA"), dtype=float)
        for mode in ("exact", "gradient", "trace"):
            for ext in ("svg", "svgz"):
                path = args.directory / f"{name}-{mode}.{ext}"
                if not args.reuse:
                    subprocess.run([args.exe.resolve(), "--mode", mode, png, path],
                                   check=True, timeout=600, stdout=subprocess.DEVNULL)
                save = args.previews / f"{name}-{mode}.png" if args.previews and ext == "svg" else None
                peak, psnr, score = measure(source, path, name, save)
                print(f"{path.name},{path.stat().st_size},{peak},{psnr:.3f},{score:.6f}",
                      flush=True)
                if mode == "exact":
                    assert peak == 0, path
                elif mode == "gradient":
                    assert peak <= 8 and score > .90, path
                else:
                    assert score > .65, path


if __name__ == "__main__":
    main()
