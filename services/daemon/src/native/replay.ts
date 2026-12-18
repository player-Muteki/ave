/**
 * Replaying a candidate on a different working base.
 *
 * A candidate is a sequence of operations, not a difference. When the working
 * version has moved, the candidate's operations are evaluated again against
 * the new base, in the order they were originally applied.
 *
 * Three rules keep a replay honest:
 *
 * - Every operation is evaluated again, including the ones that did not
 *   conflict. An operation that succeeded on the old base may still fail on the
 *   new one, because a constraint or a neighbour changed.
 * - An operation that names an object the new base no longer has cannot be
 *   mapped. It is reported to the user rather than guessed at, and the replay
 *   stops there instead of silently dropping it.
 * - A replay never changes the working version. It produces a new candidate
 *   whose base is the current working revision.
 */
import { apply, type ApplyResult, type EditRequest, type Operation } from "@ave/ave-engine";
import { parseSnapshot, type Snapshot } from "@ave/project-model";

export interface ReplayStep {
  /** The candidate revision whose operations were replayed. */
  readonly revision: string;
  readonly applied: number;
  /** Operations that could not be mapped onto the new base. */
  readonly unmapped: readonly { readonly index: number; readonly operation: unknown; readonly reason: string }[];
  /** Whether the replay stopped at this step. */
  readonly stopped: boolean;
}

export interface ReplayResult {
  /** The snapshot the replay reached, or undefined when it stopped early. */
  readonly snapshot?: Snapshot;
  readonly steps: readonly ReplayStep[];
  /** True when every operation was mapped and evaluated. */
  readonly complete: boolean;
  /** Why the replay stopped, when it did. */
  readonly stoppedBecause?: string;
}

/** The object an operation acts on, if it names one. */
function subjectOf(operation: Operation): string | undefined {
  const record = operation as unknown as Record<string, unknown>;
  for (const key of ["clipId", "cueId", "layerId"]) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

/** Whether a snapshot still has the object an operation names. */
function hasSubject(snapshot: Snapshot, id: string): boolean {
  for (const track of snapshot.sequence.tracks) {
    if (track.kind === "linked-av" && track.clips.some(clip => clip.id === id)) return true;
    if (track.kind === "caption" && track.cues.some(cue => cue.id === id)) return true;
    if (track.kind === "graphic" && track.layers.some(layer => layer.id === id)) return true;
  }
  return false;
}

export interface ReplayInput {
  /** The working base the candidate is replayed onto. */
  readonly base: Snapshot;
  /** Each candidate revision's operations, oldest first. */
  readonly batches: readonly { readonly revision: string; readonly operations: readonly unknown[] }[];
  /** Stable prefix for derived request ids, so a replay is reproducible. */
  readonly requestPrefix: string;
  /** Expected version of the target the batches will be applied to. */
  readonly expectedVersion: number;
}

/**
 * Replay batches onto a base.
 *
 * Every batch is evaluated, not merged. A batch whose operations name objects
 * the base no longer has is reported and stops the replay: continuing would
 * mean applying a partial edit the user never asked for.
 */
export function replay(input: ReplayInput): ReplayResult {
  let snapshot = input.base;
  const steps: ReplayStep[] = [];

  for (const [index, batch] of input.batches.entries()) {
    const unmapped: { index: number; operation: unknown; reason: string }[] = [];
    batch.operations.forEach((operation, position) => {
      const subject = subjectOf(operation as Operation);
      if (subject && !hasSubject(snapshot, subject)) {
        unmapped.push({
          index: position,
          operation,
          reason: `对象 ${subject} 在新基线上已不存在，无法映射`,
        });
      }
    });
    if (unmapped.length) {
      // Stop rather than apply a partial batch. The user decides what happens
      // to the operations that could not be mapped.
      steps.push({ revision: batch.revision, applied: 0, unmapped, stopped: true });
      return {
        steps,
        complete: false,
        stoppedBecause: `第 ${index + 1} 批有 ${unmapped.length} 个操作无法映射到新基线`,
      };
    }

    let result: ApplyResult;
    try {
      result = apply(snapshot, {
        requestId: `${input.requestPrefix}:${index}`,
        baseRevision: batch.revision,
        expectedVersion: input.expectedVersion + index,
        operations: batch.operations as EditRequest["operations"],
      });
    } catch (error) {
      steps.push({
        revision: batch.revision,
        applied: 0,
        unmapped: [],
        stopped: true,
      });
      return {
        steps,
        complete: false,
        stoppedBecause: `第 ${index + 1} 批在新基线上求值失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
    snapshot = result.snapshot;
    steps.push({ revision: batch.revision, applied: batch.operations.length, unmapped: [], stopped: false });
  }

  // The replayed snapshot is parsed again, so a replay can never produce a
  // project the engine would later refuse.
  return { snapshot: parseSnapshot(snapshot), steps, complete: true };
}

/** The batches a candidate recorded, ready to replay. */
export function batchesOf(
  chain: readonly string[],
  operationsOf: (revision: string) => unknown[] | undefined,
): { revision: string; operations: unknown[] }[] {
  // A candidate that recorded nothing has nothing to replay. Reporting that is
  // the only honest answer: an empty batch list would replay "successfully"
  // and produce a candidate indistinguishable from the working version.
  if (!chain.length) {
    throw new Error("候选没有记录任何修订，无法重放");
  }
  const batches: { revision: string; operations: unknown[] }[] = [];
  for (const revision of chain) {
    const operations = operationsOf(revision);
    if (!operations?.length) {
      // A revision with no recorded operations cannot be replayed. Reporting
      // it is better than replaying an empty batch and claiming success.
      throw new Error(`候选修订 ${revision} 没有记录操作，无法重放`);
    }
    batches.push({ revision, operations });
  }
  return batches;
}
