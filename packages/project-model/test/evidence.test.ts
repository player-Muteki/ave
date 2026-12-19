/**
 * P6 batches 6A and 6B: what a review looked at, and what that can prove.
 *
 * The plan names two things that must block a pass: claiming to have checked
 * continuous motion after looking only at representative frames, and clearing
 * a rejected problem because something else changed.
 */
import { describe, expect, it } from "vitest";
import { EvidenceSchema, supports, supportsFinding, isOpen, openFindings, type Claim, type Evidence, type Finding } from "../src/evidence.js";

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

  it("requires the claimed frame to be present in the still's observations", () => {
    const vague: Evidence = { id: "s-empty", kind: "still", frames: [49, 50], observed: [], revision: REVISION };
    expect(supports([vague], { kind: "frame", frame: 49 }, REVISION).satisfied).toBe(false);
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

  it("rejects observations outside the sequence's declared range", () => {
    const invalid = sequence("q-outside", 45, 50, [45, 46, 47, 48, 49, 50]);
    const check = supports([invalid], { kind: "motion", range: [45, 50] }, REVISION);
    expect(check.satisfied).toBe(false);
    expect(check.reason).toContain("声明范围");
  });

  it("rejects non-integer observations instead of counting them as frames", () => {
    const invalid = sequence("q-fraction", 45, 48, [45, 46.5, 47]);
    const check = supports([invalid], { kind: "motion", range: [45, 48] }, REVISION);
    expect(check.satisfied).toBe(false);
    expect(check.reason).toContain("声明范围");
  });

  it("reports every sequence that contributes to continuous coverage", () => {
    const first = sequence("q-first", 45, 50);
    const second = sequence("q-second", 50, 55);
    const check = supports([first, second], { kind: "motion", range: [45, 55] }, REVISION);
    expect(check.satisfied).toBe(true);
    expect(check.by).toBe("q-first");
    expect(check.byAll).toEqual(["q-first", "q-second"]);
  });

  it("proves a narrower range inside what it observed", () => {
    const check = supports([sequence("q1", 40, 60)], { kind: "motion", range: [45, 50] }, REVISION);
    expect(check.satisfied).toBe(true);
  });

  it("does not prove a range wider than what it observed", () => {
    const check = supports([sequence("q1", 45, 50)], { kind: "motion", range: [40, 57] }, REVISION);
    expect(check.satisfied).toBe(false);
  });

  it("a sequence that recorded a single frame is a still in disguise", () => {
    // One observed frame proves that frame and nothing about motion, whatever
    // the evidence is labeled. This closes the loophole where a caller labels
    // a single observed subject frame as a "sequence".
    const mislabeled: Evidence = { id: "q-single", kind: "sequence", frames: [23, 48], observed: [23], revision: REVISION };
    const check = supports([mislabeled], { kind: "motion", range: [23, 24] }, REVISION);
    expect(check.satisfied).toBe(false);
    expect(check.reason).toContain("代表帧");
  });

  it("single-frame sequences do not contribute to a multi-frame motion proof", () => {
    const single: Evidence = { id: "q-single", kind: "sequence", frames: [23, 48], observed: [23], revision: REVISION };
    const run = sequence("q-run", 24, 26, [24, 25]);
    // Frame 23 was only ever observed alone, so [23,26) is not continuously proven.
    const check = supports([single, run], { kind: "motion", range: [23, 26] }, REVISION);
    expect(check.satisfied).toBe(false);
    expect(check.reason).toContain("缺少");
    // But the genuinely observed run still proves its own range.
    expect(supports([single, run], { kind: "motion", range: [24, 26] }, REVISION).satisfied).toBe(true);
  });

  it("two single-frame sequences never combine into continuous proof", () => {
    const first: Evidence = { id: "q-a", kind: "sequence", frames: [45, 46], observed: [45], revision: REVISION };
    const second: Evidence = { id: "q-b", kind: "sequence", frames: [46, 47], observed: [46], revision: REVISION };
    const check = supports([first, second], { kind: "motion", range: [45, 47] }, REVISION);
    expect(check.satisfied).toBe(false);
    expect(check.reason).toContain("代表帧");
  });

  it("duplicate observations of one frame do not count as a run", () => {
    const duplicated: Evidence = { id: "q-dup", kind: "sequence", frames: [45, 47], observed: [45, 45], revision: REVISION };
    expect(supports([duplicated], { kind: "motion", range: [45, 46] }, REVISION).satisfied).toBe(false);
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

  it("requires an actual sample interval", () => {
    const missing: Evidence = { ...audio("a-missing", 0, 10), samples: undefined };
    const check = supports([missing], { kind: "audio", range: [2, 8] }, REVISION);
    expect(check.satisfied).toBe(false);
    expect(check.reason).toContain("采样");
  });

  it.each([
    ["reversed", ["48000", "0"]],
    ["empty", ["0", "0"]],
    ["non-integer", ["0", "1.5"]],
    ["negative", ["-1", "10"]],
  ])("rejects a %s sample interval", (_label, samples) => {
    const invalid: Evidence = { ...audio("a-invalid", 0, 10), samples: samples as [string, string] };
    const check = supports([invalid], { kind: "audio", range: [2, 8] }, REVISION);
    expect(check.satisfied).toBe(false);
    expect(check.reason).toContain("采样");
  });

  it("attributes audio proof to the evidence that actually covers the claim", () => {
    const partial = audio("a-partial", 0, 5);
    const covering = audio("a-covering", 0, 10);
    const check = supports([partial, covering], { kind: "audio", range: [2, 8] }, REVISION);
    expect(check.satisfied).toBe(true);
    expect(check.by).toBe("a-covering");
    expect(check.byAll).toEqual(["a-covering"]);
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
  const finding: Finding & { readonly claim: Claim } = {
    id: "f1", subject: "take-2", frames: [50, 60], revision: REVISION,
    text: "切点闪烁", evidence: ["q1"], resolved: false,
    claim: { kind: "motion", range: [50, 60] },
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

  it("a finding marked resolved on this revision stays open without supporting evidence", () => {
    const resolvedHere: Finding = { ...finding, resolved: true, resolvedBy: OTHER };
    expect(isOpen(resolvedHere, OTHER, [])).toBe(true);
  });

  it("does not close a motion finding with audio evidence", () => {
    const audioEvidence: Evidence = {
      id: "a1", kind: "audio", frames: [45, 65], observed: [], samples: ["0", "96000"],
      revision: OTHER, subject: "take-2",
    };
    expect(isOpen(finding, OTHER, [audioEvidence])).toBe(true);
  });

  it("closes a resolved finding only with evidence for its claim", () => {
    const resolvedHere: Finding = { ...finding, resolved: true, resolvedBy: OTHER };
    const again: Evidence = {
      id: "q5", kind: "sequence", frames: [45, 65], observed: Array.from({ length: 20 }, (_, i) => 45 + i),
      revision: OTHER, subject: "take-2",
    };
    expect(isOpen(resolvedHere, OTHER, [again])).toBe(false);
  });

  it("keeps legacy findings without a claim open even when evidence covers their range", () => {
    const { claim: _claim, ...withoutClaim } = finding;
    const again: Evidence = {
      id: "q5", kind: "sequence", frames: [45, 65], observed: Array.from({ length: 20 }, (_, i) => 45 + i),
      revision: OTHER, subject: "take-2",
    };
    expect(isOpen(withoutClaim, OTHER, [again])).toBe(true);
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

  it("a finding that needs relocation stays open regardless of evidence", () => {
    // The subject could not be followed across a revision, so no observation
    // may clear it; only an explicit re-binding by a reviewer can.
    const lost: Finding = { ...finding, needsRelocation: "片段 12 不再存在，失去对应关系" };
    const again: Evidence = {
      id: "q7", kind: "sequence", frames: [45, 65], observed: Array.from({ length: 20 }, (_, i) => 45 + i),
      revision: OTHER, subject: "take-2",
    };
    expect(isOpen(lost, OTHER, [again])).toBe(true);
    expect(isOpen(lost, OTHER, [])).toBe(true);
  });

  it("reports the relocation reason when evidence cannot resolve the finding", () => {
    const lost: Finding = { ...finding, needsRelocation: "源区间不再被覆盖" };
    const check = supportsFinding(lost, OTHER, []);
    expect(check.satisfied).toBe(false);
    expect(check.reason).toContain("需要重新定位");
    expect(check.reason).toContain("源区间");
  });
});

describe("artifact binding", () => {
  it("carries the rendered artifact hash on evidence", () => {
    const parsed = EvidenceSchema.parse({
      id: "s1", kind: "still", frames: [49, 50], observed: [49], revision: REVISION,
      artifact: "a".repeat(64),
    });
    expect(parsed.artifact).toBe("a".repeat(64));
  });

  it("rejects a malformed artifact hash instead of recording a vague binding", () => {
    expect(() => EvidenceSchema.parse({
      id: "s1", kind: "still", frames: [49, 50], observed: [49], revision: REVISION,
      artifact: "not-a-hash",
    })).toThrow();
  });

  it("keeps evidence without an artifact valid for legacy records", () => {
    const parsed = EvidenceSchema.parse({ id: "s1", kind: "still", frames: [49, 50], observed: [49], revision: REVISION });
    expect(parsed.artifact).toBeUndefined();
  });
});
