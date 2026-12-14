"""Fetch optional local Worker weights. Exact snapshots only, resumable and integrity checked."""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
from typing import Iterator

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / ".tools" / "models"
WORKER = ROOT / "services" / "media-worker"
BLOCK = 16 << 20
HF = "https://huggingface.co/"
MS = "https://modelscope.cn/models/"
WHISPER = "Systran/faster-whisper-tiny/resolve/d90ca5fe260221311c53c58e660288d3deb8d356/"
SAM = "facebook/sam2.1-hiera-tiny/resolve/de431c4043854a71d8101e17995dfe596bf101a5/"
LOCKS = {
    "whisper": {
        "config.json": (2249, "a73a28cdfe1c43ccc7202fa333d1f89c202477271407ae9a7f19afa52039cac8"),
        "tokenizer.json": (2203239, "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab"),
        "vocabulary.txt": (459861, "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913"),
        "model.bin": (75538270, "dcb76c6586fc06cbdac6dd21f14cfd129cc4cdd9dce19bf4ffa62e59cbe6e6d1"),
    },
    "sam2": {
        "sam2.1_hiera_tiny.pt": (156008466, "7402e0d864fa82708a20fbd15bc84245c2f26dff0eb43a4b5b93452deb34be69"),
    },
    "demucs": {
        "hdemucs_high_trained.pt": (334697255, "a004b2790d73ffeaa535db458a1a79b539dfdbafbccc31f275d07e632ebd7816"),
    },
}
BASES = {"whisper": HF + WHISPER, "sam2": HF + SAM, "demucs": "https://download.pytorch.org/torchaudio/models/"}


def manifest(profile: str, modelscope: bool = False) -> Iterator[tuple[str, str, int, str]]:
    if profile == "vace":
        lock = WORKER / "vace-1.3b.json"
        if not lock.is_file():
            raise FileNotFoundError(lock)
        spec = json.loads(lock.read_bytes())
        host, pin = (MS, spec["modelscopeRevision"]) if modelscope else (HF, spec["revision"])
        base = host + spec["repository"] + "/resolve/" + pin + "/"
        for name, entry in spec["files"].items():
            yield name, base + name, entry["bytes"], entry.get("sha256") or entry["gitBlobSha1"]
    else:
        for name, (size, digest) in LOCKS[profile].items():
            yield name, BASES[profile] + name, size, digest


def verify(path: Path, size: int, expected: str) -> bool:
    if not path.is_file() or path.is_symlink() or path.stat().st_size != size:
        return False
    digest = hashlib.sha256() if len(expected) == 64 else hashlib.sha1(f"blob {size}\0".encode())
    with path.open("rb") as source:
        for block in iter(lambda: source.read(8 << 20), b""):
            digest.update(block)
    return digest.hexdigest() == expected


def correct_range(headers: bytes, start: int, stop: int, size: int) -> bool:
    # Only accept the final response, not a proxy handshake or a redirect.
    last = headers.replace(b"\r\n", b"\n").strip().split(b"\n\n")[-1].lower().splitlines()
    return f"content-range: bytes {start}-{stop - 1}/{size}".encode() in last


def fetch(curl: str, path: Path, url: str, size: int, expected: str, rate: str) -> None:
    if path.exists() or path.is_symlink():
        raise RuntimeError(f"Existing file failed validation, leaving it untouched: {path}")
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = CACHE / ".partial"
    partial.mkdir(exist_ok=True)
    tmp = partial / expected
    start = tmp.stat().st_size if tmp.is_file() else 0
    if start > size or tmp.is_symlink():
        raise RuntimeError(f"Invalid download state: {tmp}")
    if shutil.disk_usage(CACHE).free < (size - start) + (2 << 30):
        raise RuntimeError("Insufficient free disk space")
    with tempfile.TemporaryDirectory(dir=partial) as directory:
        part = Path(directory) / "body"
        headers = Path(directory) / "headers"
        failures = 0
        while start < size:
            # A unique offset avoids caches which collapse signed range redirects.
            ranged = (size > BLOCK or start > 0) and url.startswith((HF, MS))
            stop = min(size, start + BLOCK) if ranged else size
            options = ["--range", f"{start}-{stop - 1}"] if ranged else []
            source = url + (f"?part={start}&end={stop}&retry={failures}" if ranged else "")
            part.write_bytes(b"")
            headers.write_bytes(b"")
            reply = subprocess.run(
                [curl, "--proto", "=https", "--proto-redir", "=https", "-fsSL",
                 "--connect-timeout", "30", "--max-time", "480" if ranged else "2700",
                 "--speed-limit", "1024", "--speed-time", "90", "--limit-rate", rate,
                 "--dump-header", str(headers), "--max-filesize", str(stop - start), *options,
                 "-o", str(part), "-w", "%{response_code}", source],
                timeout=2800, stdout=subprocess.PIPE, check=False,
            )
            n = part.stat().st_size
            if ranged:
                # Retain even a short body on a network timeout if the server
                # explicitly confirmed the exact range. Full SHA is mandatory.
                ok = (reply.returncode in (0, 18, 28, 56, 92) and reply.stdout == b"206"
                      and 0 < n <= stop - start and correct_range(headers.read_bytes(), start, stop, size))
            else:
                ok = reply.returncode == 0 and n == size and start == 0
            if not ok:
                failures += 1
                if failures > 15:
                    raise RuntimeError(f"Download interrupted for {path.name} at {start}")
                print(f"Retry {failures} for {path.name} at {start}", flush=True)
                time.sleep(min(failures * 2, 25))
                continue
            with tmp.open("ab") as out, part.open("rb") as chunk:
                if out.tell() != start:
                    raise RuntimeError(f"Another download is modifying {tmp}")
                shutil.copyfileobj(chunk, out, 1 << 20)
                out.flush()
                os.fsync(out.fileno())
            start += n
            failures = 0
            print(path.name, start, "/", size, flush=True)
    if not verify(tmp, size, expected):
        raise RuntimeError(f"Checksum mismatch for {tmp}")
    os.replace(tmp, path)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("profiles", nargs="+", choices=[*LOCKS, "vace"])
    parser.add_argument("--verify", action="store_true")
    parser.add_argument("--modelscope", action="store_true", help="Use the same VACE files from Wan-AI on ModelScope")
    parser.add_argument("--rate", default="10M", help="curl transfer rate per connection")
    parser.add_argument("--jobs", type=int, default=1, choices=range(1, 5))
    args = parser.parse_args()
    curl = shutil.which("curl")

    def stage(item: tuple[str, str, str, int, str]) -> None:
        profile, name, url, size, digest = item
        path = CACHE / profile / name
        if not verify(path, size, digest):
            if args.verify:
                raise RuntimeError(f"Missing or damaged: {path}")
            if not curl:
                raise RuntimeError("curl is required")
            fetch(curl, path, url, size, digest, args.rate)
        print("Verified", profile, name, flush=True)

    items = [(p, *item) for p in dict.fromkeys(args.profiles) for item in manifest(p, args.modelscope)]
    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        list(pool.map(stage, sorted(items, key=lambda item: -item[3])))


if __name__ == "__main__":
    main()
