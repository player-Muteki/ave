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
  readonly promise: Promise<T>;
  subscribe(signal?: AbortSignal): Promise<T>;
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
    if (options.signal?.aborted) throw new EditorError("CANCELLED", "渲染已取消");
    const priority = options.priority ?? "interactive";
    const existing = this.rendering.get(key) as Entry<T> | undefined;
    if (existing) return existing.subscribe(options.signal);

    const controller = new AbortController();
    const promise = (async () => {
      await this.acquire(priority);
      try {
        if (controller.signal.aborted) throw new EditorError("CANCELLED", "渲染已取消");
        return await task(controller.signal);
      } finally {
        this.release(priority);
      }
    })();
    let subscribers = 0;
    const entry: Entry<T> = {
      promise,
      subscribe(signal) {
        if (controller.signal.aborted || signal?.aborted) {
          return Promise.reject(new EditorError("CANCELLED", "渲染已取消"));
        }
        subscribers++;
        if (!signal) return promise;
        return new Promise<T>((resolve, reject) => {
          function abort() {
            subscribers--;
            if (!subscribers) controller.abort();
            reject(new EditorError("CANCELLED", "渲染已取消"));
          }
          signal.addEventListener("abort", abort, { once: true });
          void promise.then(value => {
            signal.removeEventListener("abort", abort);
            resolve(value);
          }, error => {
            signal.removeEventListener("abort", abort);
            reject(error);
          });
        });
      },
    };
    this.rendering.set(key, entry);
    const finish = () => {
      if (this.rendering.get(key) === entry) this.rendering.delete(key);
    };
    void promise.then(finish, finish);
    return entry.subscribe(options.signal);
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
