"""Track one object in presentation order using RGB working frames or a JPEG fixture."""
from dataclasses import dataclass
import hashlib
from math import isfinite
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

import numpy as np
from PIL import Image

TINY = "7402e0d864fa82708a20fbd15bc84245c2f26dff0eb43a4b5b93452deb34be69"
REVISION = "2b90b9f5ceec907a1c18123530e92e794ad901a4"


def verified_video_predictor():
    import torch

    source = Path(os.environ["AVE_SAM2_SOURCE"]).resolve(strict=True)
    weights = Path(os.environ["AVE_SAM2_WEIGHTS"]).resolve(strict=True)
    head = subprocess.check_output(["git", "-C", source, "rev-parse", "HEAD"], timeout=10).decode().strip()
    changes = subprocess.check_output(["git", "-C", source, "status", "--porcelain"], timeout=10)
    digest = hashlib.sha256()
    with weights.open("rb") as stream:
        for chunk in iter(lambda: stream.read(8 << 20), b""):
            digest.update(chunk)
    if head != REVISION or changes or digest.hexdigest() != TINY:
        raise ValueError("SAM2 source or weights differ from the configured Tiny profile")
    if not torch.cuda.is_available() or not torch.cuda.is_bf16_supported():
        raise RuntimeError("SAM2 Tiny preview requires BF16-capable CUDA")
    sys.path.insert(0, str(source))
    from sam2.build_sam import build_sam2_video_predictor
    predictor = build_sam2_video_predictor("configs/sam2.1/sam2.1_hiera_t.yaml", str(weights))
    predictor.fill_hole_area = 0
    return predictor


class RgbFrames:
    """Lazy equivalent of SAM 2's normalized NCHW video for a disk-backed RGB source."""

    def __init__(self, rgb, size):
        if (rgb.ndim != 4 or rgb.shape[3] != 3 or min(rgb.shape) <= 0 or
                rgb.dtype != np.uint8 or type(size) is not int or size <= 0):
            raise ValueError("invalid RGB source or predictor size")
        self.rgb = rgb
        self.size = size

    def __len__(self):
        return len(self.rgb)

    def __getitem__(self, index):
        import torch

        image = Image.fromarray(self.rgb[index]).resize((self.size, self.size))
        pixels = np.array(image, dtype=np.float32)
        pixels /= 255
        pixels -= np.array([0.485, 0.456, 0.406], np.float32)
        pixels /= np.array([0.229, 0.224, 0.225], np.float32)
        return torch.from_numpy(np.ascontiguousarray(pixels.transpose(2, 0, 1)))

    def initialize(self, init):
        # The pinned predictor accepts a path and eagerly decodes its entire
        # contents. Let it build its own state with one warmup image. Discard
        # its feature cache so *all* predictions come from the exact RGB frames.
        with TemporaryDirectory(dir=".") as folder:
            Image.fromarray(self.rgb[0]).save(Path(folder) / "0.jpg", quality=98, subsampling=0)
            state = init(video_path=folder, offload_video_to_cpu=True, offload_state_to_cpu=True)
        if (state["num_frames"], state["video_height"], state["video_width"]) != (1, *self.rgb.shape[1:3]):
            raise RuntimeError("predictor geometry does not match warmup")
        state["cached_features"].clear()
        state["images"] = self
        state["num_frames"] = len(self)
        return state


@dataclass(frozen=True)
class Point:
    x: float
    y: float
    foreground: bool


@dataclass(frozen=True)
class FramePrompt:
    frame: int
    points: tuple[Point, ...]


def _jpeg_size(frames, count):
    # SAM 2 sorts JPEG filenames numerically and silently compacts gaps.
    paths = sorted(p for p in frames.iterdir() if p.suffix.lower() in {".jpeg", ".jpg"})
    if sorted(int(p.stem) for p in paths) != list(range(count)):
        raise ValueError("shot frames must be numbered from zero without gaps")
    sizes = set()
    for path in paths:
        with Image.open(path) as image:
            sizes.add(image.size)
    if len(sizes) != 1:
        raise ValueError("shot frame sizes differ")
    return sizes.pop()


def track_shot(predictor, frames: Path | np.ndarray, count: int, prompts: list[FramePrompt]):
    """Yield (shot-local frame index, uint8 0/255 mask) in propagation order.

    The caller binds frames to the presentation index. Consume the entire
    iterator before publishing a candidate mask revision.
    """
    import torch

    if not prompts or type(count) is not int or count <= 0:
        raise ValueError("a nonempty shot and a prompt are required")
    for prompt in prompts:
        if type(prompt.frame) is not int or not 0 <= prompt.frame < count:
            raise ValueError("anchor outside shot")
        if not any(p.foreground for p in prompt.points):
            raise ValueError("a foreground point is required")
    source = None
    if isinstance(frames, np.ndarray):
        source = RgbFrames(frames, predictor.image_size)
        if len(source) != count:
            raise ValueError("RGB source length does not match shot")
        height, width = frames.shape[1:3]
    else:
        width, height = _jpeg_size(frames, count)
    for prompt in prompts:
        for point in prompt.points:
            if (type(point.foreground) is not bool or not isfinite(point.x) or not isfinite(point.y)
                    or not 0 <= point.x < width or not 0 <= point.y < height):
                raise ValueError("invalid prompt in shot pixel coordinates")

    # Keep torch's thread-local inference/autocast scopes inside model calls.
    # A generator suspended at yield must not change its caller's torch mode.
    def infer(call, *args, **kwargs):
        with torch.inference_mode(), torch.autocast("cuda", dtype=torch.bfloat16):
            return call(*args, **kwargs)

    if source is not None:
        state = infer(source.initialize, predictor.init_state)
    else:
        state = infer(predictor.init_state, video_path=str(frames), offload_video_to_cpu=True,
                      offload_state_to_cpu=True)
    if (state["num_frames"], state["video_width"], state["video_height"]) != (count, width, height):
        raise RuntimeError("predictor geometry does not match shot")
    for prompt in prompts:
        infer(predictor.add_new_points_or_box, state, frame_idx=prompt.frame, obj_id=1,
              points=np.array([(p.x, p.y) for p in prompt.points], dtype=np.float32),
              labels=np.array([p.foreground for p in prompt.points], dtype=np.int32),
              clear_old_points=True)
    anchor = min(p.frame for p in prompts)
    for reverse in (False, True):
        if reverse and anchor == 0:
            break
        result = predictor.propagate_in_video(state, start_frame_idx=anchor, reverse=reverse)
        expected = range(anchor, -1, -1) if reverse else range(anchor, count)
        for idx in expected:
            item = infer(next, result, None)
            if item is None:
                raise RuntimeError("missing tracked frame")
            frame, objects, logits = item
            if frame != idx or list(objects) != [1] or tuple(logits.shape) != (1, 1, height, width):
                raise RuntimeError("mask does not match requested object or frame")
            if not torch.isfinite(logits).all().item():
                raise RuntimeError("invalid mask logits")
            if not (reverse and idx == anchor):
                yield idx, (logits[0, 0] > 0).to(torch.uint8).cpu().numpy() * 255
        if infer(next, result, None) is not None:
            raise RuntimeError("extra tracked frame")
