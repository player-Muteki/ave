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
  /** The rendered artifact (content hash) this observation was made from. */
  artifact: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

/** What a claim needs before it can be made. */
const ClaimRangeSchema = z.tuple([
  z.number().int().nonnegative(),
  z.number().int().positive(),
]).refine(([start, end]) => end > start, "范围必须非空");

export const ClaimSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("frame"), frame: z.number().int().nonnegative() }),
  z.strictObject({ kind: z.literal("motion"), range: ClaimRangeSchema }),
  z.strictObject({ kind: z.literal("audio"), range: ClaimRangeSchema }),
]);
export type Claim = z.infer<typeof ClaimSchema>;

export interface ClaimCheck {
  readonly satisfied: boolean;
  readonly reason?: string;
  /** The first evidence item that satisfied it, when it is satisfied. */
  readonly by?: string;
  /** Every evidence item that contributed to the satisfied claim. */
  readonly byAll?: readonly string[];
}

function validRange(range: readonly [number, number]): boolean {
  return Number.isSafeInteger(range[0]) && Number.isSafeInteger(range[1]) &&
    range[0] >= 0 && range[1] > range[0];
}

function validObservations(item: Evidence): boolean {
  if (!validRange(item.frames) || !Array.isArray(item.observed)) return false;
  return item.observed.every(frame =>
    Number.isSafeInteger(frame) && frame >= item.frames[0] && frame < item.frames[1]);
}

function validSampleInterval(samples: readonly [string, string] | undefined): boolean {
  if (!samples || samples.length !== 2 || samples.some(value =>
    typeof value !== "string" || !/^[0-9]+$/.test(value))) return false;
  const start = Number(samples[0]);
  const end = Number(samples[1]);
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start;
}

/**
 * Whether the evidence supports a claim.
 *
 * A still can satisfy a claim about one frame and nothing else. A claim about
 * motion needs a sequence that covers the whole range with no missing frame:
 * a sequence with a hole proves the frames it has and says nothing about the
 * hole. A claim about audio needs audio evidence with an actual sample interval.
 */
export function supports(evidence: readonly Evidence[], claim: Claim, revision: string): ClaimCheck {
  // Evidence from another revision describes a project that no longer exists.
  const current = evidence.filter(item => item.revision === revision);
  if (!current.length) {
    return { satisfied: false, reason: `没有针对修订 ${revision} 的证据` };
  }

  if (claim.kind === "frame") {
    if (!Number.isSafeInteger(claim.frame) || claim.frame < 0) {
      return { satisfied: false, reason: "声明的帧号无效" };
    }
    const matches = current.filter(item =>
      item.kind === "still" && validObservations(item) && item.observed.includes(claim.frame) &&
      claim.frame >= item.frames[0] && claim.frame < item.frames[1]);
    return matches.length
      ? { satisfied: true, by: matches[0]!.id, byAll: matches.map(item => item.id) }
      : { satisfied: false, reason: `没有覆盖第 ${claim.frame} 帧的静态观察` };
  }

  if (!validRange(claim.range)) {
    return { satisfied: false, reason: "声明范围必须是非空的安全整数区间" };
  }
  const [start, end] = claim.range;

  if (claim.kind === "motion") {
    const sequences = current.filter(item => item.kind === "sequence");
    // Validate every sequence first: a malformed observation fails closed.
    for (const item of sequences) {
      if (!validRange(item.frames) || !Array.isArray(item.observed) || !item.observed.length) {
        // A sequence that lists no frames claims a range it did not observe.
        return { satisfied: false, reason: `连续观察 ${item.id} 没有记录实际观察的帧或声明范围无效` };
      }
      if (!validObservations(item)) {
        return {
          satisfied: false,
          reason: `连续观察 ${item.id} 的观察帧超出声明范围 [${item.frames[0]},${item.frames[1]})或不是整数`,
        };
      }
    }
    // Only a genuine run of consecutive frames proves motion. A sequence that
    // recorded a single distinct frame is a still in disguise: whatever its
    // label, one observed frame proves that frame and nothing about motion.
    const runs = sequences.filter(item => new Set(item.observed).size >= 2);
    if (!runs.length) {
      const stills = current.filter(item => item.kind === "still").length + (sequences.length - runs.length);
      return {
        satisfied: false,
        reason: stills
          ? `只有 ${stills} 张代表帧，不能证明 [${start},${end}) 的连续运动`
          : `没有针对 [${start},${end}) 的连续观察`,
      };
    }
    const covered = new Set<number>();
    const contributors: string[] = [];
    for (const item of runs) {
      let contributes = false;
      for (const frame of item.observed) {
        if (frame >= start && frame < end) {
          covered.add(frame);
          contributes = true;
        }
      }
      if (contributes) contributors.push(item.id);
    }
    const missing: number[] = [];
    for (let frame = start; frame < end; frame++) if (!covered.has(frame)) missing.push(frame);
    if (missing.length) {
      return {
        satisfied: false,
        reason: `连续观察缺少 ${missing.length} 帧（首缺 ${missing[0]}），不能证明整个区间`,
      };
    }
    return { satisfied: true, by: contributors[0], byAll: contributors };
  }

  // Audio can only be proven by audio evidence with a real, non-empty sample interval.
  const audio = current.filter(item => item.kind === "audio");
  if (!audio.length) {
    return { satisfied: false, reason: `没有针对 [${start},${end}) 的音频证据` };
  }
  const covering: Evidence[] = [];
  for (const item of audio) {
    if (!validRange(item.frames) || !validSampleInterval(item.samples)) {
      return { satisfied: false, reason: `音频证据 ${item.id} 没有有效的整数采样区间或声明范围` };
    }
    if (item.frames[0] <= start && item.frames[1] >= end) covering.push(item);
  }
  return covering.length
    ? { satisfied: true, by: covering[0]!.id, byAll: covering.map(item => item.id) }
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
  /** The claim that must be re-proven before this finding can close. */
  claim: ClaimSchema.optional(),
  resolved: z.boolean().default(false),
  /** The revision that resolved it, when it is resolved. */
  resolvedBy: z.string().min(1).max(128).optional(),
  /**
   * Set when the finding was carried across revisions and its subject could
   * not be relocated to the new time base. Fail closed: such a finding stays
   * open regardless of evidence until a reviewer explicitly re-binds it.
   */
  needsRelocation: z.string().min(1).max(1024).optional(),
});
export type Finding = z.infer<typeof FindingSchema>;

/** Whether new, subject-bound evidence proves the finding's claim is resolved. */
export function supportsFinding(
  finding: Finding,
  revision: string,
  evidence: readonly Evidence[],
): ClaimCheck {
  if (finding.needsRelocation) {
    return { satisfied: false, reason: `打回意见 ${finding.id} 需要重新定位：${finding.needsRelocation}` };
  }
  if (!finding.claim) {
    return { satisfied: false, reason: `打回意见 ${finding.id} 没有声明需要复核的证据类型` };
  }
  const original = new Set(finding.evidence);
  const relevant = evidence.filter(item =>
    item.revision === revision && item.subject === finding.subject && !original.has(item.id));
  return supports(relevant, finding.claim, revision);
}

/**
 * Whether a finding is still open.
 *
 * Resolved flags are only bookkeeping: a finding closes solely when new
 * evidence for the same subject and claim supports resolution at this revision.
 */
export function isOpen(finding: Finding, revision: string, resolved: readonly Evidence[]): boolean {
  return !supportsFinding(finding, revision, resolved).satisfied;
}

/** Every finding still open at a revision. */
export function openFindings(findings: readonly Finding[], revision: string, evidence: readonly Evidence[]): Finding[] {
  return findings.filter(finding => isOpen(finding, revision, evidence));
}

export { ModelError, halfOpen, type HalfOpen };
