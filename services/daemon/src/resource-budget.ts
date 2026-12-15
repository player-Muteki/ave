import { readFileSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import { posix } from "node:path";
import { audioExport, EditorError, type JobInput, type Revision, type WorkerTask } from "@ave/contracts";
import { assetItems } from "./document.js";

const gib = 1024 ** 3;
const reserve = Math.min(4 * gib, Math.max(2 * gib, totalmem() / 5));
const startupGiB: Record<WorkerTask, number> = {
  generate: 6, relight: 6, segment: 3, separate: 2, enhance: 2, transcribe: 1,
};
const exhausted = () => new EditorError("RESOURCE_EXHAUSTED", "内存余量不足，已停止本地任务。请释放内存后再试", true);

// Linux can spend most of its time reclaiming pages inside a memory-limited
// cgroup despite plenty of free memory elsewhere on the machine. PSI reports
// the fraction of time some or all runnable processes stalled over 10 seconds.
export function memoryStalled(stats: string) {
  for (const match of stats.matchAll(/^(some|full) avg10=([\d.]+)/gm)) {
    if (Number(match[2]) >= (match[1] === "some" ? 15 : 10)) return true;
  }
  return false;
}

function readKernel(file: string) {
  try { return readFileSync(file, "utf8"); } catch { return ""; }
}

// A parent slice can impose a lower limit than the worker's own scope.
// Count only cold clean cache as reclaimable. Mapped model weights, dirty
// output pages and tmpfs must not be mistaken for unused RAM.
export function groupHeadroom(groups: string[], read = readKernel) {
  let remaining = Infinity;
  for (const group of groups) {
    const limit = read(group + "/memory.max").trim();
    if (!/^\d+$/.test(limit)) continue;
    const current = read(group + "/memory.current").trim();
    if (!/^\d+$/.test(current)) return 0;
    const values = new Map<string, number>();
    for (const [, key, value] of read(group + "/memory.stat").matchAll(/^(file|shmem|inactive_file|file_dirty|file_writeback|file_mapped) (\d+)$/gm))
      values.set(key, Number(value));
    const size = (key: string) => values.get(key) ?? 0;
    const cold = Math.min(size("inactive_file"), size("file") - size("shmem") - size("file_mapped"));
    const reclaimable = Math.max(0, cold - size("file_dirty") - size("file_writeback"));
    remaining = Math.min(remaining, Math.max(0, Number(limit) - Number(current) + reclaimable));
  }
  return remaining;
}

const groups: string[] = [];
const pressureFiles: string[] = [];
if (process.platform === "linux") {
  pressureFiles.push("/proc/pressure/memory");
  const group = /^0::(\/.*)$/m.exec(readKernel("/proc/self/cgroup"))?.[1];
  if (group) {
    let dir = posix.normalize(group);
    for (;;) {
      const path = posix.join("/sys/fs/cgroup", dir);
      groups.push(path);
      pressureFiles.push(path + "/memory.pressure");
      if (dir === "/") break;
      dir = posix.dirname(dir);
    }
  }
}
const system = {
  // On macOS freemem excludes reclaimable pages. Use the process budget
  // reported by libuv while keeping the same reserve and worker limits.
  available: process.platform === "darwin" ? () => process.availableMemory() : freemem,
  group: () => groupHeadroom(groups),
  stalled: () => pressureFiles.some(file => memoryStalled(readKernel(file))),
};
const groupReserve = 384 * 1024 ** 2;

type Render = Exclude<JobInput, { kind: "worker" }> | { kind: "frame"; frame: number };

// Budget the decoder surfaces of the largest active input on each layer
// and eight floating-point RGBA working buffers for the compositor. These
// are startup estimates. The live guard also covers effects and nested cuts.
export function renderMemory({ timeline, assets }: Revision, input: Render) {
  const base = 192 * 1024 ** 2;
  if (input.kind === "document") return 512 * 1024 ** 2;
  if (input.kind === "export" && audioExport(input.options.format)) return base;
  if (input.kind === "proxy") {
    const info = assets.find(a => a.id === input.asset)?.info;
    return base + (info ? info.width * info.height * 32 : 0);
  }
  const frame = input.kind === "frame" ? input.frame : input.kind === "export" ? input.options.frame : undefined;
  const range = frame !== undefined ? { start: frame, end: frame + 1 }
    : input.kind === "preview" ? input.range : input.kind === "export" ? input.options.range : undefined;
  const pixels = new Map<number, number>();
  for (const asset of assets) {
    for (const item of assetItems(asset)) pixels.set(item, asset.info.width * asset.info.height);
  }
  let sources = 0;
  for (const track of timeline.tracks) {
    if (track.kind !== "video" || track.enabled === false) continue;
    let largest = 0;
    for (const clip of track.clips) {
      if (!clip.enabled || (range && (clip.start >= range.end || clip.end <= range.start))) continue;
      largest = Math.max(largest, pixels.get(clip.sourceItem ?? clip.item) ?? 0);
    }
    sources += largest;
  }
  const output = timeline.width * timeline.height;
  return base + sources * 32 + (input.kind === "preview" ? Math.min(output, 960 * 540) : output) * 128;
}

// The worker runs in a separate process. The parent can stop it even while
// the model holds Python's GIL or a native allocator is under pressure.
export function guardInference<T>(task: WorkerTask, signal: AbortSignal,
  execute: (child: AbortSignal) => Promise<T>, probe = system): Promise<T> {
  const bytes = startupGiB[task] * gib;
  return guardMemory(bytes, signal, execute, probe, Math.min(bytes, 5 * gib));
}

export async function guardMemory<T>(bytes: number, signal: AbortSignal,
  execute: (child: AbortSignal) => Promise<T>, probe = system, groupBytes = bytes): Promise<T> {
  if (signal.aborted) throw new EditorError("CANCELLED", "任务已取消");
  const low = (start = 0, groupStart = 0) => probe.available() < reserve + start ||
    probe.group() < groupReserve + groupStart || probe.stalled();
  if (low(bytes, groupBytes)) throw exhausted();
  const budget = new AbortController();
  const child = AbortSignal.any([signal, budget.signal]);
  const monitor = setInterval(() => {
    if (!child.aborted && low()) budget.abort(exhausted());
  }, 250);
  monitor.unref();
  try {
    const result = await execute(child);
    if (budget.signal.aborted) throw budget.signal.reason;
    return result;
  } catch (error) {
    if (budget.signal.aborted) throw budget.signal.reason;
    throw error;
  } finally {
    clearInterval(monitor);
  }
}
