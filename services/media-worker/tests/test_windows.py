"""Carry only verified pixels over the model's temporal boundaries."""
import numpy as np
from PIL import Image

from generate_masked_shot import generate_windows


class RecordingSession:
    def __init__(self):
        self.calls = []

    def render(self, controls, masks, progress):
        self.calls.append((controls, masks))
        progress(1, 2)
        progress(2, 2)
        color = len(self.calls) * 40
        return [Image.new("RGB", im.size, (color, color, color)) for im in controls]


def test_holds_references_and_reuses_the_previous_context_without_a_second_edit():
    source = np.zeros((11, 30, 52, 3), dtype=np.uint8)
    labels = np.full((11, 30, 52), 255, dtype=np.uint8)
    labels[:, :, :26] = 0
    labels[6] = 0
    refs = {0: np.full_like(source[0], 190), 7: np.full_like(source[0], 200)}
    output = np.empty_like(source)
    session = RecordingSession()
    events = []
    count = generate_windows(source, labels, refs, output, 5, session, lambda *args: events.append(args))
    assert count == 8
    assert len(session.calls) == 3
    assert events == [(a, b, k, 2) for a, b in [(0, 5), (5, 9), (9, 11)] for k in (1, 2)]
    assert not output[:, :, :26].any()
    assert output[:, 12, 40, 0].tolist() == [190, 40, 40, 40, 40, 80, 0, 200, 80, 120, 120]
    # The first frame of a later window is context. Never inpaint it twice.
    for (controls, masks), level in zip(session.calls[1:], [40, 80], strict=True):
        assert controls[0].getpixel((650, 240)) == (level, level, level)
        assert not np.asarray(masks[0]).any()


def test_no_inference_when_all_visible_masks_are_keyframes():
    source = np.zeros((8, 30, 52, 3), dtype=np.uint8)
    labels = np.zeros((8, 30, 52), dtype=np.uint8)
    labels[1] = 255
    refs = {1: np.full_like(source[0], 191)}
    output = np.empty_like(source)
    session = RecordingSession()
    events = []
    count = generate_windows(source, labels, refs, output, 5, session, lambda *args: events.append(args))
    assert count == 0
    assert not session.calls and not events
    assert np.array_equal(output[1], refs[1])
    assert not output[2:].any()
