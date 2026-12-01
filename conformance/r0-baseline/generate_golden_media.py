#!/usr/bin/env python3
"""Generate and optionally verify deterministic R0 golden media samples via FFmpeg."""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

# One generation at a time across processes. Two test files that both build the
# samples run in parallel workers, and each libx264 encoder opens a thread per
# core: with six of them at once x264 fails to create its threads and reports
# "Error while opening encoder - maybe incorrect parameters". Serialising the
# encode keeps that out of the suite without changing what is encoded: no
# `-threads` override, so the frames and rate control stay identical.
LOCK_PATH = Path(tempfile.gettempdir()) / "ave-r0-golden-media.lock"
LOCK_TIMEOUT_SECONDS = 300.0

# The e2e suite asks for these samples ~40 times per run, each with its own output
# directory, and every request used to re-encode all four: minutes of libx264 work
# that also fought the renders under test for the machine. Now the samples are
# built once into a cache and copied out, with the manifest's hashes checked on
# every reuse so a stale or truncated cache is rebuilt instead of trusted. The
# bytes are deterministic (see BITEXACT below), which is what makes the copy the
# same file the encoder produced.
CACHE_ROOT = Path(tempfile.gettempdir()) / "ave-r0-golden-cache"

# Byte-exact muxing. Without these the containers stamp the encoder build and
# Matroska adds a random segment UID, so two runs of the same command produce
# different bytes — which would make the "deterministic golden samples"
# docstring a lie and any hash comparison meaningless.
BITEXACT = ["-flags", "+bitexact", "-fflags", "+bitexact"]


try:  # POSIX
    import fcntl

    def _try_lock(fh) -> bool:
        try:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return False
        return True

    def _unlock(fh) -> None:
        fcntl.flock(fh.fileno(), fcntl.LOCK_UN)

except ImportError:  # Windows: lock one byte of the file instead
    import msvcrt

    def _try_lock(fh) -> bool:
        fh.seek(0)
        try:
            msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            return False
        return True

    def _unlock(fh) -> None:
        fh.seek(0)
        msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)


@contextlib.contextmanager
def generation_lock(timeout: float = LOCK_TIMEOUT_SECONDS):
    LOCK_PATH.touch(exist_ok=True)
    with LOCK_PATH.open("r+") as fh:
        deadline = time.monotonic() + timeout
        while not _try_lock(fh):
            if time.monotonic() > deadline:
                raise RuntimeError(
                    f"Timed out after {timeout:g}s waiting for {LOCK_PATH}; "
                    "another golden media generation is still running"
                )
            time.sleep(0.05)
        try:
            yield
        finally:
            _unlock(fh)


def run_cmd(argv: list[str]) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(argv, check=False, capture_output=True, text=True)
    if result.returncode != 0:
        raise RuntimeError(
            f"Command failed ({result.returncode}): {' '.join(argv)}\n{result.stderr.strip()}"
        )
    return result


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def generate_samples(out_dir: Path) -> list[Path]:
    out_dir.mkdir(parents=True, exist_ok=True)
    help_text = run_cmd(["ffmpeg", "-hide_banner", "-h", "full"]).stdout
    timing_flag = "-fps_mode" if any(
        line.lstrip().startswith(("-fps_mode ", "-fps_mode:", "-fps_mode["))
        for line in help_text.splitlines()
    ) else "-vsync"
    created: list[Path] = []

    # 1. cfr_25fps_av.mp4: 1.5s smptebars + 1.5s testsrc2 (deterministic scene cut) + 48kHz stereo AAC
    p1 = out_dir / "cfr_25fps_av.mp4"
    run_cmd([
        "ffmpeg", "-y", "-v", "error",
        "-f", "lavfi", "-i", "smptebars=size=320x180:rate=25:duration=1.5",
        "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=25:duration=1.5",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3.0",
        "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v];[2:a]pan=stereo|c0=c0|c1=c0[a]",
        "-map", "[v]", "-map", "[a]",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-g", "25",
        "-c:a", "aac", "-b:a", "96k",
        "-movflags", "+faststart",
        *BITEXACT,
        str(p1),
    ])
    created.append(p1)

    # 2. cfr_30fps_av.mp4: 3.0s 30fps CFR + 48kHz stereo AAC
    p2 = out_dir / "cfr_30fps_av.mp4"
    run_cmd([
        "ffmpeg", "-y", "-v", "error",
        "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=3.0",
        "-f", "lavfi", "-i", "sine=frequency=523:sample_rate=48000:duration=3.0",
        "-filter_complex", "[1:a]pan=stereo|c0=c0|c1=c0[a]",
        "-map", "0:v", "-map", "[a]",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-g", "30",
        "-c:a", "aac", "-b:a", "96k",
        "-movflags", "+faststart",
        *BITEXACT,
        str(p2),
    ])
    created.append(p2)

    # 3. vfr_mixed_av.mp4: 50 frames where first 25 frames are 40ms (3600 ticks @ 90kHz)
    # and next 25 frames are ~66.67ms (6000 ticks @ 90kHz), total ~2.667s.
    p3 = out_dir / "vfr_mixed_av.mp4"
    run_cmd([
        "ffmpeg", "-y", "-v", "error",
        "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=25:duration=2.0",
        "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=48000:duration=2.67",
        "-filter_complex",
        "[0:v]settb=1/90000,setpts='if(lt(N,25),N*3600,25*3600+(N-25)*6000)'[v];[1:a]pan=stereo|c0=c0|c1=c0[a]",
        "-map", "[v]", "-map", "[a]",
        timing_flag, "vfr", "-enc_time_base", "1/90000", "-video_track_timescale", "90000",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast",
        "-c:a", "aac", "-b:a", "96k",
        "-movflags", "+faststart",
        *BITEXACT,
        str(p3),
    ])
    created.append(p3)

    # 4. multistream_sub.mkv: 1 video + 2 audio (440Hz & 880Hz) + 1 SRT subtitle
    srt_path = out_dir / "_sub_temp.srt"
    srt_path.write_text(
        "1\n00:00:00,000 --> 00:00:01,000\nFirst cue\n\n"
        "2\n00:00:01,000 --> 00:00:02,000\nSecond cue\n",
        encoding="utf-8",
    )
    p4 = out_dir / "multistream_sub.mkv"
    try:
        run_cmd([
            "ffmpeg", "-y", "-v", "error",
            "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=25:duration=2.0",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2.0",
            "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=2.0",
            "-i", str(srt_path),
            "-map", "0:v", "-map", "1:a", "-map", "2:a", "-map", "3:s",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast",
            "-c:a", "aac", "-b:a", "96k",
            "-c:s", "srt",
            "-metadata:s:a:0", "language=eng",
            "-metadata:s:a:1", "language=zho",
            *BITEXACT,
            str(p4),
        ])
    finally:
        srt_path.unlink(missing_ok=True)
    created.append(p4)

    return created


def verify_samples(out_dir: Path) -> list[dict]:
    specs = {
        "cfr_25fps_av.mp4": {"video": 1, "audio": 1, "subtitle": 0, "avg_frame_rate": "25/1", "vfr": False},
        "cfr_30fps_av.mp4": {"video": 1, "audio": 1, "subtitle": 0, "avg_frame_rate": "30/1", "vfr": False},
        "vfr_mixed_av.mp4": {"video": 1, "audio": 1, "subtitle": 0, "avg_frame_rate": None, "vfr": True},
        "multistream_sub.mkv": {"video": 1, "audio": 2, "subtitle": 1, "avg_frame_rate": "25/1", "vfr": False},
    }
    report: list[dict] = []
    for name, expected in specs.items():
        path = out_dir / name
        if not path.is_file():
            raise RuntimeError(f"Missing generated sample: {path}")
        probe = json.loads(
            run_cmd([
                "ffprobe", "-v", "error", "-print_format", "json",
                "-show_format", "-show_streams", str(path),
            ]).stdout
        )
        streams = probe.get("streams", [])
        counts = {
            kind: sum(1 for s in streams if s.get("codec_type") == kind)
            for kind in ("video", "audio", "subtitle")
        }
        for kind in ("video", "audio", "subtitle"):
            if counts[kind] != expected[kind]:
                raise RuntimeError(f"{name}: expected {expected[kind]} {kind} streams, got {counts[kind]}")
        video_stream = next(s for s in streams if s.get("codec_type") == "video")
        if expected["avg_frame_rate"] and video_stream.get("avg_frame_rate") != expected["avg_frame_rate"]:
            raise RuntimeError(
                f"{name}: expected avg_frame_rate={expected['avg_frame_rate']}, got {video_stream.get('avg_frame_rate')}"
            )
        distinct_durations = None
        if expected["vfr"]:
            frames = json.loads(
                run_cmd([
                    "ffprobe", "-v", "error", "-select_streams", "v:0",
                    "-show_entries", "frame=duration,pkt_duration", "-print_format", "json", str(path),
                ]).stdout
            ).get("frames", [])
            durations = {
                f.get("duration", f.get("pkt_duration"))
                for f in frames
                if f.get("duration", f.get("pkt_duration")) is not None
            }
            distinct_durations = len(durations)
            if distinct_durations < 2:
                raise RuntimeError(f"{name}: expected VFR with >=2 frame durations, got {durations}")
        # Full decode check (every stream)
        run_cmd(["ffmpeg", "-v", "error", "-i", str(path), "-f", "null", "-"])
        report.append({
            "file": name,
            "bytes": path.stat().st_size,
            "sha256": sha256_file(path),
            "duration": probe.get("format", {}).get("duration"),
            "streams": counts,
            "distinctVideoDurations": distinct_durations,
        })
    return report


def cached_samples(out_dir: Path, refresh: bool = False) -> list[Path]:
    """Put the four samples in `out_dir`, encoding them once into `CACHE_ROOT`."""
    out_dir.mkdir(parents=True, exist_ok=True)
    manifest = CACHE_ROOT / "manifest.json"
    cached: list[str] = []
    if not refresh and manifest.is_file():
        try:
            entries = json.loads(manifest.read_text(encoding="utf-8"))["samples"]
            for name, digest in entries.items():
                if sha256_file(CACHE_ROOT / name) != digest:
                    raise RuntimeError(f"{name} in the cache no longer matches its hash")
            cached = list(entries)
        except (OSError, KeyError, TypeError, ValueError, RuntimeError):
            # A cache that cannot be checked is not a cache: rebuild it below rather
            # than hand a caller bytes nobody vouched for.
            cached = []
    if not cached:
        staging = Path(tempfile.mkdtemp(prefix="ave-r0-golden-build-"))
        try:
            created = generate_samples(staging)
            # Verify before the cache takes the bytes: an interrupted or broken encode
            # must not become the copy every later caller gets.
            verify_samples(staging)
            CACHE_ROOT.mkdir(parents=True, exist_ok=True)
            entries: dict[str, str] = {}
            for path in created:
                entries[path.name] = sha256_file(path)
                os.replace(path, CACHE_ROOT / path.name)
            staging_manifest = CACHE_ROOT / "manifest.json.tmp"
            staging_manifest.write_text(json.dumps({"samples": entries}, indent=2), encoding="utf-8")
            os.replace(staging_manifest, manifest)
            cached = list(entries)
        finally:
            shutil.rmtree(staging, ignore_errors=True)
    for name in cached:
        shutil.copyfile(CACHE_ROOT / name, out_dir / name)
    return [out_dir / name for name in cached]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out-dir", type=Path, default=Path("/tmp/ave-r0-golden"))
    parser.add_argument("--verify", action="store_true")
    parser.add_argument(
        "--refresh",
        action="store_true",
        help="re-encode the samples instead of copying the cached ones",
    )
    args = parser.parse_args()

    # One hold covers building the cache, copying it out and the decode check: a
    # parallel worker must not encode (or fully decode) a second set meanwhile.
    with generation_lock():
        cached_samples(args.out_dir, refresh=args.refresh)
        if args.verify:
            report = verify_samples(args.out_dir)
            print(json.dumps({"outDir": str(args.out_dir), "samples": report}, indent=2))
        else:
            print(f"Generated 4 golden media samples in {args.out_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
