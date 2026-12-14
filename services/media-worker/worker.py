"""AVE v2 local inference entry. All media paths are relative to the private job directory."""
import json
import os
from pathlib import Path
import sys

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parent))


def transcribe(spec):
    import soundfile as sf
    from faster_whisper import WhisperModel

    device = os.environ["AVE_ASR_DEVICE"]
    model = WhisperModel(os.environ["AVE_ASR_MODEL"], device=device, cpu_threads=4,
                         compute_type="float16" if device == "cuda" else "int8", local_files_only=True)
    # Passing a movie path to Whisper decodes the entire signal into RAM.
    # Decode bounded windows with context at both ends. A word belongs to the
    # window containing its midpoint, even when the audio straddles a seam.
    rate = 16000
    span, context = 120 * rate, 3 * rate
    language = spec["request"].get("language")
    with sf.SoundFile("audio.wav") as source, Path("transcript.json").open("w", encoding="utf-8") as output:
        if source.samplerate != rate or source.channels != 1 or source.frames <= 0:
            raise ValueError("Whisper expects nonempty 16 kHz mono")
        output.write('{"words":[')
        comma = ""
        for start in range(0, source.frames, span):
            first = max(0, start - context)
            end = min(source.frames, start + span)
            source.seek(first)
            samples = source.read(min(source.frames, end + context) - first, dtype="float32")
            segments, info = model.transcribe(samples, language=language, word_timestamps=True,
                                              vad_filter=True, condition_on_previous_text=False)
            offset = first / rate
            for segment in segments:
                for word in segment.words or []:
                    a, b = offset + float(word.start), offset + float(word.end)
                    if not word.word or not start / rate <= (a + b) / 2 < end / rate:
                        continue
                    language = language or info.language
                    output.write(comma + json.dumps({
                        "text": word.word, "start": a, "end": b,
                        "confidence": min(1.0, max(0.0, float(word.probability))),
                    }, ensure_ascii=False, allow_nan=False))
                    comma = ","
        output.write('],"language":' + json.dumps(language or info.language) + '}')


def separate(spec):
    import hashlib
    import numpy as np
    import soundfile as sf
    import torch
    from torchaudio.models import hdemucs_high

    model_path = Path(os.environ["AVE_DEMUCS_MODEL"])
    digest = hashlib.sha256()
    with model_path.open("rb") as stream:
        for block in iter(lambda: stream.read(8 << 20), b""):
            digest.update(block)
    if digest.hexdigest() != "a004b2790d73ffeaa535db458a1a79b539dfdbafbccc31f275d07e632ebd7816":
        raise ValueError("Unrecognized HDemucs checkpoint")
    model = hdemucs_high(sources=["drums", "bass", "other", "vocals"])
    model.load_state_dict(torch.load(model_path, weights_only=True, map_location="cpu"))
    model.eval()
    request = spec["request"]
    rate, span, overlap = 44100, 6 * 44100, 44100
    with sf.SoundFile("audio.wav") as source, sf.SoundFile(
            "result.wav", "w", samplerate=rate, channels=2, subtype="FLOAT") as output, torch.inference_mode():
        if source.samplerate != rate or source.channels != 2:
            raise ValueError("HDemucs expects 44.1 kHz stereo")
        previous = None
        for start in range(0, source.frames, span):
            source.seek(start)
            samples = source.read(span + overlap, dtype="float32", always_2d=True)
            wave = torch.from_numpy(samples.T.copy())
            mono = wave.mean(0)
            mean, std = mono.mean(), mono.std(unbiased=False).clamp_min(1e-6)
            padded = torch.nn.functional.pad((wave - mean) / std, (0, max(0, rate - len(samples))))
            output_stems = model(padded[None])[0, :, :, :len(samples)] * std
            vocals = output_stems[-1]
            if request["task"] == "enhance":
                mix = vocals + 0.12 * (wave - vocals)
            elif request.get("stem") == "accompaniment":
                mix = wave - vocals
            else:
                mix = vocals
            values = mix.T.contiguous().numpy()
            if not np.isfinite(values).all():
                raise ValueError("Nonfinite model samples")
            if previous is not None:
                n = min(len(previous), len(values))
                t = np.linspace(0, 1, n, dtype="float32")[:, None]
                values[:n] = previous[:n] * (1 - t) + values[:n] * t
            output.write(values[:span])
            previous = values[span:].copy()


def read_request():
    if os.environ.get("AVE_PARENT_PIPE") != "1":
        return json.load(sys.stdin)
    import threading

    line = sys.stdin.buffer.readline()
    if not line.endswith(b"\n"):
        raise EOFError("daemon disconnected")

    def watch_parent():
        # A single request owns this process. The daemon keeps stdin open
        # until exit. Read the descriptor directly to avoid locking buffered
        # stdio during normal Python interpreter shutdown.
        try:
            os.read(0, 1)
        finally:
            os._exit(76)

    threading.Thread(target=watch_parent, daemon=True).start()
    return json.loads(line)


def main():
    try:
        spec = read_request()
        task = spec["request"]["task"]
        if task not in ("enhance", "separate", "transcribe", "segment", "generate", "relight"):
            raise ValueError("unknown task")
    except (KeyError, TypeError, ValueError):
        # Reject obsolete or malformed requests before importing a model runtime.
        print(json.dumps({"error": "INVALID_ARGUMENT"}))
        raise SystemExit(1) from None
    if task in ("enhance", "separate"):
        return separate(spec)
    if task == "transcribe" and os.environ["AVE_ASR_DEVICE"] == "cpu":
        return transcribe(spec)

    if __package__:
        from .memory_budget import monitor_cuda, speech_cuda
    else:
        from memory_budget import monitor_cuda, speech_cuda

    if task == "transcribe":
        size = (Path(os.environ["AVE_ASR_MODEL"]) / "model.bin").stat().st_size
        with monitor_cuda(speech_cuda(size)):
            return transcribe(spec)

    import torch
    if __package__:
        from .visual import process
    else:
        from visual import process
    if not torch.cuda.is_available():
        raise RuntimeError("CUDA is unavailable")
    with monitor_cuda(torch.cuda.mem_get_info):
        return process(spec)


if __name__ == "__main__":
    try:
        main()
    except MemoryError:
        raise SystemExit(75) from None
    except RuntimeError as exc:
        torch = sys.modules.get("torch")
        if torch is not None and isinstance(exc, torch.OutOfMemoryError):
            raise SystemExit(75) from None
        raise
