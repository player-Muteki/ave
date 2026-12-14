"""Frame-domain adapters. The Daemon independently checks every returned mask or RGB byte."""
import numpy as np

if __package__:
    from .memory_budget import configure_cuda, check_cuda
else:
    from memory_budget import configure_cuda, check_cuda


def segment(spec, source):
    import torch

    if __package__:
        from .sam2_shot import Point, FramePrompt, track_shot, verified_video_predictor
    else:
        from sam2_shot import Point, FramePrompt, track_shot, verified_video_predictor

    request = spec["request"]
    start = request["range"]["start"]
    prompts = [FramePrompt(anchor["frame"] - start, tuple(Point(**point) for point in anchor["points"]))
               for anchor in request.get("anchors", [])]
    model = verified_video_predictor()
    labels = np.memmap("mask.gray", np.uint8, "w+", shape=source.shape[:3])
    seen = set()
    for index, label in track_shot(model, source, spec["frames"], prompts):
        check_cuda(torch.cuda)
        if type(index) is not int or not 0 <= index < len(source) or index in seen:
            raise ValueError("Invalid or duplicate prediction index")
        seen.add(index)
        labels[index] = label
    if len(seen) != len(source):
        raise ValueError("Incomplete tracking")
    labels.flush()


def process(spec):
    import torch

    budget = configure_cuda(torch.cuda, spec["request"]["task"])
    source = np.memmap("source.rgb", np.uint8, "r", shape=(spec["frames"], spec["height"], spec["width"], 3))
    if spec["request"]["task"] == "segment":
        segment(spec, source)
    else:
        if __package__:
            from .generate_masked_shot import generate
        else:
            from generate_masked_shot import generate
        generate(spec, source, budget)
