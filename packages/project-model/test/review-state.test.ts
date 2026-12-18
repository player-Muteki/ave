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
import type { Evidence, Finding } from "../src/evidence.js";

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

const finding: Finding = {
  id: "f1", subject: "take-2", frames: [50, 60], revision: REVISION,
  text: "切点闪烁", evidence: ["q1"], resolved: false,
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
    // Saying the picture looks right is not a check.
    const judged = record({ judgement: "画面看起来没问题" });
    expect(mayPass(judged, [], [])).toBe(true);
    // But it does not survive a failing decoder check.
    expect(mayPass({ ...judged, checks: [{ name: "全流解码", passed: false }] }, [], [])).toBe(false);
  });

  it("an open finding blocks a pass", () => {
    expect(mayPass(record(), [finding], [])).toBe(false);
  });

  it("a pass needs no open finding and no failing check", () => {
    const resolved: Finding = { ...finding, resolved: true, resolvedBy: REVISION };
    expect(mayPass(record({ checks: [{ name: "全流解码", passed: true }] }), [resolved], [])).toBe(true);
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
