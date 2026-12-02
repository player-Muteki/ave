import { afterEach, expect, it, vi } from "vitest";
import { createRefreshQueue } from "../src/refresh-queue.js";

afterEach(() => vi.useRealTimers());

it("coalesces a burst into a fresh read without making the first caller wait for later events", async () => {
  vi.useFakeTimers();
  let complete!: (value: number) => void;
  const load = vi.fn(
    () =>
      new Promise<number>((resolve) => {
        complete = resolve;
      }),
  );
  const queue = createRefreshQueue(load);
  const first = queue.request();
  const later = Array.from({ length: 30 }, () => queue.request());
  expect(load).toHaveBeenCalledTimes(1);
  complete(1);
  expect(await first).toBe(1);
  await vi.advanceTimersByTimeAsync(16);
  expect(load).toHaveBeenCalledTimes(2);
  const last = queue.request();
  complete(2);
  expect(await Promise.all(later)).toEqual(Array(30).fill(2));
  await vi.advanceTimersByTimeAsync(16);
  expect(load).toHaveBeenCalledTimes(3);
  complete(3);
  expect(await last).toBe(3);
  expect(queue.busy).toBe(false);
});

it("recovers after an upstream error and still delivers the queued read", async () => {
  vi.useFakeTimers();
  let fail!: (error: Error) => void;
  const load = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<number>((_, reject) => {
          fail = reject;
        }),
    )
    .mockResolvedValue(7);
  const queue = createRefreshQueue<number>(load);
  const first = queue.request().catch((error) => error.message);
  const next = queue.request();
  fail(new Error("offline"));
  expect(await first).toBe("offline");
  await vi.advanceTimersByTimeAsync(16);
  expect(await next).toBe(7);
  expect(await queue.request()).toBe(7);
});
