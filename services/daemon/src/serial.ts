import { EditorError } from "@ave/contracts";

/** Serializes one key across async calls. Failure never poisons the next operation. */
export class Serial {
  private readonly tails = new Map<string, Promise<void>>();

  run<T>(key: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const cancelled = () => new EditorError("CANCELLED", "任务已取消");
    if (signal?.aborted) return Promise.reject(cancelled());
    let started: (() => void) | undefined;
    const result = (this.tails.get(key) ?? Promise.resolve()).then(() => {
      started?.();
      if (signal?.aborted) throw cancelled();
      return task();
    });
    const done = () => { if (this.tails.get(key) === tail) this.tails.delete(key); };
    const tail = result.then(done, done);
    this.tails.set(key, tail);
    if (!signal) return result;
    // Let a queued caller leave immediately. Once started, keep the slot
    // through child termination and cleanup, even if the caller aborts.
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(cancelled());
      started = () => signal.removeEventListener("abort", abort);
      signal.addEventListener("abort", abort, { once: true });
      result.then(resolve, reject);
    });
  }

  async drain() {
    await Promise.all(this.tails.values());
  }
}
