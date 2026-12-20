"""Optional, offline ViTMatte inference. Write one NPY coverage map per PNG pair."""

import argparse
import json
import os
import tempfile
import time
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from types import MethodType

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"

import numpy as np
import torch
from PIL import Image
from transformers import VitMatteConfig, VitMatteForImageMatting
from transformers.models.vitdet.modeling_vitdet import VitDetAttention, get_rel_pos

REPO = "hustvl/vitmatte-base-composition-1k"
REVISION = "bf486d01a7d9e3dbcc8400f7942835caf0eaf76e"
HASHES = {
    "config.json": "67d70e8cbd850adfde5714af6e1b4078cd266b8867a362cdf6023f1f9e045634",
    "pytorch_model.bin": "b2521bcc4b719fb24611c39605b6642162fd7502e69b3cc846506ca921757b41",
}


def verified(path):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 400_000_000:
        raise ValueError(f"missing or oversized {path.name}")
    data = path.read_bytes()
    if sha256(data).hexdigest() != HASHES[path.name]:
        raise ValueError(f"unexpected {path.name}, expected {REPO} revision {REVISION}")
    return data


def chunk_attention(self, hidden_state, output_attentions=False):
    """Keep full global context while bounding the temporary score matrix."""
    if output_attentions:
        raise ValueError("attention maps are unavailable during bounded-memory inference")
    batch, h, w, dim = hidden_state.shape
    n, groups = h * w, batch * self.num_heads
    qkv = self.qkv(hidden_state).view(batch, n, 3, self.num_heads, -1)
    q, k, v = qkv.permute(2, 0, 3, 1, 4).reshape(3, groups, n, -1).unbind()
    # Only queries are partitioned. Every row still attends to every key.
    grid = q.reshape(groups, h, w, -1)
    dr = torch.einsum("ghwc,hic->ghwi", grid, get_rel_pos(h, h, self.rel_pos_h))
    dc = torch.einsum("ghwc,wic->ghwi", grid, get_rel_pos(w, w, self.rel_pos_w))
    dr, dc = dr.reshape(groups, n, h, 1), dc.reshape(groups, n, 1, w)
    chunk = max(1, (64 << 20) // (groups * n * q.element_size()))
    output = torch.empty((groups, n, q.shape[-1]), dtype=q.dtype, device=q.device)
    for start in range(0, n, chunk):
        rows = slice(start, min(n, start + chunk))
        scores = torch.bmm(q[:, rows] * self.scale, k.transpose(1, 2))
        scores.view(groups, -1, h, w).add_(dr[:, rows]).add_(dc[:, rows])
        output[:, rows] = torch.bmm(scores.softmax(dim=-1), v)
        del scores
    result = output.view(batch, self.num_heads, n, -1).transpose(1, 2).reshape(batch, h, w, dim)
    return (self.proj(result),)


def load(weights, device):
    # TF32 chooses different convolution paths for different tile shapes.
    # Keep both stock and tiled decoders in IEEE FP32.
    if device == "cuda":
        torch.backends.cudnn.conv.fp32_precision = "ieee"
        torch.backends.cuda.matmul.fp32_precision = "ieee"
    cfg = VitMatteConfig.from_dict(json.loads(verified(weights / "config.json")))
    state = torch.load(
        BytesIO(verified(weights / "pytorch_model.bin")), weights_only=True, map_location="cpu"
    )
    with torch.device("meta"):
        net = VitMatteForImageMatting(cfg)
    net.load_state_dict(state, strict=True, assign=True)
    for module in net.modules():
        if isinstance(module, VitDetAttention) and module.rel_pos_h.shape[0] != 27:
            module.forward = MethodType(chunk_attention, module)
    return net.eval().to(device)


def read_png(path, gray):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 256 << 20:
        raise ValueError("expected a regular local PNG")
    blob = path.read_bytes()
    with Image.open(BytesIO(blob), formats=["PNG"]) as image:
        if max(image.size) > 32767 or image.width * image.height > 16777216 or image.n_frames != 1:
            raise ValueError("expected one PNG up to 16777216 pixels")
        if blob[24] > 8:
            raise ValueError("use an 8-bit inference proxy and retain the original for compositing")
        if not gray and (
            "icc_profile" in image.info or abs(image.info.get("gamma", 0.45455) - 0.45455) > 0.00001
        ):
            raise ValueError("supply a display-encoded sRGB inference proxy")
        if image.convert("RGBA").getchannel("A").getextrema()[0] != 255:
            raise ValueError("supply opaque images and trimaps")
        pixels = np.array(image.convert("L" if gray else "RGB"))
    return pixels, sha256(blob).hexdigest()


def predict(net, pixels, tile):
    """One global backbone, exact local decoding with a guard band."""
    h, w = pixels.shape[-2:]
    if not tile or max(h, w) <= tile:
        return net(pixel_values=pixels).alphas
    # The decoder only contains local convolutions, pointwise operations and
    # 2x bilinear upsampling. The 64 px halo exceeds the support of all four
    # fusion stages and the head. Keep origins aligned to the ViT stride.
    features = net.backbone(pixel_values=pixels).feature_maps[-1]
    if features.shape[-2:] != (h // 16, w // 16):
        raise ValueError("unexpected feature map stride")
    result = pixels.new_empty((1, 1, h, w))
    for y in range(0, h, tile):
        for x in range(0, w, tile):
            top, left = max(0, y - 64), max(0, x - 64)
            end_y, end_x = min(y + tile, h), min(x + tile, w)
            bottom, right = min(end_y + 64, h), min(end_x + 64, w)
            part = net.decoder(
                features[:, :, top // 16 : bottom // 16, left // 16 : right // 16],
                pixels[:, :, top:bottom, left:right],
            )
            result[:, :, y:end_y, x:end_x] = part[
                :, :, y - top : end_y - top, x - left : end_x - left
            ]
    return result


@torch.inference_mode()
def infer(net, rgb, labels, device, passes=1, decoder_tile=896):
    h, w = labels.shape
    if rgb.shape != (h, w, 3):
        raise ValueError("trimap and photo dimensions differ")
    # Canonicalize anti-aliased trimap boundaries as unknown. Keep endpoints exact.
    seeds = np.where(labels == 255, 255, np.where(labels == 0, 0, 128)).astype(np.uint8)
    if seeds.min() != 0 or seeds.max() != 255:
        raise ValueError("trimap needs both black background and white foreground")
    # Match the reference processor's float64 rescale followed by FP32
    # normalization. CUDA reciprocal multiplication can differ by one ULP.
    scaled = (np.arange(256, dtype=np.float64) * (1 / 255)).astype(np.float32)
    image = torch.from_numpy(((scaled - 0.5) * 2)[rgb]).permute(2, 0, 1)
    trimap = torch.from_numpy(scaled[seeds])
    x = torch.cat((image, trimap[None]), dim=0)[None].to(device)
    results = []
    for i in range(passes):
        dims = [axis for axis, bit in [(-1, 1), (-2, 2)] if i & bit]
        aug = x.flip(dims) if dims else x
        if i & 4:
            aug = aug.transpose(-1, -2)
        ah, aw = aug.shape[-2:]
        padded = torch.nn.functional.pad(aug, (0, (-aw) % 32, 0, (-ah) % 32))
        y = predict(net, padded.contiguous(), decoder_tile)[0, 0, :ah, :aw]
        if i & 4:
            y = y.transpose(-1, -2)
        results.append(y.flip(dims) if dims else y)
    coverage = torch.stack(results).mean(dim=0).contiguous().cpu().numpy()
    coverage[seeds == 0] = 0
    coverage[seeds == 255] = 1
    if not np.isfinite(coverage).all():
        raise ValueError("model returned non-finite coverage")
    return coverage


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("weights", type=Path)
    p.add_argument("output", type=Path)
    p.add_argument(
        "pairs", type=Path, nargs="+", help="image.png trimap.png [image2.png trimap2.png ...]"
    )
    p.add_argument("--device", choices=["cpu", "cuda"], default="cpu")
    p.add_argument("--passes", type=int, choices=[1, 2, 4, 8], default=1)
    p.add_argument(
        "--decoder-tile",
        type=int,
        default=896,
        help="local decode tile in pixels, 0 for full frame",
    )
    args = p.parse_args()
    if args.decoder_tile and (args.decoder_tile % 32 or not 128 <= args.decoder_tile <= 4096):
        p.error("decoder tile must be 0 or a multiple of 32 in [128,4096]")
    if len(args.pairs) % 2 or os.path.lexists(args.output):
        p.error("provide image/trimap pairs and a fresh output path")
    torch.set_num_threads(min(8, torch.get_num_threads()))
    model = load(args.weights, args.device)
    report = {
        "schema": "pixelweave.vitmatte/1",
        "repository": REPO,
        "revision": REVISION,
        "weights": HASHES,
        "device": args.device,
        "torch": str(torch.__version__),
        "passes": args.passes,
        "decoderTile": args.decoder_tile,
        "frames": [],
    }
    if args.device == "cuda":
        report["gpu"] = torch.cuda.get_device_name()
    with tempfile.TemporaryDirectory(dir=args.output.parent, prefix=".matte-") as tmp:
        folder = Path(tmp)
        for index, (image, trimap) in enumerate(zip(args.pairs[::2], args.pairs[1::2])):
            rgb, photo_hash = read_png(image, False)
            labels, mask_hash = read_png(trimap, True)
            if args.device == "cuda":
                torch.cuda.reset_peak_memory_stats()
            start = time.perf_counter()
            alpha = infer(model, rgb, labels, args.device, args.passes, args.decoder_tile)
            row = {
                "ms": (time.perf_counter() - start) * 1000,
                "index": index,
                "sourceSha256": photo_hash,
                "trimapSha256": mask_hash,
                "alpha": f"{index}.npy",
                "height": int(alpha.shape[0]),
                "width": int(alpha.shape[1]),
            }
            if args.device == "cuda":
                row["peakAllocatedBytes"] = torch.cuda.max_memory_allocated()
            dest = folder / row["alpha"]
            np.save(dest, alpha, allow_pickle=False)
            row["sha256"] = sha256(dest.read_bytes()).hexdigest()
            report["frames"].append(row)
        payload = (json.dumps(report, indent=2, allow_nan=False) + "\n").encode()
        (folder / "report.json").write_bytes(payload)
        if os.path.lexists(args.output):
            raise FileExistsError(args.output)
        folder.rename(args.output)
    print(
        json.dumps({"frames": len(report["frames"]), "reportSha256": sha256(payload).hexdigest()})
    )


if __name__ == "__main__":
    main()
