/**
 * P4 batch 4D: scheduling.
 *
 * The plan requires independent reads to run in parallel, writes to one target
 * to be serialised, renders with the same inputs to be produced once, and a
 * render to be cancelled when its last subscriber goes away. It also requires
 * parallel work not to exhaust the host's threads.
 */
import { describe, expect, it, vi } from "vitest";
import { Scheduler, SCHEDULER_LIMITS } from "../src/native/scheduler.js";

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe("reads", () => {
  it("runs independent reads in parallel", async () => {
    const scheduler = new Scheduler();
    let concurrent = 0;
    let peak = 0;
    const task = async () => {
      concurrent++;
      peak = Math.max(peak, concurrent);
      await delay(20);
      concurrent--;
      return "read";
    };
    await Promise.all(Array.from({ length: 4 }, () => scheduler.read(task)));
    // All four were in flight together.
    expect(peak).toBe(4);
  });

  it("bounds how many reads run at once", async () => {
    const scheduler = new Scheduler();
    let concurrent = 0;
    let peak = 0;
    const task = async () => {
      concurrent++;
      peak = Math.max(peak, concurrent);
      await delay(10);
      concurrent--;
    };
    await Promise.all(Array.from({ length: SCHEDULER_LIMITS.reads + 4 }, () => scheduler.read(task)));
    expect(peak).toBeLessThanOrEqual(SCHEDULER_LIMITS.reads);
  });

  it("a failing read does not block the next one", async () => {
    const scheduler = new Scheduler();
    await expect(scheduler.read(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    await expect(scheduler.read(async () => "ok")).resolves.toBe("ok");
  });
});

describe("writes", () => {
  it("serialises writes to one target", async () => {
    const scheduler = new Scheduler();
    const order: number[] = [];
    let active = 0;
    let peak = 0;
    const task = (n: number) => async () => {
      active++;
      peak = Math.max(peak, active);
      order.push(n);
      await delay(10);
      active--;
      return n;
    };
    await Promise.all([1, 2, 3].map(n => scheduler.write("project", task(n))));
    expect(order).toEqual([1, 2, 3]);
    // Never two at once on the same target.
    expect(peak).toBe(1);
  });

  it("writes to different targets run in parallel", async () => {
    const scheduler = new Scheduler();
    let concurrent = 0;
    let peak = 0;
    const task = async () => {
      concurrent++;
      peak = Math.max(peak, concurrent);
      await delay(20);
      concurrent--;
    };
    await Promise.all([
      scheduler.write("a", task),
      scheduler.write("b", task),
      scheduler.write("c", task),
    ]);
    expect(peak).toBe(3);
  });

  it("a failing write does not poison the next write to the same target", async () => {
    const scheduler = new Scheduler();
    await expect(scheduler.write("p", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    await expect(scheduler.write("p", async () => "ok")).resolves.toBe("ok");
  });
});

describe("renders", () => {
  it("produces one file for two callers with the same key", async () => {
    const scheduler = new Scheduler();
    const task = vi.fn(async () => { await delay(20); return "rendered"; });
    const [first, second] = await Promise.all([
      scheduler.render("rev:0-50:preview", task),
      scheduler.render("rev:0-50:preview", task),
    ]);
    expect(first).toBe("rendered");
    expect(second).toBe("rendered");
    // The work was done once and shared.
    expect(task).toHaveBeenCalledTimes(1);
  });

  it("renders different keys separately", async () => {
    const scheduler = new Scheduler();
    const task = vi.fn(async () => { await delay(10); return "rendered"; });
    await Promise.all([
      scheduler.render("rev:0-50", task),
      scheduler.render("rev:50-125", task),
    ]);
    expect(task).toHaveBeenCalledTimes(2);
  });

  it("a shared render that fails rejects every subscriber", async () => {
    const scheduler = new Scheduler();
    const task = vi.fn(async () => { await delay(10); throw new Error("render failed"); });
    const results = await Promise.allSettled([
      scheduler.render("k", task),
      scheduler.render("k", task),
    ]);
    expect(results.every(result => result.status === "rejected")).toBe(true);
    expect(task).toHaveBeenCalledTimes(1);
  });

  it("a new caller after a shared render finished starts a fresh one", async () => {
    const scheduler = new Scheduler();
    const task = vi.fn(async () => "rendered");
    await scheduler.render("k", task);
    await scheduler.render("k", task);
    // The key is free again once the render completed.
    expect(task).toHaveBeenCalledTimes(2);
  });

  it("bounds concurrent decoders", async () => {
    const scheduler = new Scheduler();
    let concurrent = 0;
    let peak = 0;
    const task = async () => {
      concurrent++;
      peak = Math.max(peak, concurrent);
      await delay(15);
      concurrent--;
      return "rendered";
    };
    await Promise.all(Array.from({ length: 6 }, (_, i) => scheduler.render(`k${i}`, task)));
    expect(peak).toBeLessThanOrEqual(SCHEDULER_LIMITS.decoders);
  });

  it("cancels a render before it starts when its subscriber has already gone", async () => {
    const scheduler = new Scheduler();
    const controller = new AbortController();
    let started = false;
    const task = async () => { started = true; return "rendered"; };
    const pending = scheduler.render("k", task, { key: "k", signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
    // The work never began, so no decoder was spent on it.
    expect(started).toBe(false);
  });

  it("cancels a running render when its subscriber goes away", async () => {
    const scheduler = new Scheduler();
    const controller = new AbortController();
    let started!: () => void;
    const running = new Promise<void>(resolve => { started = resolve; });
    let observed = false;
    const task = async (signal: AbortSignal) => {
      started();
      await new Promise<void>((_, reject) => {
        signal.addEventListener("abort", () => { observed = true; reject(new Error("cancelled")); });
        setTimeout(() => reject(new Error("timeout")), 5000);
      });
      return "rendered";
    };
    const pending = scheduler.render("k", task, { key: "k", signal: controller.signal });
    // Wait until the task is really running before taking the subscriber away.
    await running;
    controller.abort();
    await expect(pending).rejects.toThrow();
    // A task nobody is waiting for stops instead of finishing a file nobody reads.
    expect(observed).toBe(true);
  });

  it("keeps a shared render alive while another subscriber remains", async () => {
    const scheduler = new Scheduler();
    const leaving = new AbortController();
    let started!: () => void;
    const running = new Promise<void>(resolve => { started = resolve; });
    let observed = false;
    const task = async (signal: AbortSignal) => {
      started();
      await new Promise<void>((resolve, reject) => {
        signal.addEventListener("abort", () => { observed = true; reject(new Error("cancelled")); });
        setTimeout(resolve, 60);
      });
      return "rendered";
    };
    const first = scheduler.render("k", task, { key: "k", signal: leaving.signal });
    const second = scheduler.render("k", task);
    await running;
    leaving.abort();
    // The second subscriber is still waiting, so the render must not stop.
    await expect(second).resolves.toBe("rendered");
    expect(observed).toBe(false);
    await expect(first).resolves.toBe("rendered");
  });
});

describe("priority", () => {
  it("bounds background renders more tightly than interactive ones", async () => {
    const scheduler = new Scheduler();
    let concurrent = 0;
    let peak = 0;
    const task = async () => {
      concurrent++;
      peak = Math.max(peak, concurrent);
      await delay(15);
      concurrent--;
      return "rendered";
    };
    await Promise.all(Array.from({ length: 4 }, (_, i) =>
      scheduler.render(`bg${i}`, task, { key: `bg${i}`, priority: "background" })));
    expect(peak).toBeLessThanOrEqual(SCHEDULER_LIMITS.background);
  });

  it("reports its load", async () => {
    const scheduler = new Scheduler();
    const task = async () => { await delay(20); return "rendered"; };
    const pending = scheduler.render("k", task);
    await delay(5);
    const load = scheduler.load;
    expect(load.decoders).toBeGreaterThan(0);
    await pending;
  });
});
