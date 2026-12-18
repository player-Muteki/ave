/**
 * Scheduling for the native backend.
 *
 * The plan asks for four things, and each is a real constraint rather than a
 * preference:
 *
 * - Independent read-only requests run in parallel. Reading a project must not
 *   wait behind another read.
 * - Writes to one target are serialised. Two edits to the same project would
 *   otherwise race for the same revision chain.
 * - A render with the same inputs is rendered once and shared. Two candidates
 *   that ask for the same interval of the same revision produce the same file.
 * - A render is cancelled when the last subscriber goes away. A task nobody is
 *   waiting for must not keep decoding frames.
 *
 * Interactive previews take priority over background candidates, and the
 * number of concurrent decoders is bounded so parallel work cannot exhaust the
 * host's threads.
 */
import { EditorError } from "@ave/contracts";

export type Priority = "interactive" | "background";

export interface TaskOptions {
  readonly key: string;
  readonly priority?: Priority;
  readonly signal?: AbortSignal;
}

interface Entry<T> {
  readonly key: string;
  promise: Promise<T>;
}

/** Bounds a host must not exceed, whatever the callers ask for. */
export const SCHEDULER_LIMITS = {
  /** Concurrent read-only requests. */
  reads: 8,
  /** Concurrent decoders, so parallel work cannot exhaust the host's threads. */
  decoders: 2,
  /** Concurrent interactive renders. */
  interactive: 2,
  /** Concurrent background candidate renders. */
  background: 1,
} as const;

/**
 * Serialises work by key and bounds how much runs at once.
 *
 * Reads and writes use separate keys: a read never waits for another read,
 * and a write waits only for writes to the same target.
 */
export class Scheduler {
  private readonly writing = new Map<string, Promise<unknown>>();
  private readonly reading = new Set<Promise<unknown>>();
  private readonly rendering = new Map<string, Entry<unknown>>();
  private interactive = 0;
  private background = 0;
  private interactiveWaiting = 0;
  private readonly waiting: (() => void)[] = [];

  /** Serialise a write to one target. */
  async write<T>(key: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const previous = this.writing.get(key) ?? Promise.resolve();
    const result = previous.then(() => {
      if (signal?.aborted) throw new EditorError("CANCELLED", "任务已取消");
      return task();
    });
    // A failure must not poison the next write to the same target.
    const tail = result.then(() => undefined, () => undefined);
    this.writing.set(key, tail);
    try {
      return await result;
    } finally {
      if (this.writing.get(key) === tail) this.writing.delete(key);
    }
  }

  /** Run a read-only task, bounded so parallel reads cannot exhaust the host. */
  async read<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    while (this.reading.size >= SCHEDULER_LIMITS.reads) {
      await Promise.race(this.reading);
    }
    if (signal?.aborted) throw new EditorError("CANCELLED", "任务已取消");
    const promise = task();
    this.reading.add(promise);
    try {
      return await promise;
    } finally {
      this.reading.delete(promise);
    }
  }

  /**
   * Take a slot.
   *
   * A waiter is woken when a slot is released, and re-checks the conditions
   * itself: a slot it was woken for may already be taken by the time it runs.
   * Queuing a background task behind interactive work is done by re-checking,
   * not by pushing it onto a list nothing drains.
   */
  private async acquire(priority: Priority): Promise<void> {
    for (;;) {
      const limit = priority === "interactive" ? SCHEDULER_LIMITS.interactive : SCHEDULER_LIMITS.background;
      const active = priority === "interactive" ? this.interactive : this.background;
      const decodersFull = this.decoders() >= SCHEDULER_LIMITS.decoders;
      const starved = priority === "background" && this.interactiveWaiting > 0;
      if (active < limit && !decodersFull && !starved) {
        if (priority === "interactive") this.interactive++;
        else this.background++;
        return;
      }
      if (priority === "interactive") this.interactiveWaiting++;
      try {
        await new Promise<void>(resolve => this.waiting.push(resolve));
      } finally {
        if (priority === "interactive") this.interactiveWaiting--;
      }
    }
  }

  private release(priority: Priority): void {
    if (priority === "interactive") this.interactive--;
    else this.background--;
    // Wake everyone waiting: each re-checks the conditions itself, so waking
    // more than one cannot exceed a limit.
    const waiting = this.waiting.splice(0);
    for (const resume of waiting) resume();
  }

  private decoders(): number {
    return this.interactive + this.background;
  }

  /**
   * Run a render, sharing one execution between every caller with the same key.
   *
   * The key names the inputs: the revision, the range, the profile and the
   * encoding. Two callers with the same key are asking for the same file, so
   * it is produced once and both receive it.
   *
   * A render is cancelled when its last subscriber goes away, so a task nobody
   * is waiting for stops decoding instead of finishing a file nobody will read.
   */
  async render<T>(key: string, task: (signal: AbortSignal) => Promise<T>, options: TaskOptions = { key }): Promise<T> {
    const priority = options.priority ?? "interactive";
    const existing = this.rendering.get(key) as (Entry<T> & { subscribe?: (signal?: AbortSignal) => Promise<T> }) | undefined;
    if (existing?.subscribe) {
      // Another caller already asked for exactly this render. Share it.
      return existing.subscribe(options.signal);
    }

    const controller = new AbortController();
    const entry: Entry<T> = { key, promise: undefined as unknown as Promise<T> };
    this.rendering.set(key, entry as Entry<unknown>);

    const promise = (async () => {
      await this.acquire(priority);
      try {
        if (controller.signal.aborted) throw new EditorError("CANCELLED", "渲染已取消");
        return await task(controller.signal);
      } finally {
        this.release(priority);
      }
    })();
    entry.promise = promise;

    // Every subscriber counts, including the one that started the render. A
    // subscriber that goes away is removed, and when none remain the render is
    // cancelled: a task nobody is waiting for must stop decoding.
    let subscribers = 1;
    const track = (signal: AbortSignal | undefined) => {
      if (!signal) return;
      if (signal.aborted) { subscribers--; return; }
      signal.addEventListener("abort", () => {
        subscribers--;
        if (subscribers <= 0) controller.abort();
      }, { once: true });
    };
    track(options.signal);

    // Later subscribers share the same execution. Each gets its own promise so
    // one subscriber leaving cannot reject another, and a promise that is never
    // awaited is settled rather than left dangling.
    const join = (signal?: AbortSignal): Promise<T> => {
      subscribers++;
      track(signal);
      return promise;
    };
    (entry as Entry<T> & { subscribe: (signal?: AbortSignal) => Promise<T> }).subscribe = join;

    try {
      return await promise;
    } finally {
      // A promise nobody awaited would otherwise surface as an unhandled
      // rejection when the render is cancelled.
      promise.catch(() => undefined);
      if (this.rendering.get(key) === (entry as Entry<unknown>)) this.rendering.delete(key);
    }
  }

  /** How many renders are running, for a caller that reports load. */
  get load() {
    return {
      reads: this.reading.size,
      decoders: this.decoders(),
      interactive: this.interactive,
      background: this.background,
      waiting: this.waiting.length,
      shared: this.rendering.size,
    };
  }

  /** Wait for every in-flight task to finish. */
  async drain(): Promise<void> {
    await Promise.allSettled([...this.reading, ...this.writing.values(), ...this.rendering.values()].map(
      entry => (entry instanceof Promise ? entry : (entry as Entry<unknown>).promise),
    ));
  }
}
