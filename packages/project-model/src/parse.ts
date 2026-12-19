/**
 * Strict parsing of a `.ave` snapshot.
 *
 * Parsing is where a project earns the right to be evaluated. Anything that
 * would make a snapshot non-portable or non-deterministic is refused here,
 * with a specific reason, before any engine sees it.
 *
 * The order matters. The raw value is scanned for portability and capability
 * problems first, so those produce their own error instead of a generic
 * "unknown field" from the schema.
 */
import { z } from "zod";
import { ModelError, parseExactInteger } from "./exact.js";
import { RECOGNISED_UNIMPLEMENTED, refuseUnimplemented } from "./capabilities.js";
import { SnapshotSchema, SCHEMA_VERSION, type Snapshot } from "./model.js";
import { checkInvariants } from "./invariants.js";

/** Bounds that keep a hostile or accidental snapshot from exhausting memory. */
export const LIMITS = {
  maxBytes: 64 * 1024 * 1024,
  maxDepth: 64,
  maxObjects: 2_000_000,
  maxArrayLength: 1_000_000,
  maxStringLength: 1_000_000,
  maxExponentDigits: 4096,
} as const;

/**
 * Keys that would give a snapshot a way to execute something.
 */
const EXECUTABLE_KEY = /^(?:on[A-Z]\w*|script|scripts|exec|eval|command|commands|shell|plugin|plugins|module|modules|require|import|handler|hooks?)$/;

/** Keys that could reach a JavaScript prototype. */
const PROTOTYPE_KEY = new Set(["__proto__", "prototype", "constructor"]);

const HOST_PATH = /^(?:\/|[A-Za-z]:[\\/]|\\\\|file:)/;
const EXTERNAL_URL = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * Free text may legitimately contain a URL or a path, because it is shown to a
 * viewer. Every other string is held to the portability rule by the shape of
 * its value: guessing from the key name missed camelCase names such as
 * `sourcePath`, and a key-shaped rule is always one rename away from a hole.
 */
const TEXT_KEYS = new Set(["text", "label", "name", "title", "description"]);

function describeKey(path: readonly (string | number)[]): string {
  return path.length ? path.join(".") : "快照";
}

function scan(raw: unknown, path: readonly (string | number)[], depth: number, counters: { objects: number }): void {
  if (depth > LIMITS.maxDepth) {
    throw new ModelError("RESOURCE_EXHAUSTED", `${describeKey(path)} 嵌套超过 ${LIMITS.maxDepth} 层`);
  }
  if (typeof raw === "string") {
    if (raw.length > LIMITS.maxStringLength) {
      throw new ModelError("RESOURCE_EXHAUSTED", `${describeKey(path)} 字符串过长`);
    }
    const key = String(path[path.length - 1] ?? "");
    if (TEXT_KEYS.has(key)) return;
    if (HOST_PATH.test(raw)) {
      throw new ModelError(
        "SCHEMA_UNSUPPORTED",
        `${describeKey(path)} 含宿主路径；快照只引用稳定资源`,
      );
    }
    if (EXTERNAL_URL.test(raw)) {
      throw new ModelError(
        "SCHEMA_UNSUPPORTED",
        `${describeKey(path)} 含外部 URL；快照只引用稳定资源`,
      );
    }
    return;
  }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      throw new ModelError("INVALID_ARGUMENT", `${describeKey(path)} 不是有限数值`);
    }
    return;
  }
  if (raw === null || typeof raw !== "object") return;

  counters.objects++;
  if (counters.objects > LIMITS.maxObjects) {
    throw new ModelError("RESOURCE_EXHAUSTED", `快照对象数超过 ${LIMITS.maxObjects}`);
  }

  if (Array.isArray(raw)) {
    if (raw.length > LIMITS.maxArrayLength) {
      throw new ModelError("RESOURCE_EXHAUSTED", `${describeKey(path)} 数组过长`);
    }
    for (const [i, item] of raw.entries()) scan(item, [...path, i], depth + 1, counters);
    return;
  }

  for (const [key, value] of Object.entries(raw)) {
    if (PROTOTYPE_KEY.has(key)) {
      throw new ModelError("SCHEMA_UNSUPPORTED", `${describeKey([...path, key])} 使用了原型链键`);
    }
    if (EXECUTABLE_KEY.test(key)) {
      throw new ModelError(
        "SCHEMA_UNSUPPORTED",
        `${describeKey([...path, key])} 是脚本执行入口；工程本身不包含脚本执行入口`,
      );
    }
    scan(value, [...path, key], depth + 1, counters);
  }
}

/** Recognise a feature this version cannot evaluate, so it is refused by name. */
function scanCapabilities(raw: unknown, path: readonly (string | number)[], depth: number): void {
  if (depth > LIMITS.maxDepth || raw === null || typeof raw !== "object") return;
  if (Array.isArray(raw)) {
    for (const [i, item] of raw.entries()) scanCapabilities(item, [...path, i], depth + 1);
    return;
  }
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === undefined || value === null) continue;
    const here = [...path, key];
    if (key === "freeze") {
      refuseUnimplemented("clip.freeze", `${describeKey(here)} 需要定格能力`);
    }
    if (key === "transitions") {
      refuseUnimplemented("sequence.transition", `${describeKey(here)} 需要转场能力`);
    }
    if (key === "keyframes") {
      refuseUnimplemented("keyframe.interpolation", `${describeKey(here)} 需要关键帧插值能力`);
    }
    if (key === "mask") {
      refuseUnimplemented("layer.mask", `${describeKey(here)} 需要蒙版能力`);
    }
    if (key === "channelMap") {
      refuseUnimplemented("audio.channelMap", `${describeKey(here)} 需要声道映射能力`);
    }
    if (key === "nestedSequence") {
      refuseUnimplemented("clip.nestedSequence", `${describeKey(here)} 需要嵌套序列能力`);
    }
    if (key === "color" && typeof value === "object") {
      const color = value as Record<string, unknown>;
      const transfer = String(color.transfer ?? "").toLowerCase();
      const primaries = String(color.primaries ?? "").toLowerCase();
      if (["smpte2084", "arib-std-b67", "pq", "hlg"].includes(transfer) ||
          ["bt2020", "rec2020"].includes(primaries)) {
        refuseUnimplemented(
          "color.hdr",
          `${describeKey(here)} 是 HDR 组合；首版限定明确的 SDR 输出规格`,
        );
      }
    }
    scanCapabilities(value, here, depth + 1);
  }
}

export interface ParseOptions {
  /** Reject a snapshot whose serialized size exceeds the limit. */
  readonly maxBytes?: number;
}

/**
 * Parse and validate a snapshot. Throws a `ModelError` whose code says which
 * rule was broken; never returns a partially valid project.
 */
export function parseSnapshot(input: unknown, options: ParseOptions = {}): Snapshot {
  const maxBytes = options.maxBytes ?? LIMITS.maxBytes;
  if (typeof input === "string") {
    if (input.length > maxBytes) {
      throw new ModelError("RESOURCE_EXHAUSTED", `快照超过 ${maxBytes} 字节`);
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(input);
    } catch {
      throw new ModelError("SCHEMA_UNSUPPORTED", "快照不是有效的 UTF-8 JSON");
    }
    return parseSnapshot(decoded, { maxBytes: Number.POSITIVE_INFINITY });
  }
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new ModelError("SCHEMA_UNSUPPORTED", "快照必须是 JSON 对象");
  }

  scan(input, [], 0, { objects: 0 });
  scanCapabilities(input, [], 0);

  const record = input as Record<string, unknown>;
  if (record.format !== "ave") {
    throw new ModelError("SCHEMA_UNSUPPORTED", "快照 format 必须是 ave");
  }
  if (record.schemaVersion !== SCHEMA_VERSION) {
    throw new ModelError(
      "SCHEMA_UNSUPPORTED",
      `不支持的 schemaVersion ${String(record.schemaVersion)}；本版只接受 ${SCHEMA_VERSION}`,
    );
  }

  const result = SnapshotSchema.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue ? issue.path.join(".") || "快照" : "快照";
    throw new ModelError("INVALID_ARGUMENT", `${where}：${issue?.message ?? "无效"}`);
  }

  const snapshot = result.data;
  checkInvariants(snapshot);
  return snapshot;
}

/** Parse integers that may exceed the safe range, as they appear in a snapshot. */
export { parseExactInteger, RECOGNISED_UNIMPLEMENTED, z };
