import { it, expect, vi } from "vitest";
import { groupHeadroom, guardMemory, memoryStalled } from "../src/resource-budget.js";
import { Serial } from "../src/serial.js";

const gib = 1024 ** 3;
const signal = new AbortController().signal;
const host = (available: () => number, stalled = () => false, group = () => Infinity) =>
  ({ available, stalled, group });

it("accounts for the tightest ancestor limit and discounts only clean reclaimable cache", () => {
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

it("refuses a render before execution when memory is below the reserve", async () => {
  const execute = vi.fn(async () => {});
  await expect(guardMemory(2 * gib, signal, execute, host(() => gib)))
    .rejects.toMatchObject({ code: "RESOURCE_EXHAUSTED" });
  expect(execute).not.toHaveBeenCalled();
});

it("cancels a live child on memory pressure and removes its monitor", async () => {
  vi.useFakeTimers();
  try {
    let available = 12 * gib;
    const execute = vi.fn((s: AbortSignal) => new Promise<void>((_done, fail) => {
      s.addEventListener("abort", () => fail(new Error("child stopped")), { once: true });
    }));
    const check = expect(guardMemory(gib, signal, execute, host(() => available)))
      .rejects.toMatchObject({ code: "RESOURCE_EXHAUSTED" });
    available = gib / 4;
    await vi.advanceTimersByTimeAsync(500);
    await check;
    expect(execute).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("reads recent reclaim stalls instead of trusting free RAM alone", async () => {
  const stats = (some: number, full: number) =>
    `some avg10=${some} avg60=20.01 avg300=90.00 total=4102345\nfull avg10=${full} avg60=14.0 avg300=42.9 total=3281\n`;
  expect(memoryStalled(stats(1.24, 0.02))).toBe(false);
  expect(memoryStalled(stats(18.4, 0.02))).toBe(true);
  expect(memoryStalled(stats(12.18, 11.4))).toBe(true);
  expect(memoryStalled("")).toBe(false);
  const execute = vi.fn(async () => "done");
  await expect(guardMemory(gib, signal, execute, host(() => 16 * gib, () => true)))
    .rejects.toMatchObject({ code: "RESOURCE_EXHAUSTED" });
  expect(execute).not.toHaveBeenCalled();
});

it("cancels waiting work promptly without starting it after cleanup", async () => {
  const slots = new Serial();
  const lease = new AbortController();
  const pending = new AbortController();
  let release!: () => void;
  const first = slots.run("cuda", () => new Promise<void>(done => { release = done; }), lease.signal);
  await Promise.resolve();
  const cancelled = vi.fn(async () => "cancelled");
  const next = vi.fn(async () => "next");
  const catchError = slots.run("cuda", cancelled, pending.signal).catch(error => error.code);
  const after = slots.run("cuda", next, signal);
  pending.abort();
  lease.abort();
  expect(await Promise.race([catchError, new Promise(resolve => setTimeout(() => resolve("timeout"), 50))])).toBe("CANCELLED");
  expect(next).not.toHaveBeenCalled();
  expect(await slots.run("cpu", async () => "voice", signal)).toBe("voice");
  release();
  await first;
  expect(await after).toBe("next");
  expect(cancelled).not.toHaveBeenCalled();
  await slots.drain();
});
