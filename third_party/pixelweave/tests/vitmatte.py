"""Optional FP32 integration test against unmodified Transformers inference."""

import json
import subprocess
import sys
import tempfile
from hashlib import sha256
from pathlib import Path

import numpy as np
import torch
from PIL import Image
from transformers import VitMatteForImageMatting, VitMatteImageProcessor

root = Path(__file__).resolve().parents[1]
weights, image, mask = (Path(p).resolve() for p in sys.argv[1:4])
device = sys.argv[4] if len(sys.argv) > 4 else "cuda"

if device == "cuda":
    torch.backends.cudnn.conv.fp32_precision = "ieee"
    torch.backends.cuda.matmul.fp32_precision = "ieee"

with tempfile.TemporaryDirectory() as tmp:
    dest = Path(tmp) / "prediction"
    result = subprocess.run(
        [
            sys.executable,
            root / "tools/vitmatte.py",
            weights,
            dest,
            image,
            mask,
            "--device",
            device,
            "--passes",
            "1",
            "--decoder-tile",
            "256",
        ],
        check=False,
        text=True,
        capture_output=True,
        timeout=300,
    )
    assert result.returncode == 0, result.stderr
    report = json.loads((dest / "report.json").read_text())
    assert report["decoderTile"] == 256
    row = report["frames"][0]
    raw = dest / row["alpha"]
    assert row["sha256"] == sha256(raw.read_bytes()).hexdigest()
    p = np.load(raw, allow_pickle=False)
    assert p.dtype == np.float32 and p.flags.c_contiguous
    assert np.isfinite(p).all() and p.min() >= 0 and p.max() <= 1
    rgb = Image.open(image).convert("RGB")
    labels = Image.open(mask).convert("L")
    t = np.asarray(labels)
    assert p.shape == t.shape
    assert (p[t == 0] == 0).all() and (p[t == 255] == 1).all()
    processor = VitMatteImageProcessor.from_pretrained(weights, local_files_only=True)
    # Budget up to four copies of the stock global attention
    # score matrix. Keep the worker on the requested device, but
    # avoid running the reference out of VRAM on a small GPU.
    reference_device = device
    if device == "cuda":
        tokens = ((rgb.width + 31) // 32) * ((rgb.height + 31) // 32) * 4
        free, _ = torch.cuda.mem_get_info()
        if 4 * 12 * tokens * tokens * 4 + (1 << 30) > free:
            reference_device = "cpu"
    model = (
        VitMatteForImageMatting.from_pretrained(weights, local_files_only=True, weights_only=True)
        .to(reference_device)
        .eval()
    )
    # The wire format allows antialiased strokes. The reference model
    # expects a three-level label image, with every non-endpoint unknown.
    canonical = labels.point([0] + [128] * 254 + [255])
    x = processor(images=rgb, trimaps=canonical, return_tensors="pt").to(reference_device)
    with torch.inference_mode():
        ref = model(**x).alphas[0, 0, : rgb.height, : rgb.width].cpu().numpy()
    error = np.abs(p - ref)[(t != 0) & (t != 255)]
    assert error.mean() < 1e-5 and error.max() < 2e-4, (error.mean(), error.max())
    yy, xx = np.indices(p.shape)
    border = (
        ((xx % 256 < 4) | (xx % 256 >= 252) | (yy % 256 < 4) | (yy % 256 >= 252))
        & (t != 0)
        & (t != 255)
    )
    if border.any():
        assert np.abs(p - ref)[border].max() < 2e-4
    sys.path.insert(0, str(root / "tools"))
    from vitmatte import read_png

    for name, options in [("linear.png", {"gamma": 100000}), ("gray16.png", {"gray": True})]:
        from studio import png

        path = Path(tmp) / name
        sample = (128,) if "gray" in options else (123, 253, 22, 255)
        png(
            path,
            2,
            3,
            lambda x, y, value=sample: value,
            depth=16 if "gray" in options else 8,
            **options,
        )
        try:
            read_png(path, "gray" in options)
        except ValueError:
            continue
        raise AssertionError(name)
    print(
        f"{device} vs {reference_device} mean={error.mean():.9f}, max={error.max():.9f}, {p.shape}"
    )
