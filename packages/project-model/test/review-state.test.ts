/**
 * P6 batch 6E: what a self-review may conclude.
 *
 * The plan requires that stopping gives a last playable version, the open
 * problems and the missing evidence; that a model's judgement and a decoder
 * check are recorded separately; and that no automatic refinement replaces the
 * user's approval.
 */
import { describe, expect, it } from "vitest";
import { hasBudget, mayPass, stopReport, type Budget, type ReviewRecord } from "../src/review-state.js";
import type { Claim, Evidence, Finding } from "../src/evidence.js";

const REVISION = "r12";
const BUDGET: Budget = { operations: 64, renderSeconds: 600, evidenceFrames: 48 };

const record = (overrides: Partial<ReviewRecord> = {}): ReviewRecord => ({
  revision: REVISION,
  outcome: "continue",
  checks: [],
  evidence: [],
  spent: { operations: 0, renderSeconds: 0, evidenceFrames: 0 },
  ...overrides,
});

const finding: Finding & { readonly claim: Claim } = {
  id: "f1", subject: "take-2", frames: [50, 60], revision: REVISION,
  text: "切点闪烁", evidence: ["q1"], resolved: false,
  claim: { kind: "motion", range: [50, 60] },
};

const sequenceOver = (from: number, to: number, subject: string): Evidence => ({
  id: "q2", kind: "sequence", frames: [from, to],
  observed: Array.from({ length: to - from }, (_, i) => from + i),
  revision: REVISION, subject,
});

describe("stopping is not passing", () => {
  it("a budget stop is never a pass", () => {
    const stopped = record({ outcome: "budget_exhausted", spent: { operations: 64, renderSeconds: 600, evidenceFrames: 48 } });
    expect(mayPass(stopped, [], [])).toBe(false);
  });

  it("asking a person is never a pass", () => {
    expect(mayPass(record({ outcome: "ask_human" }), [], [])).toBe(false);
  });

  it("a rejection is never a pass", () => {
    expect(mayPass(record({ outcome: "reject" }), [], [])).toBe(false);
  });

  it("a model's judgement alone is not a pass", () => {
    // Saying the picture looks right is not a check or supporting evidence.
    const judged = record({ judgement: "画面看起来没问题" });
    expect(mayPass(judged, [], [])).toBe(false);
    // Nor does it survive a failing decoder check.
    expect(mayPass({ ...judged, checks: [{ name: "全流解码", passed: false }] }, [], [])).toBe(false);
  });

  it("an open finding blocks a pass", () => {
    expect(mayPass(record(), [finding], [])).toBe(false);
  });

  it("a pass needs a successful decode, cited claim evidence, and no open finding", () => {
    const resolved: Finding = { ...finding, resolved: true, resolvedBy: REVISION };
    const looked = sequenceOver(45, 65, "take-2");
    const passing = record({
      checks: [{
        name: "全流解码",
        passed: true,
        claim: { kind: "motion", range: [50, 60] },
        subject: "take-2",
      }],
      evidence: [looked.id],
    });
    expect(mayPass(passing, [resolved], [looked])).toBe(true);
  });

  it("does not pass with empty checks or empty evidence", () => {
    const looked = sequenceOver(45, 65, "take-2");
    const check = {
      name: "全流解码",
      passed: true,
      claim: { kind: "motion", range: [50, 60] } as Claim,
      subject: "take-2",
    };
    expect(mayPass(record({ evidence: [looked.id] }), [], [looked])).toBe(false);
    expect(mayPass(record({ checks: [check] }), [], [looked])).toBe(false);
  });

  it("does not pass when a check has no claim or subject", () => {
    const looked = sequenceOver(45, 65, "take-2");
    const passing = record({
      checks: [{ name: "全流解码", passed: true }],
      evidence: [looked.id],
    });
    expect(mayPass(passing, [], [looked])).toBe(false);
  });

  it("accepts only an explicit boolean successful check", () => {
    const looked = sequenceOver(45, 65, "take-2");
    const check = {
      name: "全流解码",
      passed: 1 as unknown as boolean,
      claim: { kind: "motion", range: [50, 60] } as Claim,
      subject: "take-2",
    };
    expect(mayPass(record({ checks: [check], evidence: [looked.id] }), [], [looked])).toBe(false);
  });

  it("does not pass with dangling, stale, or uncited evidence", () => {
    const looked = sequenceOver(45, 65, "take-2");
    const check = {
      name: "全流解码",
      passed: true,
      claim: { kind: "motion", range: [50, 60] } as Claim,
      subject: "take-2",
    };
    expect(mayPass(record({ checks: [check], evidence: ["missing"] }), [], [looked])).toBe(false);
    const stale = { ...looked, revision: "old" };
    expect(mayPass(record({ checks: [check], evidence: [looked.id] }), [], [stale])).toBe(false);
    const otherSubject = { ...looked, id: "other", subject: "take-1" };
    expect(mayPass(record({ checks: [check], evidence: ["other"] }), [], [looked, otherSubject])).toBe(false);
  });

  it("does not pass when the cited evidence cannot prove the check's claim", () => {
    const still: Evidence = {
      id: "s1", kind: "still", frames: [50, 51], observed: [50], revision: REVISION, subject: "take-2",
    };
    const passing = record({
      checks: [{
        name: "全流解码",
        passed: true,
        claim: { kind: "motion", range: [50, 60] },
        subject: "take-2",
      }],
      evidence: [still.id],
    });
    expect(mayPass(passing, [], [still])).toBe(false);
  });

  it("does not let an uncited observation clear a finding", () => {
    const resolved: Finding = { ...finding, resolved: true, resolvedBy: REVISION };
    const checkEvidence: Evidence = {
      id: "check-still", kind: "still", frames: [50, 51], observed: [50], revision: REVISION, subject: "take-2",
    };
    const uncitedResolution = sequenceOver(45, 65, "take-2");
    const passing = record({
      checks: [{
        name: "全流解码",
        passed: true,
        claim: { kind: "frame", frame: 50 },
        subject: "take-2",
      }],
      evidence: [checkEvidence.id],
    });
    expect(mayPass(passing, [resolved], [checkEvidence, uncitedResolution])).toBe(false);
  });
});

describe("what a stop must report", () => {
  it("names the last playable version", () => {
    const report = stopReport(
      record({ outcome: "budget_exhausted" }), [], [], BUDGET, "r11",
    );
    expect(report.stopped).toBe(true);
    expect(report.lastPlayable).toBe("r11");
  });

  it("lists every problem still open", () => {
    const second: Finding = { ...finding, id: "f2", subject: "take-1", frames: [0, 10] };
    const report = stopReport(record({ outcome: "budget_exhausted" }), [finding, second], [], BUDGET);
    expect(report.openFindings.map(item => item.id)).toEqual(["f1", "f2"]);
  });

  it("names what could not be proven and why", () => {
    // The finding was rejected for a flicker, but only stills were looked at.
    const stills: Evidence[] = [
      { id: "s1", kind: "still", frames: [50, 51], observed: [50], revision: REVISION, subject: "take-2" },
    ];
    const report = stopReport(record({ outcome: "budget_exhausted" }), [finding], stills, BUDGET);
    expect(report.missingEvidence).toHaveLength(1);
    expect(report.missingEvidence[0]!.claim).toContain("take-2");
    // The reason says what kind of evidence is missing, not just that some is.
    expect(report.missingEvidence[0]!.reason).toContain("代表帧");
  });

  it("does not report a gap for a problem that was looked at properly", () => {
    const looked = sequenceOver(45, 65, "take-2");
    const report = stopReport(record({ outcome: "budget_exhausted" }), [finding], [looked], BUDGET);
    expect(report.missingEvidence).toHaveLength(0);
  });

  it("reports what the budget had left when it really ran out", () => {
    // One dimension is spent, so the budget is exhausted; the others show what
    // was still available when the review stopped.
    const report = stopReport(
      record({ outcome: "budget_exhausted", spent: { operations: 64, renderSeconds: 100, evidenceFrames: 10 } }),
      [], [], BUDGET,
    );
    expect(report.remaining).toEqual({ operations: 0, renderSeconds: 500, evidenceFrames: 38 });
  });

  it("does not report a remainder when the budget was not the reason", () => {
    // A rejection is not a budget stop, so there is nothing to report about
    // what was left.
    const report = stopReport(
      record({ outcome: "reject", spent: { operations: 1, renderSeconds: 1, evidenceFrames: 1 } }),
      [], [], BUDGET,
    );
    expect(report.remaining).toBeUndefined();
  });

  it("says why it stopped", () => {
    expect(stopReport(record({ outcome: "budget_exhausted" }), [], [], BUDGET).reason).toContain("预算");
    expect(stopReport(record({ outcome: "ask_human" }), [], [], BUDGET).reason).toContain("人工");
    expect(stopReport(record({ outcome: "reject" }), [], [], BUDGET).reason).toContain("精修");
  });
});

describe("budget", () => {
  it("is exhausted when any dimension is spent", () => {
    expect(hasBudget({ operations: 64, renderSeconds: 0, evidenceFrames: 0 }, BUDGET)).toBe(false);
    expect(hasBudget({ operations: 0, renderSeconds: 600, evidenceFrames: 0 }, BUDGET)).toBe(false);
    expect(hasBudget({ operations: 0, renderSeconds: 0, evidenceFrames: 48 }, BUDGET)).toBe(false);
  });

  it("allows more work while every dimension has room", () => {
    expect(hasBudget({ operations: 1, renderSeconds: 1, evidenceFrames: 1 }, BUDGET)).toBe(true);
  });
});

describe("judgement and checks are kept apart", () => {
  it("records a model judgement and a decoder check as different things", () => {
    const entry = record({
      judgement: "节奏偏慢",
      checks: [{ name: "全流解码", passed: true, detail: "125 帧，240000 采样" }],
    });
    // The judgement is the model's; the check is the decoder's. Neither stands
    // in for the other.
    expect(entry.judgement).toBe("节奏偏慢");
    expect(entry.checks[0]!.passed).toBe(true);
    expect(entry.judgement).not.toContain("125 帧");
  });
});
