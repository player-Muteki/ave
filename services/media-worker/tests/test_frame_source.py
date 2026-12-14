"""The pinned SAM 2 predictor should keep at most the frame it asks for."""
from contextlib import nullcontext
from pathlib import Path
import sys
from types import SimpleNamespace

import numpy as np
from PIL import Image
import pytest

from sam2_shot import FramePrompt, Point, RgbFrames, track_shot


def test_reads_frames_on_demand_without_preloading_or_jpeg_conversion(monkeypatch, tmp_path):
    monkeypatch.chdir(tmp_path)
    # Use a sparse file and a spy to avoid allocating a whole video tensor.
    data = np.memmap("source.rgb", dtype="uint8", mode="w+", shape=(5000, 6, 10, 3))
    data[4173] = [127, 25, 91]
    captured = []

    def make_tensor(value):
        captured.append(value)
        return value

    monkeypatch.setitem(sys.modules, "torch", SimpleNamespace(from_numpy=make_tensor))
    frames = RgbFrames(data, 16)
    assert len(frames) == 5000 and not captured
    rgb = frames[4173]
    assert len(captured) == 1
    assert rgb.shape == (3, 16, 16) and rgb.dtype == np.float32
    expected = (np.array([127, 25, 91]) / 255 - [0.485, 0.456, 0.406]) / [0.229, 0.224, 0.225]
    np.testing.assert_allclose(rgb[:, 0, 0], expected, atol=1e-6)
    assert not data[0].any()
    data[4173] = 0
    assert not np.array_equal(frames[4173], rgb)
    with pytest.raises(IndexError):
        frames[len(frames)]


def test_initializes_a_single_warmup_image_and_replaces_the_cached_features(monkeypatch, tmp_path):
    monkeypatch.chdir(tmp_path)
    frames = RgbFrames(np.zeros((121, 14, 16, 3), dtype=np.uint8), 32)

    def init(video_path, offload_video_to_cpu, offload_state_to_cpu):
        assert offload_video_to_cpu and offload_state_to_cpu
        photos = list(Path(video_path).glob("*.jpg"))
        assert len(photos) == 1
        assert photos[0].resolve().parent.parent == tmp_path
        with Image.open(photos[0]) as image:
            assert image.size == (16, 14)
        return {"num_frames": 1, "video_width": 16, "video_height": 14,
                "images": [object()], "cached_features": {0: object()}}

    state = frames.initialize(init)
    assert state["num_frames"] == len(frames)
    assert state["images"] is frames and not state["cached_features"]
    assert not list(tmp_path.iterdir())


def test_multiple_prompts_track_both_directions_without_repeating_the_anchor(monkeypatch, tmp_path):
    monkeypatch.chdir(tmp_path)
    frames = np.zeros((5, 2, 3, 3), dtype=np.uint8)
    prompts = [FramePrompt(i, (Point(1, 1, True), Point(2, 0, False))) for i in (3, 2)]
    points = []

    # Exercise the actual propagation loop on CPU with tiny predictor outputs.
    class Tensor(np.ndarray):
        def to(self, dtype):
            return self.astype(dtype)

        def cpu(self):
            return self

        def numpy(self):
            return np.asarray(self)

    def prompt(state, **kwargs):
        assert state["num_frames"] == len(frames)
        np.testing.assert_array_equal(kwargs["labels"], [1, 0])
        points.append(kwargs["frame_idx"])

    def propagate(state, start_frame_idx, reverse):
        assert start_frame_idx == 2
        for i in (range(2, -1, -1) if reverse else range(2, state["num_frames"])):
            logits = np.full((1, 1, 2, 3), i - 1, dtype=np.float32).view(Tensor)
            yield i, [1], logits

    def autocast(device, dtype):
        assert device == "cuda" and dtype == "bfloat16"
        return nullcontext()

    monkeypatch.setitem(sys.modules, "torch", SimpleNamespace(
        inference_mode=nullcontext, autocast=autocast,
        bfloat16="bfloat16", uint8=np.uint8, isfinite=np.isfinite,
    ))
    predictor = SimpleNamespace(image_size=4, add_new_points_or_box=prompt, propagate_in_video=propagate,
                                init_state=lambda **_: dict(num_frames=1, video_height=2, video_width=3,
                                                            cached_features={}))
    results = list(track_shot(predictor, frames, len(frames), prompts))
    assert points == [3, 2]
    assert [i for i, _ in results] == [2, 3, 4, 1, 0]
    for i, mask in results:
        assert mask.shape == (2, 3) and mask.dtype == np.uint8
        assert (mask == (255 if i > 1 else 0)).all()
    with pytest.raises(ValueError, match="prompt"):
        list(track_shot(predictor, frames, len(frames), []))
