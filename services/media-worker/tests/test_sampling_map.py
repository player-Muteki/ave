from fractions import Fraction
import hashlib
import json

import pytest

from sampling_map import FrameSpan, sample_index_shot, sample_shot


def _build_index_bytes(frame_count: int = 12):
    source_sha = "a" * 64
    frames = [
        {
            "stream_index": 0,
            "media_type": "video",
            "pts": str(i * 512),
            "duration": "512",
        }
        for i in range(frame_count)
    ]
    doc = {
        "schemaVersion": "video.presentation-index/v2",
        "sourceSha256": source_sha,
        "streams": [
            {
                "streamUid": "v-0",
                "streamIndex": 0,
                "kind": "video",
                "timeBase": {"num": "1", "den": "12800"},
            }
        ],
        "frames": frames,
    }
    raw = json.dumps(doc).encode("utf-8")
    return raw, hashlib.sha256(raw).hexdigest(), source_sha


def test_sample_shot_cfr_exact_mapping():
    spans = tuple(FrameSpan(pts=i * 512, duration=512) for i in range(9))
    idx_hash = "b" * 64
    smap = sample_shot(spans, Fraction(1, 12800), Fraction(25, 1), idx_hash)
    assert smap.sample_to_source == tuple(range(9))
    assert smap.source_to_samples() == tuple((i,) for i in range(9))


@pytest.mark.parametrize("start", [0, 1])
def test_sample_index_preserves_selected_timestamps_and_rate(start):
    raw, idx_hash, src_hash = _build_index_bytes()
    smap = sample_index_shot(
        raw, index_sha256=idx_hash, source_sha256=src_hash, stream_uid="v-0",
        first=start, stop=start + 9, rate=Fraction(25, 1),
    )
    assert smap.sample_rate == Fraction(25, 1)
    assert smap.sample_to_source == tuple(range(9))
    assert smap.source_to_samples() == tuple((i,) for i in range(9))
    assert smap.source_frames == tuple(FrameSpan(i * 512, 512) for i in range(start, start + 9))


def test_sample_index_rejects_wrong_document_even_with_matching_hash():
    raw = b"{}"
    with pytest.raises(ValueError, match="wrong index version or source digest"):
        sample_index_shot(raw, index_sha256=hashlib.sha256(raw).hexdigest(),
                          source_sha256="a" * 64, stream_uid="v-0", first=0, stop=9, rate=Fraction(25))


def test_sample_index_rejects_digest_mismatch():
    raw, _idx_hash, src_hash = _build_index_bytes()
    with pytest.raises(ValueError, match="digest mismatch"):
        sample_index_shot(
            raw,
            index_sha256="0" * 64,
            source_sha256=src_hash,
            stream_uid="v-0",
            first=0,
            stop=9,
            rate=Fraction(25, 1),
        )
