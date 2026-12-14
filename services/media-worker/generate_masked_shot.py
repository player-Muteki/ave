"""Temporal inpainting with local Wan VACE. The Daemon verifies the returned RGB raster."""
import os
from pathlib import Path

import numpy as np

if __package__:
    from .memory_budget import check_cuda, vace_capacity
    from .vace_model import verify_model
    from .vace_shot import VaceCanvas, VaceSession, windows
else:
    from memory_budget import check_cuda, vace_capacity
    from vace_model import verify_model
    from vace_shot import VaceCanvas, VaceSession, windows


def generate_windows(source, labels, refs, output, capacity, session, progress):
    height, width = source.shape[1:3]
    canvas = VaceCanvas((width, height), (832, 480))
    inferred = 0
    for first, start, end in windows(len(source), capacity):
        pending = {i for i in range(start, end) if i not in refs and labels[i].any()}
        if pending:
            # The protected part of the previous output is already identical to
            # the source. Reuse that exact image as context across windows.
            controls, masks = [], []
            for i in range(first, end):
                rgb = source[i]
                if i < start:
                    rgb = output[i]
                elif i in refs:
                    rgb = np.where((labels[i] != 0)[..., None], refs[i], rgb)
                allowed = (labels[i] != 0) & (i in pending)
                control, mask, _ = canvas.condition(rgb, labels[i], allowed)
                controls.append(control)
                masks.append(mask)
            generated = session.render(controls, masks, lambda k, n: progress(start, end, k, n))
            inferred += len(pending)
        for i in range(start, end):
            output[i] = source[i]
            patch = canvas.restore(generated[i - first]) if i in pending else refs.get(i)
            if patch is not None:
                np.copyto(output[i], patch, where=(labels[i] != 0)[..., None])
    return inferred


def generate(spec, source, budget):
    import torch

    model = Path(os.environ["AVE_VACE_MODEL"])
    verify_model(model)
    request = spec["request"]
    width, height = spec["width"], spec["height"]
    labels = np.memmap("mask.gray", np.uint8, "r", shape=source.shape[:3])
    candidate = np.memmap("candidate.rgb", np.uint8, "w+", shape=source.shape)
    refs = {entry["frame"] - request["range"]["start"]: np.memmap(
        f"reference-{i}.rgb", np.uint8, "r", shape=(height, width, 3))
        for i, entry in enumerate(request.get("references", []))}
    capacity = vace_capacity(budget)
    session = VaceSession(
        model, Path.cwd(), prompt=request["prompt"],
        negative_prompt="flicker, ghosting, jitter, inconsistent shadows, artifacts",
        seed=request.get("seed", 0), steps=20, budget=budget)

    def progress(start, end, step, total):
        check_cuda(torch.cuda)
        print("AVE1", start, end, step, total, flush=True)

    count = generate_windows(source, labels, refs, candidate, capacity, session, progress)
    candidate.flush()
    print("AVE1 done", count, flush=True)
