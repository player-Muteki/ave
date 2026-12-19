/**
 * Exact arithmetic for project time. Everything here is pure: no clock, no
 * randomness, no filesystem, no platform state.
 *
 * Time in a project is never a floating point number. Frame rates and time
 * bases are positive integer ratios, source positions are integer ticks in the
 * asset's own time base, and audio positions are integer sample indices. A
 * value that does not fit a safe integer is carried as a decimal string so the
 * JSON round trip stays exact.
 */

/** A positive or signed exact ratio, always kept in lowest terms. */
export class Ratio {
  readonly num: bigint;
  readonly den: bigint;

  private constructor(num: bigint, den: bigint) {
    if (den === 0n) throw new ModelError("INVALID_ARGUMENT", "分母不能为零");
    if (den < 0n) {
      num = -num;
      den = -den;
    }
    const divisor = gcd(abs(num), den);
    this.num = divisor === 1n ? num : num / divisor;
    this.den = divisor === 1n ? den : den / divisor;
  }

  static of(num: bigint | number | string, den: bigint | number | string = 1n): Ratio {
    return new Ratio(BigInt(num), BigInt(den));
  }

  /**
   * Parse `[num, den]` as written in a snapshot. The pair must already be in
   * lowest terms: the check runs on the raw input, because the constructor
   * reduces and would otherwise make every pair look reduced.
   */
  static reduced(num: bigint | number | string, den: bigint | number | string): Ratio {
    const rawNum = BigInt(num);
    const rawDen = BigInt(den);
    if (rawNum <= 0n || rawDen <= 0n) {
      throw new ModelError("INVALID_ARGUMENT", "比值必须是正整数分数");
    }
    if (gcd(rawNum, rawDen) !== 1n) {
      throw new ModelError("INVALID_ARGUMENT", "比值必须是约分后的正整数分数");
    }
    return new Ratio(rawNum, rawDen);
  }

  /** Parse a reduced ratio whose numerator may be zero or negative. */
  static reducedExact(num: bigint | number | string, den: bigint | number | string): Ratio {
    const rawNum = BigInt(num);
    const rawDen = BigInt(den);
    if (rawDen <= 0n) {
      throw new ModelError("INVALID_ARGUMENT", "比值的分母必须为正");
    }
    if (gcd(abs(rawNum), rawDen) !== 1n) {
      throw new ModelError("INVALID_ARGUMENT", "比值必须是约分后的整数分数");
    }
    return new Ratio(rawNum, rawDen);
  }

  get isInteger(): boolean {
    return this.den === 1n;
  }

  get isPositive(): boolean {
    return this.num > 0n;
  }

  add(other: Ratio): Ratio {
    return Ratio.of(this.num * other.den + other.num * this.den, this.den * other.den);
  }

  sub(other: Ratio): Ratio {
    return Ratio.of(this.num * other.den - other.num * this.den, this.den * other.den);
  }

  mul(other: Ratio): Ratio {
    return Ratio.of(this.num * other.num, this.den * other.den);
  }

  div(other: Ratio): Ratio {
    if (other.num === 0n) throw new ModelError("INVALID_ARGUMENT", "除数不能为零");
    return Ratio.of(this.num * other.den, this.den * other.num);
  }

  /** This ratio scaled by an exact integer. */
  scale(factor: bigint | number): Ratio {
    return Ratio.of(this.num * BigInt(factor), this.den);
  }

  compare(other: Ratio): -1 | 0 | 1 {
    const left = this.num * other.den;
    const right = other.num * this.den;
    return left < right ? -1 : left > right ? 1 : 0;
  }

  equals(other: Ratio): boolean {
    return this.num === other.num && this.den === other.den;
  }

  /** Round to nearest integer, ties away from zero. */
  round(): bigint {
    const sign = this.num < 0n ? -1n : 1n;
    const magnitude = abs(this.num);
    const quotient = magnitude / this.den;
    const remainder = magnitude % this.den;
    const rounded = remainder * 2n >= this.den ? quotient + 1n : quotient;
    return sign * rounded;
  }

  toString(): string {
    return this.den === 1n ? this.num.toString() : `${this.num.toString()}/${this.den.toString()}`;
  }
}

function abs(value: bigint): bigint {
  return value < 0n ? -value : value;
}

export function gcd(a: bigint, b: bigint): bigint {
  let x = abs(a);
  let y = abs(b);
  while (y !== 0n) {
    const next = x % y;
    x = y;
    y = next;
  }
  return x;
}

/** The largest integer a JSON number can hold without losing precision. */
export const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
export const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);

export function isSafeInteger(value: bigint): boolean {
  return value >= MIN_SAFE && value <= MAX_SAFE;
}

const DECIMAL = /^-?(?:0|[1-9]\d*)$/;

/** An integer as it appears in JSON: a number when safe, a decimal string when not. */
export type ExactInteger = number | string;

/**
 * Read an integer that may have been written as a decimal string because it
 * exceeds the safe range. A number outside the safe range is refused rather
 * than silently rounded: the precision was already lost before we saw it.
 */
export function parseExactInteger(value: unknown, what: string): bigint {
  if (typeof value === "string") {
    if (!DECIMAL.test(value)) {
      throw new ModelError("SCHEMA_UNSUPPORTED", `${what} 不是十进制整数字符串`);
    }
    return BigInt(value);
  }
  if (typeof value === "number") {
    if (!Number.isInteger(value)) {
      throw new ModelError("INVALID_ARGUMENT", `${what} 必须是整数`);
    }
    if (!Number.isSafeInteger(value)) {
      throw new ModelError(
        "SCHEMA_UNSUPPORTED",
        `${what} 超出安全整数范围，必须写成十进制字符串`,
      );
    }
    return BigInt(value);
  }
  throw new ModelError("INVALID_ARGUMENT", `${what} 必须是整数或十进制整数字符串`);
}

/** Write an integer back to JSON without losing precision. */
export function formatExactInteger(value: bigint): ExactInteger {
  return isSafeInteger(value) ? Number(value) : value.toString();
}

/** A half-open interval `[start, end)` over integer ticks or frames. */
export interface HalfOpen {
  readonly start: bigint;
  readonly end: bigint;
}

export function halfOpen(start: bigint, end: bigint, what: string): HalfOpen {
  if (end <= start) {
    throw new ModelError("INVALID_ARGUMENT", `${what} 必须是非空的左闭右开区间`);
  }
  return { start, end };
}

export function contains(range: HalfOpen, position: bigint): boolean {
  return position >= range.start && position < range.end;
}

export function overlaps(a: HalfOpen, b: HalfOpen): boolean {
  return a.start < b.end && b.start < a.end;
}

export function lengthOf(range: HalfOpen): bigint {
  return range.end - range.start;
}

/** Failure classes shared by the whole package. */
export type ModelErrorCode =
  | "INVALID_ARGUMENT"
  | "SCHEMA_UNSUPPORTED"
  | "CAPABILITY_UNAVAILABLE"
  | "ASSET_NOT_FOUND"
  | "NEEDS_RECONCILIATION"
  | "RESOURCE_EXHAUSTED";

export class ModelError extends Error {
  constructor(readonly code: ModelErrorCode, message: string) {
    super(message);
    this.name = "ModelError";
  }
}
