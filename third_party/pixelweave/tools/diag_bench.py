#!/usr/bin/env python3
"""Benchmark v0.1.7 diagnostics over warm-cache stdio JSON-RPC."""

import argparse
import json
import math
from pathlib import Path
import shutil
import statistics
import subprocess
import tempfile
import time


def bench(exe: Path, src: Path, cand: Path, runs: int, threads: int) -> None:
    with tempfile.TemporaryDirectory(prefix="pw-diag-bench-") as tmp_str:
        tmp = Path(tmp_str)
        shutil.copy2(src, tmp / "source.png")
        shutil.copy2(cand, tmp / "candidate.png")

        modes = [
            ("v1-verify", {"schema": "pixelweave/0.1", "threads": threads, "frames": [{"source": "source.png", "candidate": "candidate.png"}]}),
            (
                "copy-only",
                {
                    "schema": "pixelweave/0.2-draft.1",
                    "threads": threads,
                    "frames": [{"source": "source.png", "candidate": "candidate.png"}],
                    "diagnostics": {"intent": "repair", "checks": ["copy"], "previewBytes": 0},
                },
            ),
            (
                "all-4-nopreview",
                {
                    "schema": "pixelweave/0.2-draft.1",
                    "threads": threads,
                    "frames": [{"source": "source.png", "candidate": "candidate.png"}],
                    "diagnostics": {
                        "intent": "repair",
                        "checks": ["copy", "structure", "light", "detail"],
                        "previewBytes": 0,
                    },
                },
            ),
            (
                "all-4-preview512k",
                {
                    "schema": "pixelweave/0.2-draft.1",
                    "threads": threads,
                    "frames": [{"source": "source.png", "candidate": "candidate.png"}],
                    "diagnostics": {
                        "intent": "repair",
                        "checks": ["copy", "structure", "light", "detail"],
                        "previewBytes": 524288,
                    },
                },
            ),
        ]

        proc = subprocess.Popen(
            [
                str(exe),
                "serve",
                "--stdio",
                "--root",
                str(tmp),
                "--cache-mib",
                "192",
                "--experimental-schema",
                "0.2-draft.1",
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            rid = 0
            for name, req in modes:
                e2e_ms = []
                diag_ms = []
                # 1 warmup + runs measured
                for i in range(runs + 1):
                    rid += 1
                    out = f"{name}-{i}"
                    msg = {
                        "jsonrpc": "2.0",
                        "id": rid,
                        "method": "verify",
                        "params": {"output": out, "request": req},
                    }
                    t0 = time.perf_counter_ns()
                    proc.stdin.write(json.dumps(msg) + "\n")
                    proc.stdin.flush()
                    line = proc.stdout.readline()
                    dt = (time.perf_counter_ns() - t0) / 1e6
                    resp = json.loads(line)
                    assert "result" in resp, resp
                    rep = json.loads((tmp / out / "report.json").read_text())
                    if i > 0:
                        e2e_ms.append(dt)
                        if "diagnostics" in rep["frames"][0]:
                            diag_ms.append(rep["frames"][0]["diagnostics"]["elapsedMs"])
                e2e_s = sorted(e2e_ms)
                p50 = statistics.median(e2e_s)
                p95 = e2e_s[math.ceil(0.95 * len(e2e_s)) - 1]
                if diag_ms:
                    d_s = sorted(diag_ms)
                    dp50 = statistics.median(d_s)
                    dp95 = d_s[math.ceil(0.95 * len(d_s)) - 1]
                    print(
                        f"{name:18s} e2e P50={p50:6.2f} ms P95={p95:6.2f} ms | "
                        f"diag P50={dp50:6.2f} ms P95={dp95:6.2f} ms (n={runs})"
                    )
                else:
                    print(f"{name:18s} e2e P50={p50:6.2f} ms P95={p95:6.2f} ms (n={runs})")
        finally:
            proc.stdin.close()
            assert proc.wait(timeout=15) == 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("exe", type=Path)
    ap.add_argument("source", type=Path)
    ap.add_argument("candidate", type=Path)
    ap.add_argument("--runs", type=int, default=15)
    ap.add_argument("--threads", type=int, default=8)
    args = ap.parse_args()
    bench(args.exe, args.source, args.candidate, args.runs, args.threads)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
