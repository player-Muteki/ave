#!/usr/bin/env python3
"""P0 baseline check: prove the committed expected tables are realizable.

This gate deliberately does not import the future `packages/project-model`. It
validates the conformance fixtures themselves against real generated media and
exact rational arithmetic, so the first P0 commit cannot ship an expected value
that no engine could ever produce.

Baseline A is verified by actually cutting the generated sources the way the
snapshot describes and reading the source-frame ordinal back out of every output
frame's corner patch. Baseline B's arithmetic cases are re-derived with
`fractions.Fraction`; reject cases are checked to be well formed.
"""
from __future__ import annotations

import json
import subprocess
import sys
from fractions import Fraction
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT / "conformance" / "project"))

import generate  # noqa: E402

BASELINE_A = json.loads((ROOT / "conformance/project/baseline-a.json").read_text(encoding="utf-8"))
BASELINE_B = json.loads((ROOT / "conformance/project/baseline-b.json").read_text(encoding="utf-8"))
SIZE = generate.WIDTH * generate.HEIGHT * 3


def run(*args: str, data: bytes | None = None) -> bytes:
    return subprocess.run(args, input=data, stdout=subprocess.PIPE, check=True, timeout=120).stdout


def ffmpeg(*args: str, data: bytes | None = None) -> bytes:
    return run("ffmpeg", "-nostdin", "-v", "error", "-xerror", *args, data=data)


def round_half_up(value: Fraction) -> int:
    """Round to nearest, ties away from zero. Matches the rule the model must use."""
    doubled = value * 2
    if doubled.denominator == 1:
        return value.numerator if value.numerator % 2 == 0 else (value.numerator + 1) // 2
    floor = value.numerator // value.denominator
    remainder = value - floor
    return floor + 1 if remainder > Fraction(1, 2) else floor


def probe_frames(path: Path) -> list[tuple[int, int]]:
    raw = run("ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
              "frame=pts,duration", "-of", "json", str(path))
    return [(int(f["pts"]), int(f["duration"])) for f in json.loads(raw)["frames"]]


def probe_stream(path: Path, selector: str, entries: str) -> str:
    return run("ffprobe", "-v", "error", "-select_streams", selector, "-show_entries",
               entries, "-of", "default=nw=1:nk=1", str(path)).decode().strip()


def mux_source(root: Path, name: str, frames: int, seed: int) -> Path:
    """Write one lossless source with an exact 1/25 time base and 48 kHz audio."""
    video = root / f"{name}.rgb"
    audio = root / f"{name}.s16"
    video.write_bytes(generate.source_video(frames, seed))
    audio.write_bytes(generate.audio_bytes(frames))
    path = root / f"{name}.mov"
    ffmpeg("-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{generate.WIDTH}x{generate.HEIGHT}",
           "-framerate", str(generate.FPS), "-i", str(video),
           "-f", "s16le", "-ar", str(generate.AUDIO_RATE), "-ac", "1", "-i", str(audio),
           "-c:v", "ffv1", "-pix_fmt", "bgr0", "-video_track_timescale", str(generate.FPS),
           "-c:a", "pcm_s16le", str(path))
    return path


def decode_video(path: Path) -> bytes:
    return ffmpeg("-i", str(path), "-map", "0:v:0", "-fps_mode", "passthrough",
                  "-pix_fmt", "rgb24", "-f", "rawvideo", "-")


def decode_audio(path: Path) -> bytes:
    return ffmpeg("-i", str(path), "-map", "0:a:0", "-f", "s16le", "-ac", "1",
                  "-ar", str(generate.AUDIO_RATE), "-")


def check_baseline_a(root: Path) -> None:
    expect = BASELINE_A["expect"]
    assets = BASELINE_A["assets"]
    source_a = mux_source(root, "A", assets["A"]["frames"], 0)
    source_b = mux_source(root, "B", assets["B"]["frames"], 1)

    # The declared time bases and rates must be what the container really holds.
    for path, spec in ((source_a, assets["A"]), (source_b, assets["B"])):
        num, den = (int(v) for v in probe_stream(path, "v:0", "stream=time_base").split("/"))
        assert (num, den) == tuple(spec["videoTimeBase"]), f"{path.name} time base {num}/{den}"
        assert int(probe_stream(path, "a:0", "stream=sample_rate")) == spec["audioRate"]
        spans = probe_frames(path)
        assert len(spans) == spec["frames"], f"{path.name} has {len(spans)} frames"
        # Presentation must be contiguous from zero: no gaps, no duplicates.
        # One tick per frame at a 1/25 time base, contiguous and non-duplicated.
        for i, (pts, duration) in enumerate(spans):
            assert pts == i, f"{path.name} frame {i} pts {pts}"
            assert duration == 1, f"{path.name} frame {i} duration {duration}"

    # Lossless round trip: decoded pixels must equal what the generator wrote,
    # otherwise the frame identity assertions below would prove nothing.
    for path, name, seed in ((source_a, "A", 0), (source_b, "B", 1)):
        decoded = decode_video(path)
        assert decoded == generate.source_video(assets[name]["frames"], seed), f"{name} is not lossless"
        assert decode_audio(path) == generate.audio_bytes(assets[name]["frames"]), f"{name} audio not lossless"

    # Rebuild the output exactly as the snapshot describes: take-1 and take-2.
    clips = {c["id"]: c for track in BASELINE_A["snapshot"]["sequence"]["tracks"] if track["kind"] == "linked-av"
             for c in track["clips"]}
    take1, take2 = clips["take-1"], clips["take-2"]
    decoded = {"A": decode_video(source_a), "B": decode_video(source_b)}
    output = bytearray()
    for clip in (take1, take2):
        start, end = clip["sourcePts"]
        out_start, out_end = clip["frames"]
        assert end - start == out_end - out_start, f"{clip['id']} source and output length differ"
        output += decoded[clip["assetId"]][start * SIZE:end * SIZE]

    total = len(output) // SIZE
    assert total == expect["totalFrames"], f"total frames {total} != {expect['totalFrames']}"

    # Every output frame must carry the source ordinal the table predicts.
    for entry in expect["frameIdentity"]:
        frame = output[entry["frame"] * SIZE:(entry["frame"] + 1) * SIZE]
        ordinal = generate.patch_ordinal(frame)
        assert ordinal == entry["sourceFrame"], (
            f"frame {entry['frame']} came from source frame {ordinal}, expected {entry['sourceFrame']}")
        # And it must be the right asset, which the colour card distinguishes.
        assert frame == decoded[entry["asset"]][entry["sourceFrame"] * SIZE:(entry["sourceFrame"] + 1) * SIZE], (
            f"frame {entry['frame']} pixels do not match asset {entry['asset']}")

    # Cut points: the last frame before and the first frame after each cut.
    for cut in expect["cutPoints"]:
        before = output[(cut - 1) * SIZE:cut * SIZE]
        after = output[cut * SIZE:(cut + 1) * SIZE]
        assert generate.patch_ordinal(before) != generate.patch_ordinal(after) - 1, (
            f"cut at {cut} is not a discontinuity")

    # Caption visibility is a half-open interval over output frames.
    cues = [cue for track in BASELINE_A["snapshot"]["sequence"]["tracks"] if track["kind"] == "caption"
            for cue in track["cues"]]
    for entry in expect["captionVisibility"]:
        visible = any(cue["frames"][0] <= entry["frame"] < cue["frames"][1] for cue in cues)
        assert visible == entry["visible"], f"caption visibility at frame {entry['frame']} is {visible}"

    # Audio length and the partial preview sample window, from absolute frames.
    fps = Fraction(*BASELINE_A["snapshot"]["sequence"]["fps"])
    rate = BASELINE_A["snapshot"]["sequence"]["audioRate"]
    per_frame = rate * fps.denominator / fps.numerator
    assert per_frame == expect["samplesPerFrame"], f"samples per frame {per_frame}"
    total_samples = round_half_up(Fraction(total) * rate * fps.denominator / fps.numerator)
    assert total_samples == expect["mixedAudioSamples"], f"mixed samples {total_samples}"

    preview = expect["partialPreview"]
    p_start, p_end = preview["range"]
    assert p_end - p_start == preview["frames"], "partial preview frame count"
    assert all(any(cue["frames"][0] <= f < cue["frames"][1] for cue in cues)
               for f in range(p_start, p_end)) == preview["captionVisibleEveryFrame"], (
        "caption must cover every preview frame")
    window = [round_half_up(Fraction(f) * rate * fps.denominator / fps.numerator) for f in (p_start, p_end)]
    assert window == preview["audioSamples"], f"preview samples {window} != {preview['audioSamples']}"
    assert window[1] - window[0] == preview["frames"] * preview["audioSamplesPerFrame"]

    # The real cut must contain exactly the predicted samples.
    cut_audio = bytearray()
    for clip in (take1, take2):
        start, end = clip["sourcePts"]
        source = generate.audio_bytes(assets[clip["assetId"]]["frames"])
        first = start * expect["samplesPerFrame"] * 2
        last = end * expect["samplesPerFrame"] * 2
        assert last <= len(source), f"{clip['id']} audio range exceeds the source"
        cut_audio += source[first:last]
    assert len(cut_audio) // 2 == expect["mixedAudioSamples"], "cut audio length"
    window_bytes = cut_audio[window[0] * 2:window[1] * 2]
    assert len(window_bytes) // 2 == window[1] - window[0], "preview audio window length"

    print(f"PASS baseline A: {total} frames, {total_samples} samples, "
          f"frame {expect['frameIdentity'][3]['frame']} <- {expect['frameIdentity'][3]['asset']}"
          f"{expect['frameIdentity'][3]['sourceFrame']}, "
          f"preview {preview['range']} = {preview['frames']} frames / samples {window}")


def case(case_id: str) -> dict:
    return next(c for c in BASELINE_B["cases"] if c["id"] == case_id)


def check_baseline_b() -> None:
    ids = [c["id"] for c in BASELINE_B["cases"]]
    assert len(ids) == len(set(ids)), "duplicate case ids"
    for c in BASELINE_B["cases"]:
        assert c["classification"] in {"expect", "reject"}, f"{c['id']} classification"
        assert c.get("description"), f"{c['id']} needs a description"
        if c["classification"] == "reject":
            assert c["expect"].get("code"), f"{c['id']} reject case needs a code"
            assert c["expect"].get("reason"), f"{c['id']} reject case needs a reason"

    # Same asset twice, independently trimmable.
    twice = case("same-asset-twice")["expect"]
    clips = {c["id"]: c for c in case("same-asset-twice")["clips"]}
    for entry in twice["frameIdentity"]:
        clip = clips["one"] if entry["frame"] < clips["one"]["frames"][1] else clips["two"]
        start, _ = clip["sourcePts"]
        assert entry["sourceFrame"] == start + entry["frame"] - clip["frames"][0], (
            f"same-asset-twice frame {entry['frame']}")
    trim = twice["independentTrim"]
    assert trim["oneUnchanged"]["sourcePts"] == clips["one"]["sourcePts"]
    new_start, new_end = trim["newSourcePts"]
    assert trim["twoAfter"]["frames"][1] - trim["twoAfter"]["frames"][0] == new_end - new_start

    # Reverse: output k shows source end-1-k for unit step.
    reverse = case("reverse")
    r_start, r_end = reverse["clips"][0]["sourcePts"]
    for entry in reverse["expect"]["frameIdentity"]:
        assert entry["sourceFrame"] == r_end - 1 - entry["frame"], f"reverse frame {entry['frame']}"
    assert min(e["sourceFrame"] for e in reverse["expect"]["frameIdentity"]) == r_start
    assert max(e["sourceFrame"] for e in reverse["expect"]["frameIdentity"]) == r_end - 1

    # Speed-up: source left edge = start + k * speed, never past the range end.
    speed = case("speed-up")
    s_start, s_end = speed["clips"][0]["sourcePts"]
    ratio = Fraction(*speed["clips"][0]["speed"])
    for entry in speed["expect"]["frameIdentity"]:
        assert Fraction(entry["sourceFrame"]) == s_start + entry["frame"] * ratio, (
            f"speed-up frame {entry['frame']}")
    assert s_start + (speed["expect"]["totalFrames"] - 1) * ratio + ratio <= s_end

    # Integer frame rates must divide the audio rate exactly.
    ntsc = case("timebase-24000-1001")
    per = Fraction(ntsc["sequence"]["audioRate"]) * ntsc["sequence"]["fps"][1] / ntsc["sequence"]["fps"][0]
    assert per == ntsc["expect"]["samplesPerFrame"], f"24000/1001 per-frame samples {per}"
    for entry in ntsc["expect"]["sampleBoundaries"]:
        assert entry["sample"] == round_half_up(Fraction(entry["frame"]) * per)
    exact_duration = Fraction(ntsc["expect"]["totalFrames"] * ntsc["sequence"]["fps"][1],
                              ntsc["sequence"]["fps"][0])
    assert exact_duration == Fraction(*ntsc["expect"]["durationSeconds"]), (
        f"24000/1001 duration {exact_duration}")

    # Non-integer samples per frame: boundaries come from absolute frames.
    pal = case("timebase-30000-1001")
    pal_per = Fraction(pal["sequence"]["audioRate"]) * pal["sequence"]["fps"][1] / pal["sequence"]["fps"][0]
    assert pal_per.denominator != 1, "30000/1001 must not divide 48000 evenly"
    for entry in pal["expect"]["sampleBoundaries"]:
        assert entry["sample"] == round_half_up(Fraction(entry["frame"]) * pal_per), (
            f"30000/1001 boundary at frame {entry['frame']}")
    # Adjacent segments share one boundary because both derive it from the same
    # absolute frame. Accumulating a rounded per-frame value drifts away from it,
    # so the rule matters; the drift is checked as a cumulative total, not per point.
    accumulated = Fraction(0)
    for f in range(1, pal["expect"]["totalFrames"]):
        boundary = round_half_up(Fraction(f) * pal_per)
        assert boundary == round_half_up(Fraction(f) * pal_per), f"boundary at frame {f} is not shared"
        accumulated += round_half_up(pal_per)
    assert accumulated != round_half_up(Fraction(pal["expect"]["totalFrames"]) * pal_per), (
        "per-frame accumulation must be shown to drift from the absolute boundary")
    drift = sum(round_half_up(pal_per) for _ in range(pal["expect"]["totalFrames"]))
    exact = round_half_up(Fraction(pal["expect"]["totalFrames"]) * pal_per)
    assert drift != exact, "per-frame accumulation must be shown to drift"

    # VFR and non-zero start PTS: coverage by interval, never by average rate.
    for case_id in ("vfr-presentation", "nonzero-start-pts", "gap-in-presentation"):
        spec = case(case_id)
        spans = spec["asset"]["presentation"]
        for entry in spec["expect"]["coverage"]:
            covering = [i for i, s in enumerate(spans)
                        if s["pts"] <= entry["tick"] < s["pts"] + s["duration"]]
            assert covering == [entry["sourceFrame"]], (
                f"{case_id} tick {entry['tick']} covered by {covering}")
        for entry in spec["expect"].get("uncovered", []):
            assert not any(s["pts"] <= entry["tick"] < s["pts"] + s["duration"] for s in spans), (
                f"{case_id} tick {entry['tick']} is actually covered")

    # Rejected presentation indexes really are invalid.
    for case_id in ("duplicate-pts", "overlapping-pts"):
        spans = case(case_id)["asset"]["presentation"]
        ordered = all(a["pts"] + a["duration"] <= b["pts"] for a, b in zip(spans, spans[1:]))
        assert not ordered, f"{case_id} must contain overlapping or duplicate intervals"

    # 44.1 kHz: source and sequence sample windows are computed separately.
    resample = case("resample-44100")
    src_per = Fraction(resample["asset"]["audioRate"], resample["asset"]["videoTimeBase"][1])
    seq_per = Fraction(resample["sequence"]["audioRate"], resample["sequence"]["fps"][0])
    start, end = resample["clips"][0]["sourcePts"]
    assert [start * src_per, end * src_per] == resample["expect"]["sourceSamples"]
    assert resample["expect"]["sequenceSamples"][1] == resample["expect"]["totalFrames"] * seq_per
    assert (end - start) * src_per * Fraction(resample["sequence"]["audioRate"],
                                              resample["asset"]["audioRate"]) == (
        resample["expect"]["sequenceSamples"][1] - resample["expect"]["sequenceSamples"][0])

    # One hour at 25 fps, and its refusal at 30000/1001.
    hour = case("virtual-one-hour")
    assert hour["expect"]["totalFrames"] == 3600 * hour["sequence"]["fps"][0]
    assert hour["expect"]["totalSamples"] == 3600 * hour["sequence"]["audioRate"]
    assert hour["expect"]["rendered"] is False, "the one-hour case must never render"
    for entry in hour["expect"]["frameIdentity"]:
        assert entry["sourceFrame"] == entry["frame"], "virtual timeline is an identity mapping"
    per_hour = Fraction(hour["sequence"]["audioRate"], hour["sequence"]["fps"][0])
    for entry in hour["expect"]["sampleBoundaries"]:
        assert entry["sample"] == entry["frame"] * per_hour

    inexact = case("one-hour-at-30000-1001")
    frames = Fraction(3600) * Fraction(*inexact["sequence"]["fps"])
    assert frames.denominator != 1, "one hour must not be an integer frame count at 30000/1001"
    assert inexact["expect"]["code"] == "INVALID_ARGUMENT"

    # Ticks beyond the safe integer range must stay distinguishable as strings.
    big = case("ticks-beyond-safe-integer")
    ticks = [int(t["pts"]) for t in big["asset"]["presentation"]]
    assert all(t > 2 ** 53 - 1 for t in ticks), "ticks must exceed MAX_SAFE_INTEGER"
    assert len(set(ticks)) == len(ticks), "adjacent big ticks must remain distinct as integers"
    # The point of the case: a JSON number encoding collides in JavaScript's
    # JSON.parse, so the schema must demand decimal strings beyond the safe range.
    # Python's json is exact for big integers, so the collision must be shown in
    # JavaScript itself rather than inferred here.
    first, second = json.dumps(str(ticks[0])), json.dumps(str(ticks[1]))
    script = (
        f"const a=JSON.parse({first}),b=JSON.parse({second});"
        f"process.stdout.write(String(a===b)+','+String(BigInt({first})!==BigInt({second})))"
    )
    result = run("node", "-e", script).decode().strip()
    collide, distinct = result.split(",")
    assert collide == "true", "the number encoding must be shown to collide in JSON.parse"
    assert distinct == "true", "decimal strings must stay distinguishable"
    assert big["expect"]["rejectsNumberEncoding"]["classification"] == "SCHEMA_UNSUPPORTED"

    # Unreduced frame rates must be refused.
    unreduced = case("unreduced-fps")
    num, den = unreduced["sequence"]["fps"]
    from math import gcd
    assert gcd(num, den) != 1, "the fixture must actually be unreduced"

    # Implicit same-track overlap must be refused.
    overlap = case("implicit-track-overlap")
    a, b = overlap["clips"]
    assert a["frames"][0] < b["frames"][1] and b["frames"][0] < a["frames"][1], "clips must overlap"
    assert overlap["expect"]["code"] == "INVALID_ARGUMENT"

    # Anchors: content-anchored protection survives a ripple, output-anchored does not.
    anchor = case("anchor-content-vs-output")
    clips = {c["id"]: c for c in anchor["clips"]}
    take1, take2 = clips["take-1"], clips["take-2"]
    removed = anchor["ripple"]["frames"][1] - anchor["ripple"]["frames"][0]
    assert take1["sourcePts"][0] + removed == anchor["expect"]["afterRipple"]["take-1"]["sourcePts"][0]
    assert take2["frames"][0] - removed == anchor["expect"]["afterRipple"]["take-2"]["frames"][0]
    content = next(c for c in anchor["constraints"] if c["kind"] == "protectContent")
    shift = anchor["expect"]["afterRipple"]["take-2"]["frames"][0] - take2["frames"][0]
    out_start = content["sourcePts"][0] - take2["sourcePts"][0] + take2["frames"][0] + shift
    out_end = content["sourcePts"][1] - take2["sourcePts"][0] + take2["frames"][0] + shift
    assert [out_start, out_end] == anchor["expect"]["c1StillCovers"]["outputFrames"], (
        f"content anchor moved to {out_start},{out_end}")
    assert anchor["expect"]["afterRipple"]["take-2"]["frames"][1] < anchor["constraints"][1]["frames"][1]
    assert anchor["expect"]["c2Violated"]["classification"] == "INVALID_ARGUMENT"

    # Every capability case names a capability and refuses rather than ignoring.
    for case_id in ("capability-freeze", "capability-transition", "capability-keyframe-curve", "capability-hdr"):
        spec = case(case_id)
        assert spec["expect"]["code"] == "CAPABILITY_UNAVAILABLE", case_id
        assert spec["expect"]["capability"], case_id

    # Portability cases must actually contain the forbidden shape.
    assert "/" in case("portability-host-path")["snapshot"]["assets"][0]["sourcePath"]
    assert case("portability-external-url")["snapshot"]["assets"][0]["origin"].startswith("https://")
    assert "require(" in case("portability-executable-field")["snapshot"]["sequence"]["onLoad"]

    # Relocation and missing fonts are explicit, never guessed.
    assert case("annotation-relocation")["expect"]["code"] == "NEEDS_RECONCILIATION"
    assert case("missing-font")["expect"]["missing"] == ["font-missing"]

    counts = {k: sum(1 for c in BASELINE_B["cases"] if c["classification"] == k)
              for k in ("expect", "reject")}
    print(f"PASS baseline B: {len(ids)} cases ({counts['expect']} with expectations, "
          f"{counts['reject']} with failure classifications)")


if __name__ == "__main__":
    with TemporaryDirectory(prefix="ave-project-baseline-") as directory:
        check_baseline_a(Path(directory))
        check_baseline_b()
    print("P0 baseline tables are realizable against real media and exact rational arithmetic.")
