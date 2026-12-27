/**
 * Canonical serialization.
 *
 * Two snapshots that describe the same work must serialize to the same bytes,
 * so a content hash can identify a work. Object keys are sorted; array order is
 * preserved because it carries meaning. Integers beyond the safe range are
 * written as decimal strings so the bytes survive a JSON round trip exactly.
 *
 * This module deliberately does not hash. Hashing needs a digest primitive, and
 * the holder of that primitive is the daemon, not the project model.
 */
import { ModelError, isSafeInteger } from "./exact.js";

/** Serialize a value with sorted keys and exact integers. */
export function canonicalize(value: unknown, path: readonly (string | number)[] = []): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "bigint") {
    return isSafeInteger(value) ? value.toString() : JSON.stringify(value.toString());
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new ModelError("INVALID_ARGUMENT", `${path.join(".") || "值"} 不是有限数值，无法规范化`);
    }
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
      throw new ModelError(
        "SCHEMA_UNSUPPORTED",
        `${path.join(".") || "值"} 超出安全整数范围，必须以十进制字符串保存`,
      );
    }
    // Integers serialize as integers; other numbers keep their shortest form.
    return Number.isInteger(value) ? value.toFixed(0) : JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return "[" + value.map((item, i) => canonicalize(item, [...path, i])).join(",") + "]";
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return "{" + entries.map(([key, item]) => JSON.stringify(key) + ":" + canonicalize(item, [...path, key])).join(",") + "}";
  }
  throw new ModelError("INVALID_ARGUMENT", `${path.join(".") || "值"} 类型无法规范化`);
}

/** Canonical bytes of a snapshot. */
export function canonicalBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(canonicalize(value));
}
