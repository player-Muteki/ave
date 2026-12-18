/**
 * P6 batches 6A and 6B: what a review looked at, and what that can prove.
 *
 * The plan names two things that must block a pass: claiming to have checked
 * continuous motion after looking only at representative frames, and clearing
 * a rejected problem because something else changed.
 */
import { describe, expect, it } from "vitest";
import { supports, isOpen, openFindings, type Evidence, type Finding } from "../src/evidence.js";

const REVISION = "r12";
const OTHER = "r13";

const still = (id: string, frame: number, revision = REVISION): Evidence => ({
  id, kind: "still", frames: [frame, frame + 1], observed: [frame], revision,
});

const sequence = (id: string, from: number, to: number, observed?: number[], revision = REVISION): Evidence => ({
  id, kind: "sequence", frames: [from, to],
  observed: observed ?? Array.from({ length: to - from }, (_, i) => from + i),
  revision,
});

const audio = (id: string, from: number, to: number, revision = REVISION): Evidence => ({
  id, kind: "audio", frames: [from, to], observed: [], samples: ["0", "48000"], revision,
});

describe("what a still can prove", () => {
  it("proves the frame it shows", () => {
    const check = supports([still("s1", 49)], { kind: "frame", frame: 49 }, REVISION);
    expect(check.satisfied).toBe(true);
    expect(check.by).toBe("s1");
  });

  it("proves nothing about a frame it does not show", () => {
    const check = supports([still("s1", 49)], { kind: "frame", frame: 50 }, REVISION);
    expect(check.satisfied).toBe(false);
    expect(check.reason).toContain("第 50 帧");
  });

  it("cannot prove motion, however many stills there are", () => {
    // Twelve representative frames across a transition still prove nothing
    // about whether it flickers.
    const stills = Array.from({ length: 12 }, (_, i) => still(`s${i}`, 45 + i));
    const check = supports(stills, { kind: "motion", range: [45, 57] }, REVISION);
    expect(check.satisfied).toBe(false);
    expect(check.reason).toContain("代表帧");
    expect(check.reason).toContain("不能证明");
  });

  it("cannot prove audio", () => {
    const check = supports([still("s1", 0)], { kind: "audio", range: [0, 10] }, REVISION);
    expect(check.satisfied).toBe(false);
    expect(check.reason).toContain("音频证据");
  });
});

describe("what a sequence can prove", () => {
  it("proves motion when it covers every frame", () => {
    const check = supports([sequence("q1", 45, 57)], { kind: "motion", range: [45, 57] }, REVISION);
    expect(check.satisfied).toBe(true);
  });

  it("does not prove a range it has a hole in", () => {
    // A sequence that skipped a frame proves the frames it has and nothing
    // about the one it skipped.
    const gapped = sequence("q1", 45, 57, [45, 46, 47, 49, 50]);
    const check = supports([gapped], { kind: "motion", range: [45, 51] }, REVISION);
    expect(check.satisfied).toBe(false);
    expect(check.reason).toContain("缺少");
    expect(check.reason).toContain("48");
  });

  it("refuses a sequence that does not record what it observed", () => {
    const vague: Evidence = { id: "q1", kind: "sequence", frames: [45, 57], observed: [], revision: REVISION };
    const check = supports([vague], { kind: "motion", range: [45, 57] }, REVISION);
    expect(check.satisfied).toBe(false);
    expect(check.reason).toContain("没有记录实际观察的帧");
  });

  it("proves a narrower range inside what it observed", () => {
    const check = supports([sequence("q1", 40, 60)], { kind: "motion", range: [45, 50] }, REVISION);
    expect(check.satisfied).toBe(true);
  });

  it("does not prove a range wider than what it observed", () => {
    const check = supports([sequence("q1", 45, 50)], { kind: "motion", range: [40, 57] }, REVISION);
    expect(check.satisfied).toBe(false);
  });
});

describe("what audio evidence can prove", () => {
  it("proves audio when it covers the range", () => {
    const check = supports([audio("a1", 0, 10)], { kind: "audio", range: [2, 8] }, REVISION);
    expect(check.satisfied).toBe(true);
  });

  it("does not prove audio it only partly covers", () => {
    const check = supports([audio("a1", 0, 5)], { kind: "audio", range: [2, 8] }, REVISION);
    expect(check.satisfied).toBe(false);
    expect(check.reason).toContain("没有覆盖整个");
  });
});

describe("evidence from another revision", () => {
  it("proves nothing about the current revision", () => {
    const check = supports([sequence("q1", 45, 57, undefined, OTHER)], { kind: "motion", range: [45, 57] }, REVISION);
    expect(check.satisfied).toBe(false);
    expect(check.reason).toContain("没有针对修订");
  });

  it("a still from another revision does not prove a frame now", () => {
    const check = supports([still("s1", 49, OTHER)], { kind: "frame", frame: 49 }, REVISION);
    expect(check.satisfied).toBe(false);
  });
});

describe("a rejected problem stays open", () => {
  const finding: Finding = {
    id: "f1", subject: "take-2", frames: [50, 60], revision: REVISION,
    text: "切点闪烁", evidence: ["q1"], resolved: false,
  };

  it("stays open with no evidence at all", () => {
    expect(isOpen(finding, OTHER, [])).toBe(true);
  });

  it("stays open when something else was looked at", () => {
    // A change to another clip does not clear a problem about this one.
    const elsewhere: Evidence = {
      id: "q2", kind: "sequence", frames: [0, 40], observed: [0, 10, 20, 30, 39],
      revision: OTHER, subject: "take-1",
    };
    expect(isOpen(finding, OTHER, [elsewhere])).toBe(true);
  });

  it("stays open when evidence from an older revision is offered", () => {
    const stale = sequence("q3", 50, 60, undefined, REVISION);
    expect(isOpen(finding, OTHER, [stale])).toBe(true);
  });

  it("stays open when the object was looked at outside the problem's range", () => {
    const outside: Evidence = {
      id: "q4", kind: "sequence", frames: [60, 80], observed: [60, 70, 79],
      revision: OTHER, subject: "take-2",
    };
    expect(isOpen(finding, OTHER, [outside])).toBe(true);
  });

  it("closes only when the object was looked at again over the problem's range", () => {
    const again: Evidence = {
      id: "q5", kind: "sequence", frames: [45, 65], observed: Array.from({ length: 20 }, (_, i) => 45 + i),
      revision: OTHER, subject: "take-2",
    };
    expect(isOpen(finding, OTHER, [again])).toBe(false);
  });

  it("a finding marked resolved on another revision is still open", () => {
    const resolvedElsewhere: Finding = { ...finding, resolved: true, resolvedBy: REVISION };
    expect(isOpen(resolvedElsewhere, OTHER, [])).toBe(true);
  });

  it("a finding marked resolved on this revision is closed", () => {
    const resolvedHere: Finding = { ...finding, resolved: true, resolvedBy: OTHER };
    expect(isOpen(resolvedHere, OTHER, [])).toBe(false);
  });

  it("reports every finding still open", () => {
    const second: Finding = { ...finding, id: "f2", subject: "take-1", frames: [0, 10] };
    const open = openFindings([finding, second], OTHER, []);
    expect(open.map(item => item.id)).toEqual(["f1", "f2"]);
  });

  it("evidence without a subject cannot clear a finding about one", () => {
    // An observation that does not say what it is about cannot clear a
    // problem about a specific object: it might have looked somewhere else.
    const unspecific = sequence("q6", 45, 65, undefined, OTHER);
    expect(isOpen(finding, OTHER, [unspecific])).toBe(true);
  });
});
