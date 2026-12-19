/**
 * How a legacy project expresses time, and what lands on a whole frame.
 *
 * A legacy timeline is measured in ticks; a native one in frames. The engine
 * converts by flooring, and a migration that used the same conversion would
 * place a boundary that is not on a frame somewhere inside a frame.
 *
 * That is not a rounding detail. A clip that starts half a frame late is
 * rendered by the legacy engine with its sound beginning half a frame in, and
 * the sequence gains a frame at the end. A native project can only place a clip
 * on a frame, so such a boundary cannot be carried across at all: it has to be
 * refused, not approximated.
 *
 * These helpers are shared by the report and the executor so the two can never
 * disagree about where a frame is.
 */

/** How the legacy engine expresses time: ticks per second. */
export const LEGACY_TICKS_PER_SECOND = 254_016_000_000n;

/**
 * The frame the legacy engine shows at a tick: the floor of the exact
 * position, computed on integers so a long timeline cannot drift.
 */
export function frameOf(tick: bigint | number, num: number, den: number): number {
  const value = BigInt(tick) * BigInt(num);
  const divisor = LEGACY_TICKS_PER_SECOND * BigInt(den);
  const quotient = value / divisor;
  const remainder = value % divisor;
  return Number(remainder < 0n ? quotient - 1n : quotient);
}

/**
 * Whether a tick is exactly on an output frame boundary.
 *
 * Only an exact position may be placed in a native project. A tick between two
 * frames has no native position: flooring it moves the boundary, and the sound
 * of the clip with it.
 */
export function isFrameBoundary(tick: bigint | number, num: number, den: number): boolean {
  if (!Number.isInteger(num) || !Number.isInteger(den) || num <= 0 || den <= 0) return false;
  const value = BigInt(tick) * BigInt(num);
  return value % (LEGACY_TICKS_PER_SECOND * BigInt(den)) === 0n;
}
