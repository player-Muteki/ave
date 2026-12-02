/** Serialize reads and combine requests arriving during a read into one fresh pass.
 * Each caller waits for a read started after its request; an active event stream
 * cannot keep an earlier caller waiting indefinitely for the stream to finish.
 */
export function createRefreshQueue<T>(
  load: () => Promise<T>,
  trailingDelayMs = 16,
) {
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waiting: Array<{
    resolve: (value: T) => void;
    reject: (error: unknown) => void;
  }> = [];
  const flush = async () => {
    const batch = waiting;
    waiting = [];
    running = true;
    try {
      const result = await load();
      batch.forEach((waiter) => waiter.resolve(result));
    } catch (error) {
      batch.forEach((waiter) => waiter.reject(error));
    } finally {
      running = false;
      if (waiting.length)
        timer = setTimeout(() => {
          timer = undefined;
          void flush();
        }, trailingDelayMs);
    }
  };
  return {
    get busy() {
      return running || timer !== undefined;
    },
    request(): Promise<T> {
      return new Promise((resolve, reject) => {
        waiting.push({ resolve, reject });
        if (!running && timer === undefined) void flush();
      });
    },
  };
}
