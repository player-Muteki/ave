"""Generate the P0 baseline media. Only generators, expected mappings and digests
are committed; every pixel and sample is produced at test time.

Source A and B are frame-identifiable: a 16x16 patch at the top-left corner
encodes the absolute source frame ordinal as a 24-bit RGB value, so any output
frame can be traced back to the exact source frame it came from.
"""
from __future__ import annotations

import struct
from hashlib import sha256
from pathlib import Path

WIDTH, HEIGHT = 160, 90
PATCH = 16
FPS = 25
AUDIO_RATE = 48000
SAMPLES_PER_FRAME = AUDIO_RATE // FPS


def frame_bytes(ordinal: int, seed: int) -> bytes:
    """One source frame. The corner patch carries `ordinal`; the rest is a
    seed-specific colour card so A and B stay visually distinguishable."""
    buffer = bytearray(WIDTH * HEIGHT * 3)
    r, g, b = (ordinal >> 16) & 255, (ordinal >> 8) & 255, ordinal & 255
    for y in range(HEIGHT):
        for x in range(WIDTH):
            offset = (y * WIDTH + x) * 3
            if y < PATCH and x < PATCH:
                buffer[offset], buffer[offset + 1], buffer[offset + 2] = r, g, b
            else:
                buffer[offset] = (x * 255) // WIDTH
                buffer[offset + 1] = (y * 255) // HEIGHT
                buffer[offset + 2] = (ordinal * (seed + 1)) % 256
    return bytes(buffer)


def audio_bytes(frames: int) -> bytes:
    """A pulse train: one full-scale impulse on every frame boundary, so the
    audio position of any output frame is verifiable by sample index."""
    out = bytearray()
    for n in range(frames * SAMPLES_PER_FRAME):
        value = 24000 if n % SAMPLES_PER_FRAME == 0 else 0
        out += struct.pack("<h", value)
    return bytes(out)


def source_video(frames: int, seed: int) -> bytes:
    return b"".join(frame_bytes(i, seed) for i in range(frames))


def patch_ordinal(pixels: bytes) -> int:
    """Read the source-frame ordinal out of a decoded output frame."""
    r, g, b = pixels[0], pixels[1], pixels[2]
    return (r << 16) | (g << 8) | b


def digest(data: bytes) -> str:
    return sha256(data).hexdigest()
