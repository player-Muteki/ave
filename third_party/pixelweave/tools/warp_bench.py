"""Benchmark large reductions without measuring fixture creation or disk I/O."""

import argparse
import hashlib
import json
import statistics
import struct
import subprocess
import tempfile
import zlib
from pathlib import Path


def pattern(path, width, height):
    def chunk(kind, data):
        return (
            struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
        )

    def row(y):
        cycle = bytes(
            n & 255
            for x in range(256)
            for n in (x * 37 + y, (x ^ y) * 11, y * 23, 251 - (x + y) * 19)
        )
        return b"\0" + (cycle * ((width + 255) // 256))[: width * 4]

    stripes = [row(y) for y in range(min(256, height))]
    data = b"".join(stripes[y % 256] for y in range(height))
    path.write_bytes(
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(data, 1))
        + chunk(b"IEND", b"")
    )


def cases():
    yield "axis", (4096, 4096), (16, 16), {"scale": 0.001, "at": [1.2, 1.6]}
    yield "rotated", (4096, 4096), (16, 16), {"scale": 0.001, "rotate": 37, "at": [6.2, 3.6]}
    yield "quad", (4096, 4096), (16, 16), {"quad": [[3.1, 0.4], [5.6, 1.4], [5.1, 6.8], [2.5, 5.1]]}
    yield (
        "subpixel",
        (4096, 4096),
        (16, 16),
        {"quad": [[3.1, 1.1], [3.5, 1.2], [3.7, 1.9], [3.2, 1.6]]},
    )
    yield "strip", (1, 32767), (4096, 2), {"quad": [[0, 0], [4096, 0], [4096, 1], [0, 1]]}
    yield "slant", (1, 32767), (4096, 3), {"quad": [[0, 0.1], [4096, 1.2], [4096, 2.9], [0, 0.8]]}
    yield "taper", (1, 32767), (4096, 3), {"quad": [[0, 0.1], [4096, 1.2], [4000, 2.9], [23, 0.8]]}
    yield (
        "diagonal",
        (1, 32767),
        (2048, 1024),
        {"quad": [[0, 0.1], [2048, 1022.2], [2047.4, 1023.9], [0, 0.8]]},
    )
    yield (
        "small-on-4k",
        (256, 256),
        (3840, 2160),
        {"scale": 0.001, "rotate": 55, "at": [1753, 1101]},
    )


def bench(args):
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        for name, size, (w, h), transform in cases():
            if args.cases and name not in args.cases:
                continue
            layer = f"{size[0]}x{size[1]}.png"
            if not (folder / layer).exists():
                pattern(folder / layer, *size)
            src = {"svg": f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}"/>'}
            job = {
                "schema": "pixelweave/0.1",
                "threads": args.threads,
                "frames": [{"source": src}],
                "operations": [{"op": "over", "layer": layer, **transform}],
            }
            path = folder / "request.json"
            path.write_text(json.dumps(job))
            ms, digests = [], set()
            for i in range(args.runs + 1):
                out = folder / f"{name}-{i}"
                subprocess.run(
                    [args.program, "apply", path, out],
                    stdout=subprocess.DEVNULL,
                    check=True,
                    timeout=120,
                )
                frame = json.loads((out / "report.json").read_text())["frames"][0]
                digest = hashlib.sha256((out / "0.png").read_bytes()).hexdigest()
                assert frame["sha256"] == digest and frame["audit"]["changed"] > 0
                digests.add(digest)
                if i:
                    ms.append(frame["composeMs"])
            assert len(digests) == 1
            print(name, round(statistics.median(ms), 3), digest, flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("program", type=Path)
    parser.add_argument("cases", nargs="*")
    parser.add_argument("--threads", type=int, default=8)
    parser.add_argument("--runs", type=int, default=5)
    args = parser.parse_args()
    if args.runs < 1 or not 1 <= args.threads <= 32:
        parser.error("expected positive --runs and --threads in 1..32")
    unknown = set(args.cases) - {case[0] for case in cases()}
    if unknown:
        parser.error("unknown cases: " + ", ".join(sorted(unknown)))
    bench(args)
