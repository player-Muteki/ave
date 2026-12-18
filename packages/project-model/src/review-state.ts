/**
 * What a self-review may conclude, and what it must say when it stops.
 *
 * A review can continue, reject, ask a person, or stop because it ran out of
 * budget. Stopping is not a pass: it leaves a last playable version, the
 * problems that are still open and the evidence that is missing, so whoever
 * picks it up knows exactly where it stopped.
 *
 * A model's judgement and a decoder check are kept apart. A model saying a
 * picture looks right is not a decode check, and a decode check passing is not
 * a model saying the picture is good.
 */
import { z } from "zod";
import { supports, openFindings, type Evidence, type Finding } from "./evidence.js";

export const ReviewOutcomeSchema = z.enum(["continue", "reject", "ask_human", "budget_exhausted"]);
export type ReviewOutcome = z.infer<typeof ReviewOutcomeSchema>;

export const ReviewRecordSchema = z.strictObject({
  revision: z.string().min(1).max(128),
  outcome: ReviewOutcomeSchema,
  /** What the model concluded, in its own words. Never a decode result. */
  judgement: z.string().max(16_384).optional(),
  /** The decoder checks that ran, and what they returned. */
  checks: z.array(z.strictObject({
    name: z.string().min(1).max(128),
    passed: z.boolean(),
    detail: z.string().max(4096).optional(),
  })).max(256).default([]),
  /** The evidence gathered, with what each can prove. */
  evidence: z.array(z.string().min(1).max(128)).max(4096).default([]),
  /** How much of the budget was spent. */
  spent: z.strictObject({
    operations: z.int().nonnegative(),
    renderSeconds: z.int().nonnegative(),
    evidenceFrames: z.int().nonnegative(),
  }),
});
export type ReviewRecord = z.infer<typeof ReviewRecordSchema>;

export interface Budget {
  readonly operations: number;
  readonly renderSeconds: number;
  readonly evidenceFrames: number;
}

export interface StopReport {
  readonly stopped: boolean;
  readonly outcome: ReviewOutcome;
  /** The last revision that can actually be played. */
  readonly lastPlayable?: string;
  readonly openFindings: readonly Finding[];
  /** What could not be proven, and why. */
  readonly missingEvidence: readonly { readonly claim: string; readonly reason: string }[];
  /** What the budget had left when it stopped. */
  readonly remaining?: Budget;
  readonly reason: string;
}

/** Whether a budget still allows more work. */
export function hasBudget(spent: ReviewRecord["spent"], budget: Budget): boolean {
  return spent.operations < budget.operations &&
    spent.renderSeconds < budget.renderSeconds &&
    spent.evidenceFrames < budget.evidenceFrames;
}

/**
 * What a review must report when it stops.
 *
 * A stop is not a pass. The report names the last version that can be played,
 * every problem still open, and every claim that could not be proven with the
 * evidence gathered. Without those three, a stopped review is indistinguishable
 * from a finished one.
 */
export function stopReport(
  record: ReviewRecord,
  findings: readonly Finding[],
  evidence: readonly Evidence[],
  budget: Budget,
  lastPlayable?: string,
): StopReport {
  const open = openFindings(findings, record.revision, evidence);
  const missing: { claim: string; reason: string }[] = [];
  for (const finding of open) {
    const [start, end] = finding.frames;
    const motion = supports(evidence, { kind: "motion", range: [start, end] }, record.revision);
    if (!motion.satisfied) {
      missing.push({
        claim: `对象 ${finding.subject} 在 [${start},${end}) 的问题是否已解决`,
        reason: motion.reason ?? "证据不足",
      });
    }
  }
  const exhausted = !hasBudget(record.spent, budget);
  return {
    stopped: record.outcome === "budget_exhausted" || record.outcome === "ask_human",
    outcome: record.outcome,
    ...(lastPlayable ? { lastPlayable } : {}),
    openFindings: open,
    missingEvidence: missing,
    ...(exhausted
      ? {
          remaining: {
            operations: Math.max(0, budget.operations - record.spent.operations),
            renderSeconds: Math.max(0, budget.renderSeconds - record.spent.renderSeconds),
            evidenceFrames: Math.max(0, budget.evidenceFrames - record.spent.evidenceFrames),
          },
        }
      : {}),
    reason: record.outcome === "budget_exhausted"
      ? "预算耗尽，停止时仍有未解决的问题和缺失的证据"
      : record.outcome === "ask_human"
        ? "需要人工判断，模型不能替用户决定"
        : record.outcome === "reject"
          ? "本轮未通过，需要精修后复查同一位置"
          : "可以继续",
  };
}

/**
 * Whether a review may be treated as passing.
 *
 * Only an explicit continue, with no open findings and no decoder check
 * failing, counts. Stopping for budget or asking a person is never a pass, and
 * a model's judgement alone never makes one.
 */
export function mayPass(record: ReviewRecord, findings: readonly Finding[], evidence: readonly Evidence[]): boolean {
  if (record.outcome !== "continue") return false;
  if (record.checks.some(check => !check.passed)) return false;
  return openFindings(findings, record.revision, evidence).length === 0;
}
