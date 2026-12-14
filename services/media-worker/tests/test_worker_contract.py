from fractions import Fraction
import json
import os
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest


def test_worker_exits_on_parent_pipe_loss_even_during_inference():
    root = Path(__file__).resolve().parents[1]
    script = """import sys, time
sys.path.insert(0, sys.argv[1])
from worker import read_request
assert read_request()["request"]["task"] == "generate"
print("active", flush=True)
time.sleep(6)
"""
    with subprocess.Popen([sys.executable, "-I", "-B", "-c", script, str(root)],
                          env={**os.environ, "AVE_PARENT_PIPE": "1"}, stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, text=True) as child:
        try:
            child.stdin.write(json.dumps({"request": {"task": "generate"}}) + "\n")
            child.stdin.flush()
            assert child.stdout.readline().strip() == "active"
            assert child.poll() is None
            child.stdin.close()
            assert child.wait(timeout=2) == 76
        finally:
            if child.poll() is None:
                child.kill()


def test_vace_manifest_contract():
    manifest_path = Path(__file__).resolve().parents[1] / "vace-1.3b.json"
    doc = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert len(doc["revision"]) == 40
    assert "model_index.json" in doc["files"]


@pytest.mark.parametrize("request_text", ["{}", "unparseable", '{"request":{"task":"detect-people"}}'])
def test_worker_rejects_bad_requests_before_model_loading(tmp_path, request_text):
    entry = Path(__file__).resolve().parents[1] / "worker.py"
    proc = subprocess.run(
        [sys.executable, "-I", "-B", str(entry)], input=request_text, cwd=tmp_path,
        env={**os.environ, "AVE_PARENT_PIPE": "0", "CUDA_VISIBLE_DEVICES": ""},
        capture_output=True, text=True, timeout=10,
    )
    assert proc.returncode == 1
    payload = json.loads(proc.stdout)
    assert payload == {"error": "INVALID_ARGUMENT"}
    assert not proc.stderr
    assert not list(tmp_path.iterdir())


def test_optional_shot_index_when_scenedetect_present():
    pytest.importorskip("scenedetect")
    from shot_index import Observation, detect_shots

    black = np.zeros((16, 16, 3), dtype=np.uint8)
    obs = [Observation(pts=i * 512, duration=512, bgr=black) for i in range(6)]
    shots = detect_shots(obs, Fraction(1, 12800))
    assert len(shots) >= 1
    assert shots[0].first_frame == 0
    assert shots[-1].stop_frame == 6


@pytest.mark.parametrize("order", [(2, 1, 0), (1, 0), (1, 1, 0), (-1, 0, 1)])
def test_segment_places_only_complete_unique_frames_on_the_source_grid(monkeypatch, tmp_path, order):
    from types import SimpleNamespace
    import sam2_shot
    from visual import segment

    monkeypatch.chdir(tmp_path)
    model = object()
    source = np.zeros((3, 4, 5, 3), dtype=np.uint8)
    point = {"x": 2, "y": 1, "foreground": True}
    spec = {"frames": 3, "request": {"task": "segment", "range": {"start": 90, "end": 93},
                                     "anchors": [{"frame": 91, "points": [point]}]}}

    def track(predictor, frames, count, prompts):
        assert predictor is model and frames is source and count == len(source)
        assert prompts == [sam2_shot.FramePrompt(1, (sam2_shot.Point(**point),))]
        for i in order:
            label = np.zeros(frames.shape[1:3], dtype=np.uint8)
            label[:, i] = 255
            yield i, label

    monkeypatch.setattr(sam2_shot, "verified_video_predictor", lambda: model)
    monkeypatch.setattr(sam2_shot, "track_shot", track)
    monkeypatch.setitem(sys.modules, "torch", SimpleNamespace(
        cuda=SimpleNamespace(mem_get_info=lambda: (2**31, 2**32))))
    if sorted(order) != list(range(len(source))):
        with pytest.raises(ValueError):
            segment(spec, source)
        return
    segment(spec, source)
    labels = np.fromfile("mask.gray", dtype=np.uint8).reshape(source.shape[:3])
    for i, label in enumerate(labels):
        assert (label[:, i] == 255).all() and np.count_nonzero(label) == len(label)
