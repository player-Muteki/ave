#!/usr/bin/env python3
"""Record local candidate performance evidence for the native backend.

Workloads cover short/one-hour timelines, real 4K multi-layer rendering and
cache hits, dual-candidate/interactive planning concurrency, real disk pressure
and retry in a private tmpfs, and real FFmpeg cancellation. One-frame planning
and independently decoded output are never relabeled as a displayed frame.

The host, toolchain, dirty candidate, and engine identity are recorded with the
numbers. Process-tree and temp-disk peaks are observed polling maxima and can
miss short peaks; they are not single-RSS substitutes.

The default output is local-evidence.json, not the reference baseline.json.
A versioned frozen budget is required for acceptance. Missing budgets or
evidence gaps produce P6-05 BLOCKED and a nonzero exit; no thresholds are
inferred from candidate measurements.
"""
from __future__ import annotations

import json
import argparse
import hashlib
import os
import platform
import resource
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def positive_int(text: str) -> int:
    try:
        value = int(text)
    except ValueError as error:
        raise argparse.ArgumentTypeError(f"expected an integer, got {text!r}") from error
    if value <= 0:
        raise argparse.ArgumentTypeError("sample count must be positive")
    return value


def budget_blockers(report: dict, budget: dict) -> list[str]:
    """Return reasons a versioned budget table cannot accept this evidence."""
    blockers: list[str] = []
    if budget.get("schemaVersion") != 1:
        blockers.append(f"unsupported budget schemaVersion: {budget.get('schemaVersion')!r}")
    if budget.get("status") != "frozen":
        blockers.append(f"budget table is not frozen (status={budget.get('status')!r})")
    reference = budget.get("reference") or {}
    if reference.get("status") != "frozen":
        blockers.append(reference.get("blocker") or "fixed reference baseline is missing")
    budgeted = set()
    for workload in budget.get("workloads", []):
        name = workload.get("name", "unnamed workload")
        budgeted.add(name)
        if workload.get("status") != "frozen" or not workload.get("limits"):
            blockers.append(f"{name}: {workload.get('blocker') or 'frozen limits are missing'}")
    for workload in report.get("workloads", []):
        name = workload.get("name", "unnamed workload")
        if name not in budgeted:
            blockers.append(f"{name}: versioned budget entry is missing")
    return blockers


def evidence_blockers(workload: dict) -> list[str]:
    """List local evidence gaps; none of these may be reinterpreted as a pass."""
    name = workload.get("name", "unnamed workload")
    kind = workload.get("kind")
    blockers: list[str] = []

    def block(message: str) -> None:
        blockers.append(f"{name}: {message}")

    if workload.get("status") == "blocked":
        block("measurement is blocked")
    summaries = {key: value for key, value in workload.items()
                 if isinstance(value, dict) and "samples" in value and "p50" in value}
    if not summaries:
        block("no latency measurements")
    for key, value in summaries.items():
        if not value.get("samples"):
            block(f"{key} has zero samples")
    memory = workload.get("memoryPeak") or {}
    if not memory.get("totalRssBytes") or not memory.get("samples"):
        block("parent+child memory peak is missing or unmeasured")
    disk = workload.get("tempDisk") or {}
    if workload.get("tempDiskPeakBytes") is None or not disk.get("samples"):
        block("temp-disk peak is missing or unmeasured")
    cache = workload.get("cache") or {}
    for key in ("hits", "misses", "failures"):
        if key not in cache:
            block(f"cache {key} are not recorded")
    if not workload.get("states"):
        block("cold/hot states are not recorded")
    if not workload.get("engineIdentity"):
        block("render engine identity is not recorded")
    if workload.get("failures", {}).get("count", 0):
        block("unexpected failures were recorded")
    if workload.get("residualProcesses"):
        block("residual processes were detected")
    if "cleanupVerified" in workload and not all(workload["cleanupVerified"]):
        block("cleanup was not verified for every sample")
    if (workload.get("displayedFirstFrame") or {}).get("status") != "measured":
        block("displayed first-frame/drag evidence is missing; planning or decoding is not display")
    rendering = (workload.get("realRendering") or {}).get("status")
    if kind in {"4k", "disk"} and not str(rendering).startswith("measured"):
        block(f"real rendering was not measured (status={rendering})")
    if kind == "cancellation" and rendering != "started-and-cancelled":
        block(f"real cancellation rendering was not measured (status={rendering})")
    if kind == "candidates" and rendering == "not-measured":
        block("dual-candidate interactive rendering was not measured")
    if kind in {"timeline", "candidates"} and (workload.get("interactiveReady") or {}).get("status") != "measured":
        block("startup to interactive evidence is missing")
    if (workload.get("queueStarvation") or {}).get("status") == "not-proven":
        block("absence of queue starvation is not proven")
    if (workload.get("resourceErrorContract") or {}).get("status") == "missing":
        block("structured retryable resource-error contract is missing")
    return blockers


def _first_output(command: list[str]) -> str | None:
    try:
        result = subprocess.run(command, cwd=ROOT, capture_output=True, text=True, timeout=30)
    except OSError:
        return None
    if result.returncode:
        return None
    lines = result.stdout.strip().splitlines()
    return lines[0] if lines else None


def _read_optional(path: Path) -> str | None:
    try:
        return path.read_text(encoding="utf-8").strip()
    except OSError:
        return None


def host() -> dict:
    commit = _first_output(["git", "rev-parse", "HEAD"])
    status = subprocess.run(["git", "status", "--porcelain"], cwd=ROOT,
                            capture_output=True, text=True, timeout=30).stdout
    try:
        lock_hash = hashlib.sha256((ROOT / "package-lock.json").read_bytes()).hexdigest()
    except OSError:
        lock_hash = None
    try:
        tsx = json.loads((ROOT / "node_modules" / "tsx" / "package.json").read_text(
            encoding="utf-8"
        ))["version"]
    except (OSError, KeyError, json.JSONDecodeError):
        tsx = None
    cpu_model = platform.processor() or None
    for line in (_read_optional(Path("/proc/cpuinfo")) or "").splitlines():
        if line.startswith("model name"):
            cpu_model = line.split(":", 1)[1].strip()
            break
    ffmpeg = ROOT / ".tools" / "ffmpeg-9.1" / "bin" / "ffmpeg"
    ffprobe = ROOT / ".tools" / "ffmpeg-9.1" / "bin" / "ffprobe"
    return {
        "platform": platform.platform(),
        "machine": platform.machine(),
        "cpus": os.cpu_count(),
        "cpuModel": cpu_model,
        "totalMemoryBytes": os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES"),
        "cgroup": {
            "cpuMax": _read_optional(Path("/sys/fs/cgroup/cpu.max")),
            "memoryMax": _read_optional(Path("/sys/fs/cgroup/memory.max")),
        },
        "node": _first_output(["node", "--version"]),
        "python": platform.python_version(),
        "tsx": tsx,
        "ffmpeg": _first_output([str(ffmpeg), "-version"]),
        "ffprobe": _first_output([str(ffprobe), "-version"]),
        "gitCommit": commit,
        "worktreeDirty": bool(status),
        "worktreeStatusScope": "captured before writing the evidence report",
        "worktreeStatusSha256": hashlib.sha256(status.encode()).hexdigest(),
        "packageLockSha256": lock_hash,
    }


def _process_info(pid: int) -> dict | None:
    try:
        text = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
        fields = text[text.rfind(")") + 2:].split()
        return {
            "pid": pid,
            "state": fields[0],
            "startTicks": int(fields[19]),
            "rssBytes": int(fields[21]) * os.sysconf("SC_PAGE_SIZE"),
        }
    except (OSError, IndexError, ValueError):
        return None


def _process_tree(pid: int) -> list[dict]:
    pending = [pid]
    seen: set[int] = set()
    result = []
    while pending:
        current = pending.pop()
        if current in seen:
            continue
        seen.add(current)
        info = _process_info(current)
        if info is None:
            continue
        result.append(info)
        try:
            children = Path(f"/proc/{current}/task/{current}/children").read_text(
                encoding="utf-8"
            ).split()
            pending.extend(int(child) for child in children)
        except OSError:
            pass
    return result


def _allocated_bytes(root: Path) -> int:
    total = 0
    inodes: set[tuple[int, int]] = set()
    for directory, subdirectories, files in os.walk(root, followlinks=False):
        for name in [".", *subdirectories, *files]:
            path = Path(directory) if name == "." else Path(directory) / name
            try:
                info = path.lstat()
            except OSError:
                continue
            identity = (info.st_dev, info.st_ino)
            if identity not in inodes:
                inodes.add(identity)
                total += info.st_blocks * 512
    return total


class ProcessMonitor:
    """Observed process-tree and temp-disk maxima; polling can miss short peaks."""

    def __init__(self, pid: int, root: Path, interval: float = 0.01):
        self.pid = pid
        self.root = root
        self.interval = interval
        self.stopped = threading.Event()
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.samples = 0
        self.disk_samples = 0
        self.parent_peak = 0
        self.children_peak = 0
        self.total_peak = 0
        self.disk_peak = 0
        self.disk_final = 0
        self.descendants: dict[int, int] = {}

    def sample(self) -> None:
        processes = _process_tree(self.pid)
        parent = next((item for item in processes if item["pid"] == self.pid), None)
        children = [item for item in processes if item["pid"] != self.pid]
        for item in children:
            self.descendants[item["pid"]] = item["startTicks"]
        self.parent_peak = max(self.parent_peak, parent["rssBytes"] if parent else 0)
        children_rss = sum(item["rssBytes"] for item in children)
        self.children_peak = max(self.children_peak, children_rss)
        self.total_peak = max(self.total_peak, (parent["rssBytes"] if parent else 0) + children_rss)
        self.samples += 1
        self.disk_final = _allocated_bytes(self.root)
        self.disk_peak = max(self.disk_peak, self.disk_final)
        self.disk_samples += 1

    def _run(self) -> None:
        while not self.stopped.wait(self.interval):
            self.sample()

    def start(self) -> None:
        self.sample()
        self.thread.start()

    def finish(self) -> None:
        self.stopped.set()
        self.thread.join()
        self.sample()

    def residual_processes(self) -> list[dict]:
        remaining = []
        for pid, start_ticks in self.descendants.items():
            info = _process_info(pid)
            if info and info["startTicks"] == start_ticks:
                remaining.append(info)
        return remaining

    def evidence(self) -> dict:
        limitation = "Polling observes maxima and can miss short-lived peaks; it is not a kernel high-water sum."
        return {
            "memoryPeak": {
                "parentRssBytes": self.parent_peak,
                "childrenRssBytes": self.children_peak,
                "totalRssBytes": self.total_peak,
                "samples": self.samples,
                "intervalMs": self.interval * 1000,
                "method": "linux-proc-polling",
                "limitation": limitation,
            },
            "tempDiskPeakBytes": self.disk_peak,
            "tempDisk": {
                "peakBytes": self.disk_peak,
                "finalBytes": self.disk_final,
                "samples": self.disk_samples,
                "intervalMs": self.interval * 1000,
                "method": "allocated-st_blocks-polling",
                "limitation": limitation,
            },
        }


def run_node(script: str, payload: dict) -> dict:
    """Run one fresh Node measurement and observe its process tree and temp root."""
    with tempfile.TemporaryDirectory(prefix="ave-perf-") as directory:
        root = Path(directory)
        measured_input = {**payload, "root": str(root)}
        command = [
            "node", "--conditions=ave-source", "--import", "tsx", "--input-type=module", "-e", script,
        ]
        if payload.get("tmpfsBytes"):
            command = [
                "unshare", "--user", "--map-root-user", "--mount", "--propagation", "private",
                "/bin/sh", "-c",
                'mount -t tmpfs -o "size=$1" tmpfs "$2" && shift 2 && exec "$@"',
                "ave-perf-tmpfs", str(payload["tmpfsBytes"]), str(root), *command,
            ]
        try:
            process = subprocess.Popen(
                command, cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                env={**os.environ, "TMPDIR": str(root), "AVE_MEASURE_INPUT": json.dumps(measured_input)},
            )
        except OSError as error:
            raise SystemExit(f"measurement could not start; private tmpfs requires Linux unshare/mount: {error}")
        monitor = ProcessMonitor(process.pid, root)
        monitor.start()
        try:
            stdout, stderr = process.communicate(timeout=600)
        except subprocess.TimeoutExpired:
            process.kill()
            stdout, stderr = process.communicate()
            raise SystemExit(f"measurement timed out:\n{stderr[-4000:]}")
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()
            monitor.finish()
        residual = monitor.residual_processes()
        for item in residual:
            if item["state"] != "Z":
                try:
                    os.kill(item["pid"], 9)
                except OSError:
                    pass
        if process.returncode:
            raise SystemExit(f"measurement failed:\n{stderr[-4000:]}")
        result = json.loads(stdout.strip().splitlines()[-1])
        for key, value in monitor.evidence().items():
            result.setdefault(key, value)
        result["residualProcesses"] = residual
        return result


MEASURE = r"""
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ContentAddressedStore } from "@ave/cas";
import { PresentationIndex, Ratio, parseSnapshot } from "@ave/project-model";
import { plan, apply } from "@ave/ave-engine";
import { NativeProjectService } from "./services/daemon/src/native/service.js";
import { identifyRenderEngine } from "./services/daemon/src/native/cache.js";

const input = JSON.parse(process.env.AVE_MEASURE_INPUT ?? "{}");

const frames = input.frames ?? 1000;
const clips = input.clips ?? 20;

const root = input.root;
if (!root) throw new Error("the Python harness must provide an isolated measurement root");
const cas = new ContentAddressedStore(join(root, "cas"));
await cas.initialize();
const db = new DatabaseSync(join(root, "ave.sqlite"));
const service = new NativeProjectService(db, cas, root);
const nativeServiceReadyMs = performance.now();
const engineIdentity = await identifyRenderEngine(process.cwd());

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

const times = { createProject: [], firstFramePlan: [], firstFramePlanHot: [], evaluate: [] };
const samples = input.samples ?? 5;

for (let round = 0; round < samples; round++) {
  let start = performance.now();
  const view = await service.create({ name: `perf-${round}`, snapshot });
  times.createProject.push(performance.now() - start);

  const spans = [];
  for (let i = 0; i < 2000; i++) spans.push({ pts: BigInt(i), duration: 1n });
  const index = PresentationIndex.of(spans, Ratio.reduced(1, 25));
  const indexes = new Map([["A", index]]);

  const planOptions = {
    range: { start: 0n, end: 1n },
    profile: { kind: "preview", width: 1920, height: 1080, fps: [25, 1] },
    encoding: { kind: "h264", quality: 80, audio: "none" },
    indexes, burnCaptions: false,
  };
  start = performance.now();
  const renderPlan = plan(snapshot, planOptions);
  if (!renderPlan.frameSources.length) throw new Error("plan produced no frame");
  times.firstFramePlan.push(performance.now() - start);

  start = performance.now();
  plan(snapshot, planOptions);
  times.firstFramePlanHot.push(performance.now() - start);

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

const rawSamples = Object.fromEntries(Object.entries(times).map(([key, values]) => [key, [...values]]));
const memory = process.memoryUsage();
db.close();
process.stdout.write(JSON.stringify({
  frames, clips, samples, rawSamples,
  engineIdentity,
  codePaths: ["NativeProjectService.create", "ave-engine.plan", "ave-engine.apply"],
  states: {
    nativeServiceReady: "cold-process/native-service-only-not-interactive",
    createProject: "hot-process/new-project",
    firstFramePlan: "hot-process/new-plan-no-render-cache",
    firstFramePlanHot: "hot-process/repeated-identical-plan",
    evaluate: "hot-process/new-revision",
  },
  nativeServiceReady: summary([nativeServiceReadyMs]),
  createProject: summary(times.createProject),
  firstFramePlan: summary(times.firstFramePlan),
  firstFramePlanHot: summary(times.firstFramePlanHot),
  evaluate: summary(times.evaluate),
  displayedFirstFrame: { status: "blocked", reason: "No display or interactive preview is attached; planning is not display." },
  realRendering: { status: "not-measured", reason: "This workload only creates, plans, and evaluates." },
  cache: { hits: 0, misses: 0, stored: 0, rejected: 0, failures: 0, hitRate: null },
  failures: { count: 0, unexpected: 0, samples: [] },
  peakRssBytes: process.resourceUsage().maxRSS * 1024,
  peakRssMethod: "node-process-maxRSS-only-not-parent-plus-child-peak",
  heapUsedBytes: memory.heapUsed,
}));
"""


MEASURE_CANDIDATES = r"""
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ContentAddressedStore } from "@ave/cas";
import { PresentationIndex, Ratio, parseSnapshot } from "@ave/project-model";
import { plan } from "@ave/ave-engine";
import { NativeProjectService } from "./services/daemon/src/native/service.js";
import { identifyRenderEngine } from "./services/daemon/src/native/cache.js";
import { Scheduler, SCHEDULER_LIMITS } from "./services/daemon/src/native/scheduler.js";

const input = JSON.parse(process.env.AVE_MEASURE_INPUT ?? "{}");
const root = input.root;
if (!root) throw new Error("the Python harness must provide an isolated measurement root");
const frames = input.frames ?? 1000;
const clips = input.clips ?? 20;
const samples = input.samples ?? 30;
const cas = new ContentAddressedStore(join(root, "cas"));
await cas.initialize();
const db = new DatabaseSync(join(root, "ave.sqlite"));
const scheduler = new Scheduler();
const service = new NativeProjectService(db, cas, root, { scheduler });
const nativeServiceReadyMs = performance.now();
const engineIdentity = await identifyRenderEngine(process.cwd());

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
      clips: Array.from({ length: clips }, (_, i) => {
        const start = i * Math.floor(frames / clips);
        const end = (i + 1) * Math.floor(frames / clips);
        return { id: `c${i}`, assetId: "A", sourcePts: [start, end], frames: [start, end] };
      }),
    }],
  },
  constraints: [], annotations: [],
});
const spans = Array.from({ length: 2000 }, (_, i) => ({ pts: BigInt(i), duration: 1n }));
const indexes = new Map([["A", PresentationIndex.of(spans, Ratio.reduced(1, 25))]]);
const planOptions = {
  range: { start: 0n, end: 1n },
  profile: { kind: "preview", width: 1920, height: 1080, fps: [25, 1] },
  encoding: { kind: "h264", quality: 80, audio: "none" },
  indexes, burnCaptions: false,
};

const times = {
  createProject: [], candidateCreate: [], candidateEdit: [], candidatePlan: [],
  interactivePlan: [], candidateQueue: [], interactiveQueue: [],
  candidateExecution: [], interactiveExecution: [], dualCandidateWall: [],
};
const failureSamples = [];
let activeBackground = 0, activeInteractive = 0, activeTotal = 0;
let maxBackgroundActive = 0, maxInteractiveActive = 0, maxTotalActive = 0;

async function measured(key, priority, queue, execution, task) {
  const queuedAt = performance.now();
  return scheduler.render(key, async signal => {
    queue.push(performance.now() - queuedAt);
    if (priority === "background") activeBackground++;
    else activeInteractive++;
    activeTotal++;
    maxBackgroundActive = Math.max(maxBackgroundActive, activeBackground);
    maxInteractiveActive = Math.max(maxInteractiveActive, activeInteractive);
    maxTotalActive = Math.max(maxTotalActive, activeTotal);
    const started = performance.now();
    try {
      return await task(signal);
    } finally {
      execution.push(performance.now() - started);
      activeTotal--;
      if (priority === "background") activeBackground--;
      else activeInteractive--;
    }
  }, { key, priority });
}

for (let round = 0; round < samples; round++) {
  let started = performance.now();
  const view = await service.create({ name: `candidate-perf-${round}`, snapshot });
  times.createProject.push(performance.now() - started);
  started = performance.now();
  const a = await service.createCandidate(view.project.id, 1, "A");
  const b = await service.createCandidate(view.project.id, 1, "B");
  times.candidateCreate.push(performance.now() - started);

  const edit = (candidate, name, frames) => measured(
    `candidate-${candidate.candidate.id}`, "background", times.candidateQueue, times.candidateExecution,
    async signal => {
      signal.throwIfAborted();
      const editStarted = performance.now();
      const result = await service.editCandidate({
        project: view.project.id, candidate: candidate.candidate.id,
        requestId: `perf-${round}-${name}`, expectedVersion: 1, signal,
        operations: [{ op: "caption.move", cueId: "line-1", frames }],
      });
      times.candidateEdit.push(performance.now() - editStarted);
      if (result.candidate.version !== 2) throw new Error("candidate did not advance exactly once");
      const candidateSnapshot = await service.candidateSnapshot(view.project.id, candidate.candidate.id);
      const planStarted = performance.now();
      plan(candidateSnapshot, planOptions);
      times.candidatePlan.push(performance.now() - planStarted);
      return result.candidate.id;
    },
  );
  const interactive = measured(
    `interactive-${round}`, "interactive", times.interactiveQueue, times.interactiveExecution,
    async signal => {
      signal.throwIfAborted();
      const planStarted = performance.now();
      plan(snapshot, planOptions);
      times.interactivePlan.push(performance.now() - planStarted);
      return "planned";
    },
  );

  const wallStarted = performance.now();
  const results = await Promise.allSettled([
    edit(a, "a", [12, 18]), edit(b, "b", [2, 8]), interactive,
  ]);
  times.dualCandidateWall.push(performance.now() - wallStarted);
  for (const result of results) {
    if (result.status === "rejected") {
      failureSamples.push({ round, message: String(result.reason?.message ?? result.reason) });
    }
  }
  const working = await service.get(view.project.id);
  if (working.project.version !== 1 || working.head.id !== view.head.id) {
    throw new Error("candidate work changed the working revision");
  }
}

const summary = values => {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return { samples: 0, p50: null, p95: null, max: null, mean: null, unit: "ms" };
  return {
    samples: sorted.length,
    p50: sorted[Math.floor(sorted.length * 0.5)],
    p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))],
    max: sorted[sorted.length - 1],
    mean: sorted.reduce((sum, value) => sum + value, 0) / sorted.length,
    unit: "ms",
  };
};
const entries = Object.fromEntries(Object.entries(times).map(([key, values]) => [key, summary(values)]));
const rawSamples = Object.fromEntries(Object.entries(times).map(([key, values]) => [key, [...values]]));
db.close();
process.stdout.write(JSON.stringify({
  frames, clips, samples, ...entries, rawSamples,
  engineIdentity,
  codePaths: ["NativeProjectService.createCandidate", "NativeProjectService.editCandidate",
    "NativeProjectService.candidateSnapshot", "Scheduler.render", "ave-engine.plan"],
  states: {
    nativeServiceReady: "cold-process/native-service-only-not-interactive",
    candidateEdit: "hot-process/new-candidate-revision",
    candidatePlan: "hot-process/new-plan-no-render-cache",
    interactivePlan: "hot-process/new-plan-not-displayed",
  },
  nativeServiceReady: summary([nativeServiceReadyMs]),
  schedulerLimits: SCHEDULER_LIMITS,
  maxBackgroundActive, maxInteractiveActive, maxTotalActive,
  queueStarvation: { status: "not-proven", reason: "Finite local samples and no frozen queueing budget cannot prove absence of starvation." },
  displayedFirstFrame: { status: "blocked", reason: "Interactive work is engine planning only; no display is attached." },
  realRendering: { status: "not-measured", reason: "Candidate and interactive tasks stop at planning." },
  cache: { hits: 0, misses: 0, stored: 0, rejected: 0, failures: 0, hitRate: null },
  failures: { count: failureSamples.length, unexpected: failureSamples.length, samples: failureSamples },
  peakRssBytes: process.resourceUsage().maxRSS * 1024,
  peakRssMethod: "node-process-maxRSS-only-not-parent-plus-child-peak",
}));
"""


MEASURE_CANCELLATION = r"""
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Scheduler } from "./services/daemon/src/native/scheduler.js";
import { Staging } from "./services/daemon/src/native/staging.js";
import { isolationAvailable, runIsolated } from "./services/daemon/src/native/isolated.js";
import { identifyRenderEngine } from "./services/daemon/src/native/cache.js";

const input = JSON.parse(process.env.AVE_MEASURE_INPUT ?? "{}");
const root = input.root;
if (!root) throw new Error("the Python harness must provide an isolated measurement root");
const samples = input.samples ?? 3;
const engineIdentity = await identifyRenderEngine(process.cwd());
const db = new DatabaseSync(join(root, "ave.sqlite"));
const staging = new Staging(root, db);
const times = {
  startToProgress: [], cancelToSubscriber: [], cancelToDirectChildExit: [], cancelToCleanup: [],
};
const cleanupVerified = [];
const failureSamples = [];
const cancellationErrors = [];
let expectedCancellations = 0;
let progressEvents = 0;

for (let round = 0; round < samples; round++) {
  const scheduler = new Scheduler();
  const controller = new AbortController();
  const directory = await staging.create("render");
  const output = join(directory, "cancel.mp4");
  let resolveProgress, rejectProgress, resolveTaskDone;
  const progressed = new Promise((resolve, reject) => { resolveProgress = resolve; rejectProgress = reject; });
  const taskDone = new Promise(resolve => { resolveTaskDone = resolve; });
  let diagnostics = "";
  const renderStarted = performance.now();
  const pending = scheduler.render(`cancel-${round}`, async signal => {
    try {
      await runIsolated({
        program: "ffmpeg", stage: directory, inputs: [], signal, timeout: 120_000,
        limit: 1024 * 1024,
        args: [
          "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe",
          "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=25", "-t", "60",
          "-c:v", "libx264", "-threads", "2", "-progress", "pipe:1", "-nostats",
          "-y", output,
        ],
        onOutput: () => { progressEvents++; resolveProgress(); },
        onErrorOutput: text => { diagnostics = (diagnostics + text).slice(-4000); },
      });
      return "unexpected-completion";
    } finally {
      resolveTaskDone();
    }
  }, { key: `cancel-${round}`, priority: "interactive", signal: controller.signal });

  const timeout = setTimeout(() => rejectProgress(new Error("FFmpeg produced no progress before timeout")), 15_000);
  try {
    await Promise.race([
      progressed,
      taskDone.then(() => { throw new Error(`FFmpeg exited before cancellation: ${diagnostics}`); }),
    ]);
  } catch (error) {
    controller.abort();
    await pending.catch(() => undefined);
    await taskDone;
    await scheduler.drain();
    await staging.release(directory);
    throw error;
  } finally {
    clearTimeout(timeout);
  }
  times.startToProgress.push(performance.now() - renderStarted);

  const cancelStarted = performance.now();
  controller.abort();
  const subscriberError = await pending.then(() => null, error => error);
  times.cancelToSubscriber.push(performance.now() - cancelStarted);
  await taskDone;
  times.cancelToDirectChildExit.push(performance.now() - cancelStarted);
  await scheduler.drain();
  await staging.release(directory);
  times.cancelToCleanup.push(performance.now() - cancelStarted);

  const remaining = (await readdir(root)).filter(name => name.startsWith("render-"));
  const load = scheduler.load;
  const clean = remaining.length === 0 && load.decoders === 0 && load.interactive === 0 &&
    load.background === 0 && load.waiting === 0;
  cleanupVerified.push(clean);
  const code = subscriberError?.code ?? null;
  cancellationErrors.push({ round, code, message: String(subscriberError?.message ?? "no error"), diagnostics });
  if (code === "CANCELLED") expectedCancellations++;
  else failureSamples.push({ round, message: `subscriber cancellation code was ${code}` });
  if (!clean) failureSamples.push({ round, message: `cleanup/load was not clear: ${JSON.stringify({ remaining, load })}` });
}

const summary = values => {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return { samples: 0, p50: null, p95: null, max: null, mean: null, unit: "ms" };
  return {
    samples: sorted.length,
    p50: sorted[Math.floor(sorted.length * 0.5)],
    p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))],
    max: sorted[sorted.length - 1],
    mean: sorted.reduce((sum, value) => sum + value, 0) / sorted.length,
    unit: "ms",
  };
};
const entries = Object.fromEntries(Object.entries(times).map(([key, values]) => [key, summary(values)]));
const rawSamples = Object.fromEntries(Object.entries(times).map(([key, values]) => [key, [...values]]));
db.close();
process.stdout.write(JSON.stringify({
  samples, ...entries, rawSamples, expectedCancellations, cleanupVerified, cancellationErrors,
  engineIdentity,
  codePaths: ["Scheduler.render", "runIsolated", "process.run", "Staging.create", "Staging.release"],
  states: {
    startToProgress: "hot-process/new-real-FFmpeg-child",
    cancelToDirectChildExit: "hot-process/abort-after-real-progress",
    cancelToCleanup: "hot-process/abort-and-staging-release",
  },
  isolation: { available: isolationAvailable(), directChild: isolationAvailable() ? "ave-guard" : "ffmpeg" },
  realRendering: {
    status: progressEvents > 0 ? "started-and-cancelled" : "not-measured",
    decodedFrames: 0, publishedFrames: 0,
    reason: "A real FFmpeg encoder started and was cancelled; no completed output was decoded, published, or displayed.",
  },
  displayedFirstFrame: { status: "blocked", reason: "No preview display is attached." },
  progressEvidence: { rawFfmpegProgressEvents: progressEvents, displayedProgress: "not-measured" },
  cache: { hits: 0, misses: 0, stored: 0, rejected: 0, failures: 0, hitRate: null },
  failures: { count: failureSamples.length, unexpected: failureSamples.length, samples: failureSamples },
  peakRssBytes: process.resourceUsage().maxRSS * 1024,
  peakRssMethod: "node-process-maxRSS-only-not-parent-plus-child-peak",
}));
"""


MEASURE_4K = r"""
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ContentAddressedStore } from "@ave/cas";
import { PresentationIndex, Ratio, parseSnapshot } from "@ave/project-model";
import { plan } from "@ave/ave-engine";
import { executePlan } from "./services/daemon/src/native/execute.js";
import { Staging } from "./services/daemon/src/native/staging.js";
import { RenderCache, identifyRenderEngine } from "./services/daemon/src/native/cache.js";
import { binaries, run } from "./services/daemon/src/runtime.js";

const input = JSON.parse(process.env.AVE_MEASURE_INPUT ?? "{}");
const root = input.root;
if (!root) throw new Error("the Python harness must provide an isolated measurement root");
const samples = input.samples ?? 3;
const width = 3840, height = 2160;
const setupStarted = performance.now();
const baseFile = join(root, "base-4k.mp4");
await run(binaries.ffmpeg, [
  "-nostdin", "-v", "error", "-xerror", "-f", "lavfi", "-i", "testsrc2=s=3840x2160:r=25",
  "-frames:v", "2", "-c:v", "libx264", "-preset", "ultrafast", "-threads", "2",
  "-pix_fmt", "yuv420p", "-video_track_timescale", "25", "-y", baseFile,
]);
const overlayFiles = [];
for (const [index, color] of ["red", "green", "blue"].entries()) {
  const file = join(root, `overlay-${index}.png`);
  await run(binaries.ffmpeg, [
    "-nostdin", "-v", "error", "-xerror", "-f", "lavfi", "-i", `color=c=${color}@0.5:s=960x540:r=25`,
    "-frames:v", "1", "-c:v", "png", "-pix_fmt", "rgba", "-update", "1", "-y", file,
  ]);
  overlayFiles.push(file);
}

const cas = new ContentAddressedStore(join(root, "cas"));
await cas.initialize();
const base = await cas.importFile(baseFile, "video/mp4");
const overlays = [];
for (const file of overlayFiles) overlays.push(await cas.importFile(file, "image/png"));
const db = new DatabaseSync(join(root, "ave.sqlite"));
const staging = new Staging(root, db);
const snapshot = parseSnapshot({
  format: "ave", schemaVersion: 1,
  assets: [
    { id: "A", sha256: base.sha256, videoTimeBase: [1, 25] },
    ...overlays.map((overlay, index) => ({ id: `G${index}`, sha256: overlay.sha256 })),
  ],
  fonts: [],
  sequence: {
    id: "seq-4k", size: [width, height], fps: [25, 1], audioRate: 48000,
    tracks: [{
      id: "main", kind: "linked-av",
      clips: [{ id: "base", assetId: "A", sourcePts: [0, 2], frames: [0, 2] }],
    }, ...overlays.map((_, index) => ({
      id: `graphics-${index}`, kind: "graphic",
      layers: [{
        id: `overlay-${index}`, frames: [0, 2], order: index + 1,
        opacity: [1, 1], source: { assetId: `G${index}` },
      }],
    }))],
  },
  constraints: [], annotations: [],
});
const spans = [0, 1].map(i => ({ pts: BigInt(i), duration: 1n }));
const indexes = new Map([["A", PresentationIndex.of(spans, Ratio.reduced(1, 25))]]);
const renderPlan = plan(snapshot, {
  range: { start: 0n, end: 1n },
  profile: { kind: "preview", width, height, fps: [25, 1] },
  encoding: { kind: "h264", quality: 80, audio: "none" },
  indexes, burnCaptions: false,
});
if (renderPlan.frameSources.length !== 1 || renderPlan.layers.length !== 4) {
  throw new Error("4K workload did not produce one base frame and three graphic layers");
}
const sources = new Map([
  ["A", cas.pathFor({ sha256: base.sha256 })],
  ...overlays.map((overlay, index) => [`G${index}`, cas.pathFor({ sha256: overlay.sha256 })]),
]);
const geometry = new Map([["A", { width, height }]]);
const engineIdentity = await identifyRenderEngine(process.cwd());
const cache = new RenderCache(join(root, "cache"), cas, engineIdentity);
const cacheInput = {
  plan: renderPlan,
  resources: [base.sha256, ...overlays.map(overlay => overlay.sha256)],
  specification: JSON.stringify({ width, height, fps: [25, 1], encoding: "h264-80", range: [0, 1] }),
};
const sourceSetupMs = performance.now() - setupStarted;

async function probeFrames(file) {
  const output = await run(binaries.ffprobe, [
    "-v", "error", "-count_frames", "-select_streams", "v:0",
    "-show_entries", "stream=nb_read_frames", "-of", "json", file,
  ]);
  return Number(JSON.parse(output.toString()).streams[0].nb_read_frames);
}

const times = { renderCold: [], renderHotCacheHit: [] };
const coldDecodedFrames = [], hotDecodedFrames = [], cacheHitHashMatched = [], cleanupVerified = [];
for (let round = 0; round < samples; round++) {
  await cache.clear();
  const coldStarted = performance.now();
  const missed = await cache.lookup(cacheInput);
  if (missed) throw new Error("cleared cache unexpectedly hit");
  const result = await executePlan({
    plan: renderPlan, cas, staging, sources, geometry,
    signal: new AbortController().signal,
    memoryEstimate: 512 * 1024 * 1024,
  });
  const decodedFrames = await probeFrames(result.file);
  if (decodedFrames !== 1) throw new Error(`independent QA decoded ${decodedFrames} frames instead of 1`);
  const blob = await cas.putBytes(await readFile(result.file), "video/mp4");
  await cache.store(cacheInput, blob, {
    decodedFrames, video: true, audio: false, duration: 1 / 25,
  }, result.audioAdjustments);
  await staging.release(result.directory);
  const remaining = (await readdir(root)).filter(name => name.startsWith("render-"));
  cleanupVerified.push(remaining.length === 0);
  coldDecodedFrames.push(decodedFrames);
  times.renderCold.push(performance.now() - coldStarted);

  const hotStarted = performance.now();
  const hit = await cache.lookup(cacheInput);
  if (!hit?.qa || !await cas.verifyBlob(hit.blob)) throw new Error("hot cache hit was not verified");
  cacheHitHashMatched.push(hit.blob.sha256 === blob.sha256);
  hotDecodedFrames.push(hit.qa.decodedFrames);
  times.renderHotCacheHit.push(performance.now() - hotStarted);
}

const summary = values => {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return { samples: 0, p50: null, p95: null, max: null, mean: null, unit: "ms" };
  return {
    samples: sorted.length,
    p50: sorted[Math.floor(sorted.length * 0.5)],
    p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))],
    max: sorted[sorted.length - 1],
    mean: sorted.reduce((sum, value) => sum + value, 0) / sorted.length,
    unit: "ms",
  };
};
const stats = cache.statistics;
const entries = Object.fromEntries(Object.entries(times).map(([key, values]) => [key, summary(values)]));
const rawSamples = Object.fromEntries(Object.entries(times).map(([key, values]) => [key, [...values]]));
db.close();
process.stdout.write(JSON.stringify({
  frames: 2, clips: 1, samples, width, height, layerCount: renderPlan.layers.length,
  renderedFramesPerSample: 1, ...entries, rawSamples, coldDecodedFrames, hotDecodedFrames,
  cacheHitHashMatched, cleanupVerified, sourceSetup: summary([sourceSetupMs]),
  codePaths: ["ave-engine.plan", "executePlan", "runIsolated", "FFprobe count_frames",
    "RenderCache.lookup", "RenderCache.store", "Staging.release"],
  states: {
    renderCold: "hot-process/cold-cache/real-render-and-independent-QA",
    renderHotCacheHit: "hot-process/hot-cache/verified-blob-and-resources/no-render",
    sourceSetup: "cold-process/fixture-generation-not-interactive-startup",
  },
  engineIdentity,
  conditions: { base: "2-frame 3840x2160 H.264, 25 fps", overlays: "three 960x540 RGBA PNG layers", range: [0, 1] },
  realRendering: {
    status: coldDecodedFrames.every(frames => frames === 1) ? "measured-and-decoded" : "failed",
    qaMethod: "independent pinned FFprobe -count_frames",
    displayed: false,
  },
  displayedFirstFrame: { status: "blocked", reason: "Decoded output is not an actually displayed interactive preview frame." },
  cache: {
    ...stats, failures: 0,
    hitRate: stats.hits + stats.misses ? stats.hits / (stats.hits + stats.misses) : null,
  },
  failures: { count: 0, unexpected: 0, samples: [] },
  peakRssBytes: process.resourceUsage().maxRSS * 1024,
  peakRssMethod: "node-process-maxRSS-only-not-parent-plus-child-peak",
  heapUsedBytes: process.memoryUsage().heapUsed,
}));
"""


MEASURE_DISK = r"""
import { statfsSync } from "node:fs";
import { open, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ContentAddressedStore } from "@ave/cas";
import { PresentationIndex, Ratio, parseSnapshot } from "@ave/project-model";
import { plan } from "@ave/ave-engine";
import { executePlan } from "./services/daemon/src/native/execute.js";
import { Staging } from "./services/daemon/src/native/staging.js";
import { RenderCache, identifyRenderEngine } from "./services/daemon/src/native/cache.js";
import { binaries, run } from "./services/daemon/src/runtime.js";

const input = JSON.parse(process.env.AVE_MEASURE_INPUT ?? "{}");
const root = input.root;
if (!root) throw new Error("the Python harness must provide an isolated measurement root");
const samples = input.samples ?? 3;
const tmpfsBytes = input.tmpfsBytes ?? 32 * 1024 * 1024;
const reserveBytes = input.reserveBytes ?? 128 * 1024;
function diskInfo() {
  const info = statfsSync(root, { bigint: true });
  return {
    total: Number(info.blocks * info.bsize),
    free: Number(info.bavail * info.bsize),
    used: Number((info.blocks - info.bfree) * info.bsize),
  };
}
if (diskInfo().total !== tmpfsBytes) {
  throw new Error(`disk-pressure refused: expected private ${tmpfsBytes}-byte tmpfs, found ${diskInfo().total}`);
}
let tempDiskPeakBytes = 0, tempDiskFinalBytes = 0, tempDiskSamples = 0;
function sampleDisk() {
  const info = diskInfo();
  tempDiskFinalBytes = info.used;
  tempDiskPeakBytes = Math.max(tempDiskPeakBytes, info.used);
  tempDiskSamples++;
}
const diskTimer = setInterval(sampleDisk, 5);
sampleDisk();
const setupStarted = performance.now();

const width = 160, height = 90, sourceFrames = 30, renderedFrames = 20;
const sourceFile = join(root, "source.mp4");
await run(binaries.ffmpeg, [
  "-nostdin", "-v", "error", "-xerror", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=25",
  "-frames:v", String(sourceFrames), "-c:v", "libx264", "-preset", "ultrafast", "-threads", "2",
  "-pix_fmt", "yuv420p", "-video_track_timescale", "25", "-y", sourceFile,
]);
const cas = new ContentAddressedStore(join(root, "cas"));
await cas.initialize();
const base = await cas.importFile(sourceFile, "video/mp4");
const db = new DatabaseSync(join(root, "ave.sqlite"));
const staging = new Staging(root, db);
const snapshot = parseSnapshot({
  format: "ave", schemaVersion: 1,
  assets: [{ id: "A", sha256: base.sha256, videoTimeBase: [1, 25] }],
  fonts: [],
  sequence: {
    id: "seq-disk", size: [width, height], fps: [25, 1], audioRate: 48000,
    tracks: [{ id: "main", kind: "linked-av", clips: [
      { id: "base", assetId: "A", sourcePts: [0, sourceFrames], frames: [0, sourceFrames] },
    ] }],
  },
  constraints: [], annotations: [],
});
const spans = Array.from({ length: sourceFrames }, (_, i) => ({ pts: BigInt(i), duration: 1n }));
const indexes = new Map([["A", PresentationIndex.of(spans, Ratio.reduced(1, 25))]]);
const renderPlan = plan(snapshot, {
  range: { start: 0n, end: BigInt(renderedFrames) },
  profile: { kind: "preview", width, height, fps: [25, 1] },
  encoding: { kind: "h264", quality: 80, audio: "none" },
  indexes, burnCaptions: false,
});
const sources = new Map([["A", cas.pathFor({ sha256: base.sha256 })]]);
const geometry = new Map([["A", { width, height }]]);
const execute = () => executePlan({
  plan: renderPlan, cas, staging, sources, geometry,
  signal: new AbortController().signal, memoryEstimate: 64 * 1024 * 1024,
});
async function probeFrames(file) {
  const output = await run(binaries.ffprobe, [
    "-v", "error", "-count_frames", "-select_streams", "v:0",
    "-show_entries", "stream=nb_read_frames", "-of", "json", file,
  ]);
  return Number(JSON.parse(output.toString()).streams[0].nb_read_frames);
}
async function renderDirectories() {
  return (await readdir(root)).filter(name => name.startsWith("render-"));
}

const engineIdentity = await identifyRenderEngine(process.cwd());
const cache = new RenderCache(join(root, "cache"), cas, engineIdentity);
const cacheInput = {
  plan: renderPlan, resources: [base.sha256],
  specification: JSON.stringify({ width, height, frames: renderedFrames, encoding: "h264-80" }),
};
const cleanupVerified = [], cacheHitHashMatched = [];
const coldStarted = performance.now();
if (await cache.lookup(cacheInput)) throw new Error("new cache unexpectedly hit");
const initial = await execute();
const initialDecoded = await probeFrames(initial.file);
if (initialDecoded !== renderedFrames) throw new Error("initial render QA frame count mismatch");
const blob = await cas.putBytes(await readFile(initial.file), "video/mp4");
await cache.store(cacheInput, blob, {
  decodedFrames: initialDecoded, video: true, audio: false, duration: renderedFrames / 25,
}, initial.audioAdjustments);
await staging.release(initial.directory);
const cacheColdMs = performance.now() - coldStarted;
cleanupVerified.push((await renderDirectories()).length === 0);
const hotStarted = performance.now();
const hot = await cache.lookup(cacheInput);
if (!hot?.qa || !await cas.verifyBlob(hot.blob)) throw new Error("initial hot cache entry did not verify");
const cacheHotMs = performance.now() - hotStarted;
cacheHitHashMatched.push(hot.blob.sha256 === blob.sha256);
const sourceSetupMs = performance.now() - setupStarted;

async function fillPressure(path) {
  const handle = await open(path, "w");
  let bytes = 0, errorCode = null;
  try {
    for (;;) {
      const free = diskInfo().free;
      if (free <= reserveBytes) break;
      const amount = Math.min(64 * 1024, free - reserveBytes);
      const { bytesWritten } = await handle.write(Buffer.alloc(amount));
      bytes += bytesWritten;
      if (!bytesWritten) break;
    }
  } catch (error) {
    errorCode = error.code ?? String(error);
  } finally {
    await handle.close();
  }
  return { bytes, errorCode };
}

const times = { renderPressure: [], retryAfterCleanup: [] };
const pressureSetup = [], pressureErrors = [], spaceProbeErrorCodes = [], spaceProbeBytes = [], retryDecodedFrames = [];
const failureSamples = [];
let expectedPressureFailures = 0, pressureErrorCount = 0;
for (let round = 0; round < samples; round++) {
  const pressureFile = join(root, `pressure-${round}.bin`);
  const fill = await fillPressure(pressureFile);
  const freeBeforeRenderBytes = diskInfo().free;
  pressureSetup.push({ round, ...fill, freeBeforeRenderBytes });
  if (fill.errorCode && freeBeforeRenderBytes > reserveBytes) {
    failureSamples.push({ round, message: `pressure setup failed before reaching reserve: ${fill.errorCode}` });
  }

  const pressureStarted = performance.now();
  let pressureResult = null, pressureError = null;
  try {
    pressureResult = await execute();
  } catch (error) {
    pressureError = error;
  }
  times.renderPressure.push(performance.now() - pressureStarted);
  if (pressureError) pressureErrorCount++;
  if (pressureResult) await staging.release(pressureResult.directory);
  const pressureCleanup = (await renderDirectories()).length === 0;
  cleanupVerified.push(pressureCleanup);
  const freeAfterFailureBytes = diskInfo().free;

  const probeFile = join(root, `space-probe-${round}.bin`);
  let spaceProbeErrorCode = null, probeBytes = 0;
  try {
    const handle = await open(probeFile, "w");
    try {
      while (probeBytes < 1024 * 1024) {
        const { bytesWritten } = await handle.write(Buffer.alloc(Math.min(64 * 1024, 1024 * 1024 - probeBytes)));
        if (!bytesWritten) break;
        probeBytes += bytesWritten;
      }
    } finally {
      await handle.close();
    }
  } catch (error) {
    spaceProbeErrorCode = error.code ?? String(error);
  } finally {
    await rm(probeFile, { force: true });
  }
  spaceProbeErrorCodes.push(spaceProbeErrorCode);
  spaceProbeBytes.push(probeBytes);
  const publishedResults = pressureResult ? 1 : 0;
  pressureErrors.push({
    round,
    errorCode: pressureError?.code ?? null,
    message: String(pressureError?.message ?? "render unexpectedly succeeded"),
    retryable: pressureError?.retryable ?? null,
    spaceProbeErrorCode,
    freeBeforeRenderBytes,
    freeAfterFailureBytes,
    cleanupReclaimedBytes: freeAfterFailureBytes - freeBeforeRenderBytes,
    pressureCleanup,
    publishedResults,
  });
  if (pressureError && spaceProbeErrorCode === "ENOSPC" && pressureCleanup && !publishedResults) {
    expectedPressureFailures++;
  } else {
    failureSamples.push({ round, message: "pressure did not produce the expected ENOSPC failure and clean refusal" });
  }

  await rm(pressureFile, { force: true });
  const freeAfterReclaimBytes = diskInfo().free;
  pressureErrors[pressureErrors.length - 1].freeAfterReclaimBytes = freeAfterReclaimBytes;
  const retryStarted = performance.now();
  let retryResult = null, retryError = null;
  try {
    retryResult = await execute();
    const decoded = await probeFrames(retryResult.file);
    if (decoded !== renderedFrames) throw new Error(`retry decoded ${decoded} frames instead of ${renderedFrames}`);
    retryDecodedFrames.push(decoded);
  } catch (error) {
    retryError = error;
    failureSamples.push({ round, message: `retry after cleanup failed: ${error.message}` });
  } finally {
    if (retryResult) await staging.release(retryResult.directory);
  }
  times.retryAfterCleanup.push(performance.now() - retryStarted);
  const retryCleanup = (await renderDirectories()).length === 0;
  cleanupVerified.push(retryCleanup);
  if (!retryCleanup) failureSamples.push({ round, message: "retry left a staging directory" });
}

const summary = values => {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return { samples: 0, p50: null, p95: null, max: null, mean: null, unit: "ms" };
  return {
    samples: sorted.length,
    p50: sorted[Math.floor(sorted.length * 0.5)],
    p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))],
    max: sorted[sorted.length - 1],
    mean: sorted.reduce((sum, value) => sum + value, 0) / sorted.length,
    unit: "ms",
  };
};
const entries = Object.fromEntries(Object.entries(times).map(([key, values]) => [key, summary(values)]));
const rawSamples = Object.fromEntries(Object.entries(times).map(([key, values]) => [key, [...values]]));
const stats = cache.statistics;
const structuredRetryable = pressureErrors.length > 0 && pressureErrors.every(error =>
  error.errorCode === "RESOURCE_EXHAUSTED" && error.retryable === true);
db.close();
clearInterval(diskTimer);
sampleDisk();
process.stdout.write(JSON.stringify({
  frames: sourceFrames, clips: 1, samples, renderedFrames, ...entries, rawSamples,
  cacheCold: summary([cacheColdMs]), cacheHot: summary([cacheHotMs]), sourceSetup: summary([sourceSetupMs]),
  expectedPressureFailures, pressureErrorCount, pressureSetup, pressureErrors, spaceProbeErrorCodes, spaceProbeBytes,
  retryDecodedFrames, cleanupVerified, cacheHitHashMatched,
  engineIdentity,
  codePaths: ["ave-engine.plan", "executePlan", "runIsolated", "Staging.release",
    "RenderCache.lookup", "RenderCache.store", "FFprobe count_frames"],
  states: {
    cacheCold: "hot-process/cold-cache/real-render",
    cacheHot: "hot-process/hot-cache/verified-hit",
    renderPressure: "hot-process/private-tmpfs-low-space",
    retryAfterCleanup: "hot-process/after-space-reclaim/real-render-and-QA",
  },
  conditions: {
    filesystem: "private tmpfs in user/mount namespace", tmpfsBytes, reserveBytes,
    source: "30-frame 160x90 H.264, 25 fps", scope: "executePlan and staging, not full Studio export",
  },
  resourceErrorContract: {
    status: structuredRetryable ? "observed" : "missing",
    reason: structuredRetryable ? "Structured retryable RESOURCE_EXHAUSTED observed." :
      "The observed executor error was not a structured retryable RESOURCE_EXHAUSTED; raw error details are preserved.",
  },
  realRendering: {
    status: expectedPressureFailures === samples && retryDecodedFrames.length === samples &&
      retryDecodedFrames.every(frames => frames === renderedFrames) ?
      "measured-pressure-failure-and-successful-retry" : "partial-or-failed",
    qaMethod: "independent pinned FFprobe -count_frames", displayed: false,
  },
  displayedFirstFrame: { status: "blocked", reason: "No interactive display is attached." },
  cache: {
    ...stats, failures: 0,
    hitRate: stats.hits + stats.misses ? stats.hits / (stats.hits + stats.misses) : null,
  },
  failures: {
    count: failureSamples.length, unexpected: failureSamples.length,
    expected: expectedPressureFailures, totalObserved: expectedPressureFailures + failureSamples.length,
    samples: failureSamples,
  },
  tempDiskPeakBytes,
  tempDisk: {
    peakBytes: tempDiskPeakBytes, finalBytes: tempDiskFinalBytes, samples: tempDiskSamples,
    intervalMs: 5, method: "private-tmpfs-statfs-polling",
    limitation: "Polling inside the mount namespace observes allocated tmpfs blocks and can miss short peaks.",
  },
  peakRssBytes: process.resourceUsage().maxRSS * 1024,
  peakRssMethod: "node-process-maxRSS-only-not-parent-plus-child-peak",
}));
"""


def workload_definitions(samples: int = 30, stress_samples: int = 3) -> list[dict]:
    if samples <= 0 or stress_samples <= 0:
        raise ValueError("sample counts must be positive")
    return [
        {"name": "short timeline", "kind": "timeline", "frames": 1_000, "clips": 20,
         "fps": 25, "samples": samples},
        {"name": "long timeline", "kind": "timeline", "frames": 90_000, "clips": 200,
         "fps": 25, "durationSeconds": 3600, "samples": samples},
        {"name": "4K multi-layer", "kind": "4k", "width": 3840, "height": 2160,
         "samples": stress_samples},
        {"name": "dual-candidate concurrency", "kind": "candidates", "frames": 90_000, "clips": 200,
         "fps": 25, "durationSeconds": 3600, "samples": samples},
        {"name": "disk-pressure", "kind": "disk", "samples": stress_samples,
         "tmpfsBytes": 32 * 1024 * 1024, "reserveBytes": 128 * 1024},
        {"name": "cancellation", "kind": "cancellation", "samples": stress_samples},
    ]


MEASUREMENTS = {
    "timeline": MEASURE,
    "4k": MEASURE_4K,
    "candidates": MEASURE_CANDIDATES,
    "disk": MEASURE_DISK,
    "cancellation": MEASURE_CANCELLATION,
}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "research" / "performance" / "local-evidence.json")
    parser.add_argument("--budget", type=Path, default=ROOT / "research" / "performance" / "budgets.v1.json")
    parser.add_argument("--samples", type=positive_int, default=30)
    parser.add_argument("--stress-samples", type=positive_int, default=3)
    args = parser.parse_args()
    workloads = workload_definitions(args.samples, args.stress_samples)
    report = {
        "schemaVersion": 1,
        "evidenceType": "local-candidate-measurements-not-fixed-reference",
        "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "latencyUnit": "ms",
        "percentileMethod": "zero-based sorted indices: p50=floor(n*0.5), p95=min(n-1,floor(n*0.95))",
        "host": host(),
        "workloads": [],
    }
    blockers: list[str] = []
    for workload in workloads:
        started = time.time()
        try:
            result = run_node(MEASUREMENTS[workload["kind"]], workload)
            status = "measured-partial"
        except SystemExit as error:
            result = {
                "status": "blocked", "error": str(error),
                "failures": {"count": 1, "unexpected": 1, "samples": [{"message": str(error)}]},
                "residualProcesses": [],
            }
            status = "blocked"
            blockers.append(f"{workload['name']}: measurement blocked: {error}")
        entry = {
            "name": workload["name"], "kind": workload["kind"], "status": status,
            "elapsedSeconds": round(time.time() - started, 2),
            **{key: value for key, value in workload.items() if key not in {"name", "kind"}},
            **result,
        }
        blockers.extend(evidence_blockers(entry))
        report["workloads"].append(entry)
        print(f"{workload['name']}: kind={workload['kind']} status={status}")
        for key, value in result.items():
            if isinstance(value, dict) and "samples" in value and "p50" in value:
                if value["samples"] and value["p50"] is not None:
                    print(f"  {key:24s} n={value['samples']} p50={value['p50']:.3f}ms "
                          f"p95={value['p95']:.3f}ms max={value['max']:.3f}ms")
                else:
                    print(f"  {key:24s} n=0 (no samples)")
        memory = result.get("memoryPeak") or {}
        if memory.get("totalRssBytes") is not None:
            print(f"  observed parent+child RSS peak {memory['totalRssBytes'] / 1024 ** 2:.1f} MiB "
                  f"({memory.get('method', 'unknown')}; polling may miss peaks)")
        if result.get("tempDiskPeakBytes") is not None:
            print(f"  observed temp-disk peak {result['tempDiskPeakBytes'] / 1024 ** 2:.1f} MiB")
        cache = result.get("cache") or {}
        if cache:
            print(f"  cache hits={cache.get('hits')} misses={cache.get('misses')} "
                  f"failures={cache.get('failures')}")

    peak = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss * 1024
    report["childrenPeakRssBytes"] = peak
    report["childrenPeakRssMethod"] = "rusage-max-single-child-not-parent-plus-child-tree-peak"
    try:
        budget = json.loads(args.budget.read_text(encoding="utf-8"))
        blockers.extend(budget_blockers(report, budget))
        report["budget"] = {"path": str(args.budget), "schemaVersion": budget.get("schemaVersion"),
                            "status": budget.get("status")}
    except (OSError, json.JSONDecodeError) as error:
        blockers.append(f"budget table {args.budget} is missing or invalid: {error}")
        report["budget"] = {"path": str(args.budget), "status": "missing"}
    report["acceptance"] = {"item": "P6-05", "status": "blocked" if blockers else "evaluated",
                            "blockers": blockers}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"\nrecorded measurements in {args.output}")
    print(f"host: {report['host']['cpus']} cpus, "
          f"{report['host']['totalMemoryBytes'] / 1024 ** 3:.0f} GiB, {report['host']['node']}")
    if blockers:
        print("P6-05 BLOCKED:")
        for blocker in blockers:
            print(f"  - {blocker}")
        return 2
    print("Local budget checks passed; this is not a complete P6-05 acceptance record.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
