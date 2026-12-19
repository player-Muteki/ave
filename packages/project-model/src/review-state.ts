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
import {
  ClaimSchema,
  openFindings,
  supports,
  supportsFinding,
  type Evidence,
  type Finding,
} from "./evidence.js";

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
    /** The claim this decoder check must prove. Earlier records may omit it, but mayPass cannot pass them. */
    claim: ClaimSchema.optional(),
    /** The object the claim and its supporting evidence are about. */
    subject: z.string().min(1).max(128).optional(),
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
    const resolution = supportsFinding(finding, record.revision, evidence);
    if (!resolution.satisfied) {
      missing.push({
        claim: `对象 ${finding.subject} 在 [${start},${end}) 的问题是否已解决`,
        reason: resolution.reason ?? "证据不足",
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
 * A pass needs an explicit continue, at least one successful decoder check,
 * and non-empty cited evidence. Every check must name its claim and subject,
 * and the cited current-revision evidence must prove that claim. Findings are
 * evaluated against the same cited set, so an uncited observation cannot clear
 * one. Stopping for budget or asking a person is never a pass, and a model's
 * judgement alone never makes one.
 */
export function mayPass(record: ReviewRecord, findings: readonly Finding[], evidence: readonly Evidence[]): boolean {
  if (record.outcome !== "continue") return false;
  if (!Array.isArray(record.checks) || !record.checks.length ||
      !Array.isArray(record.evidence) || !record.evidence.length) return false;
  if (record.checks.some(check => check.passed !== true || !check.claim || !check.subject)) return false;

  // IDs are capabilities to specific observations, not just decorative
  // references. Ambiguous, dangling, or stale citations fail closed.
  const byId = new Map<string, Evidence>();
  for (const item of evidence) {
    if (byId.has(item.id)) return false;
    byId.set(item.id, item);
  }
  const cited: Evidence[] = [];
  const citedIds = new Set<string>();
  for (const id of record.evidence) {
    if (citedIds.has(id)) return false;
    citedIds.add(id);
    const item = byId.get(id);
    if (!item || item.revision !== record.revision) return false;
    cited.push(item);
  }

  for (const check of record.checks) {
    const parsedClaim = ClaimSchema.safeParse(check.claim);
    if (!parsedClaim.success) return false;
    const relevant = cited.filter(item => item.subject === check.subject);
    if (!supports(relevant, parsedClaim.data, record.revision).satisfied) return false;
  }

  return openFindings(findings, record.revision, cited).length === 0;
}
