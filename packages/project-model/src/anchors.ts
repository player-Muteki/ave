/**
 * Anchors: what a constraint or a note is attached to.
 *
 * A content anchor travels with the material, so a ripple edit that moves a
 * clip does not break it. An output anchor constrains a position in the
 * finished program, so the same ripple can violate it. Confusing the two would
 * either let a protected line be cut or make an unrelated edit look illegal.
 */
import { ModelError, halfOpen, type HalfOpen } from "./exact.js";
import { clipMappings, outputPositionOf, outputRangeOf, type ClipMapping } from "./mapping.js";
import type { Snapshot, Constraint, Annotation } from "./model.js";

export type AnchorStatus =
  | { readonly state: "intact"; readonly output: HalfOpen }
  | { readonly state: "relocated"; readonly output: HalfOpen }
  | { readonly state: "lost"; readonly reason: string };

function findMapping(snapshot: Snapshot, clipId: string): ClipMapping | undefined {
  return clipMappings(snapshot).find(m => m.clip.id === clipId);
}

/**
 * A stable label for a constraint. Its kind and subject identify it, so an
 * explicit id is optional and never required to report a failure.
 */
export function constraintLabel(constraint: Constraint): string {
  if (constraint.id !== undefined) return constraint.id;
  if (constraint.kind === "protectOutput") return `protectOutput[${constraint.frames[0]},${constraint.frames[1]})`;
  return `${constraint.kind}:${constraint.clipId}`;
}

/**
 * Where a content-anchored constraint or note now sits in the output.
 *
 * `intact` means the clip still covers exactly the anchored source interval.
 * `relocated` means the clip moved but the interval is still fully inside it,
 * so the anchor follows the content. `lost` means the correspondence is gone;
 * the caller must ask the user, never guess a new binding.
 */
export function resolveContentAnchor(
  snapshot: Snapshot,
  clipId: string,
  sourcePts: readonly [number | string, number | string],
): AnchorStatus {
  const mapping = findMapping(snapshot, clipId);
  if (!mapping) {
    return { state: "lost", reason: `片段 ${clipId} 不存在，失去对应关系` };
  }
  const anchored = halfOpen(BigInt(sourcePts[0]), BigInt(sourcePts[1]), "锚定的源区间");
  const output = outputRangeOf(mapping, anchored);
  if (!output) {
    return {
      state: "lost",
      reason: `片段 ${clipId} 的源区间 [${mapping.source.start.toString()},${mapping.source.end.toString()}) ` +
        `不再包含锚定区间 [${anchored.start.toString()},${anchored.end.toString()})`,
    };
  }
  const expected = outputPositionOf(mapping, anchored.start);
  const samePosition = !mapping.reverse && expected.den === 1n && output.start === expected.num;
  return { state: samePosition ? "intact" : "relocated", output };
}

/** Whether an output-anchored constraint still holds for the whole program. */
export function outputAnchorHolds(snapshot: Snapshot, frames: readonly [number | string, number | string]): {
  holds: boolean;
  reason?: string;
} {
  const required = halfOpen(BigInt(frames[0]), BigInt(frames[1]), "按输出位置保护的范围");
  const total = clipMappings(snapshot).reduce(
    (end, m) => (m.output.end > end ? m.output.end : end),
    0n,
  );
  if (required.end > total) {
    return {
      holds: false,
      reason: `成片只有 ${total.toString()} 帧，按输出位置保护的 ` +
        `[${required.start.toString()},${required.end.toString()}) 不再完整存在`,
    };
  }
  return { holds: true };
}

export interface ConstraintCheck {
  /** A stable label: the explicit id, or the kind and subject. */
  readonly id: string;
  readonly kind: Constraint["kind"];
  readonly satisfied: boolean;
  readonly reason?: string;
  /** Which clip or position the failure points at. */
  readonly subject?: string;
}

/**
 * Check every constraint against a snapshot. A caller that applies an
 * operation must reject the whole batch when any constraint fails, and report
 * the specific object and reason.
 */
export function checkConstraints(snapshot: Snapshot): ConstraintCheck[] {
  const results: ConstraintCheck[] = [];
  for (const constraint of snapshot.constraints) {
    if (constraint.kind === "lockTransform") {
      const mapping = findMapping(snapshot, constraint.clipId);
      results.push({
        id: constraintLabel(constraint),
        kind: constraint.kind,
        satisfied: !!mapping,
        ...(mapping ? {} : { reason: `片段 ${constraint.clipId} 不存在`, subject: constraint.clipId }),
      });
    } else if (constraint.kind === "protectContent") {
      const status = resolveContentAnchor(snapshot, constraint.clipId, constraint.sourcePts);
      results.push({
        id: constraintLabel(constraint),
        kind: constraint.kind,
        satisfied: status.state !== "lost",
        ...(status.state === "lost" ? { reason: status.reason, subject: constraint.clipId } : {}),
      });
    } else {
      const check = outputAnchorHolds(snapshot, constraint.frames);
      results.push({
        id: constraintLabel(constraint),
        kind: constraint.kind,
        satisfied: check.holds,
        ...(check.holds ? {} : { reason: check.reason, subject: constraintLabel(constraint) }),
      });
    }
  }
  return results;
}

export interface AnnotationStatus {
  readonly id: string;
  readonly state: "intact" | "relocated" | "needsRelocation";
  readonly output?: HalfOpen;
  readonly reason?: string;
}

/** Where each note now sits, without ever guessing a binding. */
export function resolveAnnotations(snapshot: Snapshot, annotations: readonly Annotation[]): AnnotationStatus[] {
  return annotations.map(annotation => {
    const status = resolveContentAnchor(snapshot, annotation.anchor.clipId, annotation.anchor.sourcePts);
    if (status.state === "lost") {
      return { id: annotation.id, state: "needsRelocation", reason: status.reason };
    }
    return { id: annotation.id, state: status.state, output: status.output };
  });
}

/**
 * Throw when any constraint is violated. The message names the object and the
 * reason so a caller can show the user what blocked the batch.
 */
export function assertConstraints(snapshot: Snapshot): void {
  const failures = checkConstraints(snapshot).filter(check => !check.satisfied);
  if (failures.length) {
    const first = failures[0]!;
    throw new ModelError(
      "INVALID_ARGUMENT",
      `约束 ${first.id}（${first.kind}）未满足：${first.reason ?? "未知原因"}`,
    );
  }
}
