"""Word timing and bounded input memory for long-form transcription."""
import json
import sys
from types import SimpleNamespace

import pytest

from worker import transcribe


class Audio:
    samplerate = 16000
    channels = 1
    frames = samplerate * 243

    def __init__(self, path):
        assert path == "audio.wav"

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass

    def seek(self, sample):
        self.first = sample

    def read(self, count, dtype):
        assert dtype == "float32"
        assert 0 < count <= 126 * self.samplerate
        assert self.first + count <= self.frames
        return self.first / self.samplerate, count / self.samplerate


def run(monkeypatch, tmp_path, model):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("AVE_ASR_MODEL", "local")
    monkeypatch.setenv("AVE_ASR_DEVICE", "cpu")
    monkeypatch.setitem(sys.modules, "soundfile", SimpleNamespace(SoundFile=Audio))
    monkeypatch.setitem(sys.modules, "faster_whisper", SimpleNamespace(WhisperModel=lambda *_a, **_k: model))
    transcribe({"request": {}})
    return json.loads((tmp_path / "transcript.json").read_text())


def test_long_audio_uses_overlapping_windows_with_unique_word_ownership(monkeypatch, tmp_path):
    calls = []
    events = [(0, "开头"), (119.8, "交界"), (120.4, "下一个"), (239, "结尾"), (242, "尾声")]

    def infer(audio, language, word_timestamps, condition_on_previous_text, vad_filter):
        assert word_timestamps and vad_filter and not condition_on_previous_text
        assert language == ("zh" if calls else None)
        first, duration = audio
        calls.append(audio)
        words = [SimpleNamespace(word=word, start=start - first, end=start - first + .4, probability=.95)
                 for start, word in events if first <= start < first + duration]
        return iter([SimpleNamespace(words=words)]), SimpleNamespace(language="zh")

    result = run(monkeypatch, tmp_path, SimpleNamespace(transcribe=infer))
    assert calls == [(0, 123), (117, 126), (237, 6)]
    assert result["language"] == "zh"
    assert [w["text"] for w in result["words"]] == [word for _, word in events]
    assert [w["start"] for w in result["words"]] == pytest.approx([t for t, _ in events])
    assert result["words"][-1]["end"] == pytest.approx(242.4)


def test_rejects_mismatched_speech_audio_before_inference(monkeypatch, tmp_path):
    monkeypatch.setattr(Audio, "channels", 2)
    with pytest.raises(ValueError, match="mono"):
        run(monkeypatch, tmp_path, object())
