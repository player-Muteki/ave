/**
 * A per-page monotonic request id. The daemon only needs it to be unique per
 * client (it is the idempotency key for a call), so a prefix plus the clock plus
 * six random characters is enough; keeping it here means the page and the
 * sequence editor build ids the same way instead of copying the helper.
 */
export function nextReqId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}
