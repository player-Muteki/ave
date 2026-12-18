/**
 * What a review looked at, and what that can prove.
 *
 * A single frame proves that frame. It proves nothing about motion, because a
 * cut that flickers looks the same in one frame as a cut that does not. A run
 * of consecutive frames proves motion. A sample of audio proves sound.
 *
 * Keeping the three apart is what stops a reviewer from claiming to have
 * checked a transition after looking at one representative frame. A claim is
 * only as strong as the kind of evidence behind it.
 */
import { z } from "zod";
import { ModelError, halfOpen, type HalfOpen } from "./exact.js";

/** What an observation can prove. */
export const EvidenceKindSchema = z.enum(["still", "sequence", "audio"]);
export type EvidenceKind = z.infer<typeof EvidenceKindSchema>;

export const EvidenceSchema = z.strictObject({
  id: z.string().min(1).max(128),
  kind: EvidenceKindSchema,
  /** The output range this observation covers, half open. */
  frames: z.tuple([z.number().int().nonnegative(), z.number().int().positive()]),
  /** For a sequence, the individual frames actually observed. */
  observed: z.array(z.number().int().nonnegative()).max(65536).default([]),
  /** For audio, the sample interval actually observed. */
  samples: z.tuple([z.string(), z.string()]).optional(),
  /** The revision this observation was made against. */
  revision: z.string().min(1).max(128),
  /** The object this observation is about, when it is about one. */
  subject: z.string().min(1).max(128).optional(),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

/** What a claim needs before it can be made. */
export type Claim =
  | { readonly kind: "frame"; readonly frame: number }
  | { readonly kind: "motion"; readonly range: readonly [number, number] }
  | { readonly kind: "audio"; readonly range: readonly [number, number] };

export interface ClaimCheck {
  readonly satisfied: boolean;
  readonly reason?: string;
  /** The evidence that satisfied it, when it is satisfied. */
  readonly by?: string;
}

/**
 * Whether the evidence supports a claim.
 *
 * A still can satisfy a claim about one frame and nothing else. A claim about
 * motion needs a sequence that covers the whole range with no missing frame:
 * a sequence with a hole proves the frames it has and says nothing about the
 * hole. A claim about audio needs audio evidence.
 */
export function supports(evidence: readonly Evidence[], claim: Claim, revision: string): ClaimCheck {
  // Evidence from another revision describes a project that no longer exists.
  const current = evidence.filter(item => item.revision === revision);
  if (!current.length) {
    return { satisfied: false, reason: `没有针对修订 ${revision} 的证据` };
  }

  if (claim.kind === "frame") {
    const match = current.find(item =>
      item.kind === "still" &&
      claim.frame >= item.frames[0] && claim.frame < item.frames[1]);
    return match
      ? { satisfied: true, by: match.id }
      : { satisfied: false, reason: `没有覆盖第 ${claim.frame} 帧的静态观察` };
  }

  const [start, end] = claim.range;

  if (claim.kind === "motion") {
    // A still can never support a motion claim, however many of them there are.
    const sequences = current.filter(item => item.kind === "sequence");
    if (!sequences.length) {
      const stills = current.filter(item => item.kind === "still").length;
      return {
        satisfied: false,
        reason: stills
          ? `只有 ${stills} 张代表帧，不能证明 [${start},${end}) 的连续运动`
          : `没有针对 [${start},${end}) 的连续观察`,
      };
    }
    const covered = new Set<number>();
    for (const item of sequences) {
      if (item.observed.length) {
        for (const frame of item.observed) covered.add(frame);
      } else {
        // A sequence that lists no frames claims a range it did not observe.
        return { satisfied: false, reason: `连续观察 ${item.id} 没有记录实际观察的帧` };
      }
    }
    const missing: number[] = [];
    for (let frame = start; frame < end; frame++) if (!covered.has(frame)) missing.push(frame);
    if (missing.length) {
      return {
        satisfied: false,
        reason: `连续观察缺少 ${missing.length} 帧（首缺 ${missing[0]}），不能证明整个区间`,
      };
    }
    return { satisfied: true, by: sequences[0]!.id };
  }

  // Audio can only be proven by audio evidence.
  const audio = current.filter(item => item.kind === "audio");
  if (!audio.length) {
    return { satisfied: false, reason: `没有针对 [${start},${end}) 的音频证据` };
  }
  const covers = audio.some(item => item.frames[0] <= start && item.frames[1] >= end);
  return covers
    ? { satisfied: true, by: audio[0]!.id }
    : { satisfied: false, reason: `音频证据没有覆盖整个 [${start},${end})` };
}

/** A note that a reviewer raised, bound to what it is about. */
export const FindingSchema = z.strictObject({
  id: z.string().min(1).max(128),
  /** The object the problem is about, so a later change elsewhere cannot clear it. */
  subject: z.string().min(1).max(128),
  /** The output range the problem covers. */
  frames: z.tuple([z.number().int().nonnegative(), z.number().int().positive()]),
  /** The revision the problem was found on. */
  revision: z.string().min(1).max(128),
  text: z.string().min(1).max(16_384),
  /** The evidence that showed the problem. */
  evidence: z.array(z.string().min(1).max(128)).max(256),
  resolved: z.boolean().default(false),
  /** The revision that resolved it, when it is resolved. */
  resolvedBy: z.string().min(1).max(128).optional(),
});
export type Finding = z.infer<typeof FindingSchema>;

/**
 * Whether a finding is still open.
 *
 * A finding is cleared only by evidence gathered against the revision being
 * checked, and only about the object it names. A change somewhere else in the
 * project does not clear it, and neither does evidence from an older revision.
 */
export function isOpen(finding: Finding, revision: string, resolved: readonly Evidence[]): boolean {
  if (finding.resolved && finding.resolvedBy === revision) return false;
  // Only evidence that names this object can resolve a finding about it.
  // Evidence that does not say what it is about cannot: it might have looked
  // somewhere else entirely, and a reviewer must not be able to clear a
  // problem by observing nothing in particular.
  const relevant = resolved.filter(item =>
    item.revision === revision && item.subject === finding.subject);
  if (!relevant.length) return true;
  // The finding is cleared only when the object itself was looked at again.
  const [start, end] = finding.frames;
  const lookedAt = relevant.some(item => item.frames[0] <= start && item.frames[1] >= end);
  return !lookedAt;
}

/** Every finding still open at a revision. */
export function openFindings(findings: readonly Finding[], revision: string, evidence: readonly Evidence[]): Finding[] {
  return findings.filter(finding => isOpen(finding, revision, evidence));
}

export { ModelError, halfOpen, type HalfOpen };
