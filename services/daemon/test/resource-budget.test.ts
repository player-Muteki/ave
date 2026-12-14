import { it, expect, vi } from "vitest";
import type { Revision } from "@ave/contracts";
import { groupHeadroom, guardInference, guardMemory, memoryStalled, renderMemory } from "../src/resource-budget.js";
import { Serial } from "../src/serial.js";

const gib = 1024 ** 3;
const signal = new AbortController().signal;
const host = (available: () => number, stalled = () => false, group = () => Infinity) =>
  ({ available, stalled, group });

it("checks active source resolution, proxy size, range and output buffers before rendering", async () => {
  const clip = (item: number, start: number, end: number) => ({ item, enabled: true, start, end });
  const a = clip(42, 0, 24), b = clip(3, 24, 72);
  const revision = {
    assets: [
      { id: "u", item: 1, aliases: [42], info: { width: 3840, height: 2160 } },
      { id: "s", item: 3, info: { width: 640, height: 360 } },
      { id: "unused", item: 4, info: { width: 16384, height: 16384 } },
    ],
    timeline: { width: 3840, height: 2160, frames: 72, tracks: [{ kind: "video", clips: [a, b] }] },
  } as unknown as Revision;
  const render = renderMemory(revision, { kind: "export", options: { format: "h264" } });
  expect(render).toBeGreaterThan(gib);
  expect(render).toBeLessThan(3 * gib);
  const local = (start: number) => renderMemory(revision, { kind: "preview", range: { start, end: start + 12 } });
  expect(local(0)).toBeGreaterThan(local(24));
  expect(local(0)).toBeLessThan(render);
  expect(renderMemory(revision, { kind: "proxy", asset: "u" })).toBeLessThan(render);
  expect(renderMemory(revision, { kind: "export", options: { format: "wav" } })).toBeLessThan(gib / 2);
  const execute = vi.fn(async () => {});
  const probe = host(() => 48 * gib, () => false, () => 6 * gib);
  await expect(guardMemory(renderMemory(revision, { kind: "proxy", asset: "unused" }), signal, execute, probe))
    .rejects.toMatchObject({ code: "RESOURCE_EXHAUSTED" });
  expect(execute).not.toHaveBeenCalled();
});

it("accounts for the tightest ancestor limit and discounts only clean, reclaimable file cache", () => {
  const counters = new Map([
    ["/group/child/memory.max", "max\n"], ["/group/child/memory.current", "1024"],
    ["/group/memory.max", "10000\n"], ["/group/memory.current", "9000\n"],
    ["/group/memory.stat", "anon 4000\nfile 5000\nshmem 1000\ninactive_file 3800\nfile_dirty 400\nfile_writeback 200\n"],
  ]);
  const measure = () => groupHeadroom(["/group/child", "/group"], path => counters.get(path) ?? "");
  expect(measure()).toBe(4200);
  counters.set("/group/child/memory.max", "2048");
  expect(measure()).toBe(1024);
  counters.set("/group/child/memory.current", "4000");
  expect(measure()).toBe(0);
  expect(groupHeadroom([], () => "")).toBe(Infinity);
});

it("prevents a group OOM on a host with plentiful memory, including when the limit changes during inference", async () => {
  let limit = 4 * gib;
  const probe = host(() => 48 * gib, () => false, () => limit);
  const task = vi.fn((s: AbortSignal) => new Promise<void>((_done, fail) =>
    s.addEventListener("abort", () => fail(s.reason), { once: true })));
  await expect(guardInference("generate", signal, task, probe)).rejects.toMatchObject({ code: "RESOURCE_EXHAUSTED" });
  expect(task).not.toHaveBeenCalled();
  vi.useFakeTimers();
  try {
    limit = 5.75 * gib;
    const stopped = expect(guardInference("generate", signal, task, probe)).rejects.toMatchObject({ code: "RESOURCE_EXHAUSTED" });
    expect(task).toHaveBeenCalledTimes(1);
    limit = gib / 4;
    await vi.advanceTimersByTimeAsync(500);
    await stopped;
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("cancels waiting GPU work promptly without letting another process in before cleanup", async () => {
  const slots = new Serial();
  const lease = new AbortController();
  const pending = new AbortController();
  let release!: () => void;
  const first = slots.run("cuda", () => new Promise<void>(done => { release = done; }), lease.signal);
  await Promise.resolve();
  const cancelled = vi.fn(async () => "cancelled");
  const next = vi.fn(async () => "next");
  const catchError = slots.run("cuda", cancelled, pending.signal).catch(e => e.code);
  const after = slots.run("cuda", next, signal);
  pending.abort();
  lease.abort();
  expect(await Promise.race([catchError, new Promise(r => setTimeout(() => r("timeout"), 50))])).toBe("CANCELLED");
  expect(next).not.toHaveBeenCalled();
  expect(await slots.run("cpu", async () => "voice", signal)).toBe("voice");
  release();
  await first;
  expect(await after).toBe("next");
  expect(cancelled).not.toHaveBeenCalled();
  await slots.drain();
});

it("uses recent reclaim stalls, including group pressure when most system RAM is free", async () => {
  const stats = (some: number, full: number) =>
    `some avg10=${some} avg60=20.01 avg300=90.00 total=4102345\nfull avg10=${full} avg60=14.0 avg300=42.9 total=3281\n`;
  expect(memoryStalled(stats(1.24, 0.02))).toBe(false);
  expect(memoryStalled(stats(18.4, 0.02))).toBe(true);
  expect(memoryStalled(stats(12.18, 11.4))).toBe(true);
  expect(memoryStalled("")).toBe(false);
  let blocked = true;
  const execute = vi.fn((s: AbortSignal) => new Promise<void>((_done, fail) => {
    s.addEventListener("abort", () => fail(new Error("child stopped")), { once: true });
  }));
  const start = () => guardInference("generate", signal, execute, host(() => 16 * gib, () => blocked));
  await expect(start()).rejects.toMatchObject({ code: "RESOURCE_EXHAUSTED" });
  expect(execute).not.toHaveBeenCalled();
  vi.useFakeTimers();
  try {
    blocked = false;
    const check = expect(start()).rejects.toMatchObject({ code: "RESOURCE_EXHAUSTED" });
    blocked = true;
    await vi.advanceTimersByTimeAsync(500);
    await check;
    expect(execute).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("declines a large model up front when it would consume workstation memory reserves", async () => {
  const execute = vi.fn(async () => 1);
  await expect(guardInference("generate", signal, execute, host(() => 5 * gib)))
    .rejects.toMatchObject({ code: "RESOURCE_EXHAUSTED" });
  expect(execute).not.toHaveBeenCalled();
  expect(await guardInference("transcribe", signal, execute, host(() => 8 * gib))).toBe(1);
  expect(execute).toHaveBeenCalledTimes(1);
});

it("cancels a live child on memory pressure without masking caller cancellation or leaking monitors", async () => {
  vi.useFakeTimers();
  try {
    let available = 12 * gib;
    const execute = vi.fn((s: AbortSignal) => new Promise<void>((_done, fail) => {
      s.addEventListener("abort", () => fail(new Error("child stopped")), { once: true });
    }));
    const check = expect(guardInference("generate", signal, execute, host(() => available)))
      .rejects.toMatchObject({ code: "RESOURCE_EXHAUSTED" });
    available = 1 * gib;
    await vi.advanceTimersByTimeAsync(1000);
    await check;
    expect(vi.getTimerCount()).toBe(0);
    const cancel = new AbortController();
    const cancelled = guardInference("generate", cancel.signal, execute, host(() => 12 * gib));
    cancel.abort();
    await expect(cancelled).rejects.toThrow("child stopped");
    expect(execute).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
