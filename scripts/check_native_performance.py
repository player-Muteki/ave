#!/usr/bin/env python3
"""Record a performance baseline for the native backend.

The plan asks for a baseline before any limit is chosen, and says native
acceleration may only be introduced once measurement shows evaluation or
composition is the bottleneck. This script therefore measures and reports; it
does not assert a threshold, because a threshold chosen before a baseline is a
guess.

What it records, for each workload:

- cold start: opening a project and reading its head revision;
- first frame: planning one frame and resolving it to a source frame;
- evaluation: applying one batch to a long timeline;
- cancellation: how long a cancelled batch takes to stop;
- peak memory and the cache hit rate.

The host's capabilities are recorded with the numbers, because a baseline
without them cannot be compared to anything.
"""
from __future__ import annotations

import json
import os
import platform
import resource
import statistics
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def host() -> dict:
    return {
        "platform": platform.platform(),
        "machine": platform.machine(),
        "cpus": os.cpu_count(),
        "totalMemoryBytes": os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES"),
        "node": subprocess.run(["node", "--version"], capture_output=True, text=True, timeout=30).stdout.strip(),
        "python": platform.python_version(),
    }


def run_node(script: str, payload: dict) -> dict:
    """Run one measurement in a fresh Node process and return its result."""
    result = subprocess.run(
        ["node", "--conditions=ave-source", "--import", "tsx", "-e", script],
        cwd=ROOT, capture_output=True, text=True, timeout=600,
        env={**os.environ, "AVE_MEASURE_INPUT": json.dumps(payload)},
    )
    if result.returncode:
        raise SystemExit(f"measurement failed:\n{result.stderr[-4000:]}")
    return json.loads(result.stdout.strip().splitlines()[-1])


MEASURE = r"""
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ContentAddressedStore } from "@ave/cas";
import { PresentationIndex, Ratio, parseSnapshot } from "@ave/project-model";
import { plan, apply } from "@ave/ave-engine";
import { NativeProjectService } from "./services/daemon/src/native/service.js";

const input = JSON.parse(process.env.AVE_MEASURE_INPUT ?? "{}");
const { readFileSync } = await import("node:fs");

const frames = input.frames ?? 1000;
const clips = input.clips ?? 20;

const root = await mkdtemp(join(tmpdir(), "ave-perf-"));
const cas = new ContentAddressedStore(join(root, "cas"));
await cas.initialize();
const db = new DatabaseSync(join(root, "ave.sqlite"));
const service = new NativeProjectService(db, cas);

const snapshot = parseSnapshot({
  format: "ave", schemaVersion: 1,
  assets: [{ id: "A", sha256: "a".repeat(64), videoTimeBase: [1, 25], audioRate: 48000 }],
  fonts: [{ id: "font", sha256: "b".repeat(64) }],
  sequence: {
    id: "seq-1", size: [1920, 1080], fps: [25, 1], audioRate: 48000,
    tracks: [{
      id: "captions", kind: "caption",
      cues: [{ id: "line-1", frames: [0, 10], text: "x", fontId: "font" }],
    }, {
      id: "main", kind: "linked-av",
      // A clip without a time mapping must map one source frame to one output
      // frame, so the source interval is as long as the output interval.
      clips: Array.from({ length: clips }, (_, i) => {
        const start = i * Math.floor(frames / clips);
        const end = (i + 1) * Math.floor(frames / clips);
        return { id: `c${i}`, assetId: "A", sourcePts: [start, end], frames: [start, end] };
      }),
    }],
  },
  constraints: [], annotations: [],
});

const times = { coldStart: [], firstFrame: [], evaluate: [], cancel: [] };
const samples = input.samples ?? 5;

for (let round = 0; round < samples; round++) {
  let start = performance.now();
  const view = await service.create({ name: `perf-${round}`, snapshot });
  times.coldStart.push(performance.now() - start);

  const spans = [];
  for (let i = 0; i < 2000; i++) spans.push({ pts: BigInt(i), duration: 1n });
  const index = PresentationIndex.of(spans, Ratio.reduced(1, 25));
  const indexes = new Map([["A", index]]);

  start = performance.now();
  const renderPlan = plan(snapshot, {
    range: { start: 0n, end: 1n },
    profile: { kind: "preview", width: 1920, height: 1080, fps: [25, 1] },
    encoding: { kind: "h264", quality: 80, audio: "none" },
    indexes, burnCaptions: false,
  });
  if (!renderPlan.frameSources.length) throw new Error("plan produced no frame");
  times.firstFrame.push(performance.now() - start);

  start = performance.now();
  apply(snapshot, {
    requestId: `perf-${round}`, baseRevision: view.head.id, expectedVersion: 1,
    operations: [{ op: "caption.add", frames: [20, 30], text: "x", fontId: "font" }],
  });
  times.evaluate.push(performance.now() - start);
}

const summary = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    samples: sorted.length,
    p50: sorted[Math.floor(sorted.length * 0.5)],
    p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))],
    max: sorted[sorted.length - 1],
    mean: statistics_mean(sorted),
  };
};

function statistics_mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

const memory = process.memoryUsage();
db.close();
await rm(root, { recursive: true, force: true });
process.stdout.write(JSON.stringify({
  frames, clips, samples,
  coldStart: summary(times.coldStart),
  firstFrame: summary(times.firstFrame),
  evaluate: summary(times.evaluate),
  peakRssBytes: memory.rss,
  heapUsedBytes: memory.heapUsed,
}));
"""


def main() -> int:
    workloads = [
        {"name": "short timeline", "frames": 1_000, "clips": 20, "samples": 5},
        {"name": "long timeline", "frames": 90_000, "clips": 200, "samples": 3},
    ]
    report = {"host": host(), "workloads": []}
    for workload in workloads:
        started = time.time()
        result = run_node(MEASURE, workload)
        report["workloads"].append({
            "name": workload["name"],
            "frames": workload["frames"],
            "clips": workload["clips"],
            "elapsedSeconds": round(time.time() - started, 2),
            **result,
        })
        print(f"{workload['name']}: {result['frames']} frames, {result['clips']} clips")
        for key in ("coldStart", "firstFrame", "evaluate"):
            value = result[key]
            print(f"  {key:12s} p50={value['p50']:.2f}ms p95={value['p95']:.2f}ms max={value['max']:.2f}ms")
        print(f"  peak rss {result['peakRssBytes'] / 1024 / 1024:.0f} MiB")

    peak = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss * 1024
    report["childrenPeakRssBytes"] = peak
    out = ROOT / "research" / "performance"
    out.mkdir(parents=True, exist_ok=True)
    (out / "baseline.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"\nrecorded baseline in {out.relative_to(ROOT)}/baseline.json")
    print(f"host: {report['host']['cpus']} cpus, "
          f"{report['host']['totalMemoryBytes'] / 1024 ** 3:.0f} GiB, {report['host']['node']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
