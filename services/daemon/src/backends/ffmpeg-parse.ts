import { editorFailure, type Rational } from "@ave/contracts";

const FRAME_TICK_FIELDS = new Set(["pts", "best_effort_timestamp", "duration", "pkt_duration"]);

export function parsePresentationFrames(json: string): unknown[] {
  const document: unknown = JSON.parse(
    json,
    (key: string, value: unknown, context?: { source?: string }) => {
      if (!FRAME_TICK_FIELDS.has(key)) return value;
      const token = context?.source;
      if (typeof value !== "number" || typeof token !== "string" || !/^-?[0-9]+$/.test(token)) {
        editorFailure("QA_FAILED", "No exact integer token for a probed frame time");
      }
      return token;
    },
  );
  if (
    !document ||
    typeof document !== "object" ||
    !("frames" in document) ||
    !Array.isArray(document.frames)
  ) {
    editorFailure("QA_FAILED", "No decoded frame list in probe output");
  }
  // Older ffprobe builds expose the same exact ticks as best_effort_timestamp
  // and pkt_duration. Normalize once at the trust boundary so every consumer,
  // including the Python sampling kernel, sees decimal string pts/duration.
  return (document.frames as Array<Record<string, unknown>>).map((frame) => {
    const pts = frame.pts ?? frame.best_effort_timestamp;
    const duration = frame.duration ?? frame.pkt_duration;
    return {
      ...frame,
      ...(typeof pts === "string" ? { pts } : {}),
      ...(typeof duration === "string" ? { duration } : {}),
    };
  });
}

export function parseRational(value: string): Rational {
  const [num, den] = value.split("/");
  return { num: num ?? "0", den: den ?? "1" };
}

export function rationalSecondsPrecise(value: Rational): string {
  const numerator = BigInt(value.num);
  const denominator = BigInt(value.den);
  if (denominator === 0n) {
    editorFailure("PLAN_SEMANTIC_INVALID", "A rational time has a zero denominator");
  }
  const sign = numerator < 0n ? "-" : "";
  const absolute = numerator < 0n ? -numerator : numerator;
  const whole = absolute / denominator;
  const remainder = absolute % denominator;
  return `${sign}${whole}.${((remainder * 1_000_000_000n) / denominator).toString().padStart(9, "0")}`;
}

export function compactRecord(
  values: Record<string, string | undefined>,
): Record<string, string> | undefined {
  const entries = Object.entries(values).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}
