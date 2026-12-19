/**
 * The plan's P1 example batch, plus the atomicity and determinism properties
 * the engine has to hold.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseSnapshot, type Snapshot } from "@ave/project-model";
import { apply, type EditRequest } from "../src/index.js";

const baselineA = JSON.parse(
  readFileSync(new URL("../../../conformance/project/baseline-a.json", import.meta.url), "utf8"),
) as { snapshot: unknown };

/** The baseline A snapshot, with the placeholder digests replaced. */
function baseline(): Snapshot {
  const raw = JSON.parse(JSON.stringify(baselineA.snapshot)) as Record<string, any>;
  for (const asset of raw.assets) asset.sha256 = "a".repeat(64);
  raw.fonts = [{ id: "font", sha256: "b".repeat(64) }];
  return parseSnapshot(raw);
}

function request(operations: EditRequest["operations"], requestId = "edit-103"): EditRequest {
  return { requestId, baseRevision: "r12", expectedVersion: 17, operations };
}

describe("the plan's P1 example batch", () => {
  it("splits take-2 and moves the caption, keeping 125 frames", () => {
    const before = baseline();
    const result = apply(before, request([
      { op: "clip.split", clipId: "take-2", atSourcePts: 35 },
      { op: "caption.move", cueId: "line-8", frames: [68, 96] },
    ]));

    const clips = result.snapshot.sequence.tracks.flatMap(t => (t.kind === "linked-av" ? t.clips : []));
    // take-2 became source [10,35) and [35,85).
    const head = clips.find(c => c.sourcePts[0] === 10 && c.sourcePts[1] === 35);
    const tail = clips.find(c => c.sourcePts[0] === 35 && c.sourcePts[1] === 85);
    expect(head).toBeDefined();
    expect(tail).toBeDefined();
    // Total frames stay at 125.
    const end = clips.reduce((max, c) => Math.max(max, Number(c.frames[1])), 0);
    expect(end).toBe(125);

    // The caption moved to [68,96).
    const cue = result.snapshot.sequence.tracks.flatMap(t => (t.kind === "caption" ? t.cues : []))[0]!;
    expect(cue.frames).toEqual([68, 96]);

    // Both children record their parent.
    expect(head!.split?.parentId).toBe("take-2");
    expect(tail!.split?.parentId).toBe("take-2");
    expect(head!.split?.atSourcePts).toBe(35);
  });

  it("rejects the whole batch when a locked clip is scaled in the same batch", () => {
    const before = baseline();
    // take-1 carries lockTransform. Scaling it must reject the entire batch,
    // so the split and the caption move must not take effect either.
    // The rejection must come from the protection constraint, naming the
    // locked clip, not from a missing capability.
    let thrown: unknown;
    try {
      apply(before, request([
        { op: "clip.split", clipId: "take-2", atSourcePts: 35 },
        { op: "caption.move", cueId: "line-8", frames: [68, 96] },
        { op: "clip.transform", clipId: "take-1", scale: [2, 1] },
      ]));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: "INVALID_ARGUMENT" });
    expect((thrown as Error).message).toContain("lockTransform");
    expect((thrown as Error).message).toContain("take-1");

    // The input snapshot is untouched by a rejected batch.
    const clips = before.sequence.tracks.flatMap(t => (t.kind === "linked-av" ? t.clips : []));
    expect(clips).toHaveLength(2);
    const cue = before.sequence.tracks.flatMap(t => (t.kind === "caption" ? t.cues : []))[0]!;
    expect(cue.frames).toEqual([45, 60]);
  });

  it("never mutates the input snapshot", () => {
    const before = baseline();
    const frozen = JSON.stringify(before);
    apply(before, request([
      { op: "clip.split", clipId: "take-2", atSourcePts: 35 },
      { op: "caption.move", cueId: "line-8", frames: [68, 96] },
    ]));
    expect(JSON.stringify(before)).toBe(frozen);
  });
});

describe("determinism", () => {
  it("derives the same identifiers when the same request is replayed", () => {
    const before = baseline();
    const first = apply(before, request([{ op: "clip.split", clipId: "take-2", atSourcePts: 35 }]));
    const second = apply(before, request([{ op: "clip.split", clipId: "take-2", atSourcePts: 35 }]));
    expect(second.created).toEqual(first.created);
    expect(JSON.stringify(second.snapshot)).toBe(JSON.stringify(first.snapshot));
  });

  it("derives different identifiers for a different request", () => {
    const before = baseline();
    const first = apply(before, request([{ op: "clip.split", clipId: "take-2", atSourcePts: 35 }], "edit-103"));
    const second = apply(before, request([{ op: "clip.split", clipId: "take-2", atSourcePts: 35 }], "edit-104"));
    expect(second.created).not.toEqual(first.created);
  });

  it("uses an explicitly supplied identifier instead of deriving one", () => {
    const before = baseline();
    const result = apply(before, request([
      { op: "clip.split", clipId: "take-2", atSourcePts: 35, headClipId: "take-2a", tailClipId: "take-2b" },
    ]));
    expect(result.created).toEqual(["take-2a", "take-2b"]);
  });

  it("refuses an identifier that already exists", () => {
    const before = baseline();
    expect(() => apply(before, request([
      { op: "clip.split", clipId: "take-2", atSourcePts: 35, headClipId: "take-1", tailClipId: "take-2b" },
    ]))).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });
});

describe("atomicity", () => {
  it("a failing operation rejects the whole batch", () => {
    const before = baseline();
    expect(() => apply(before, request([
      { op: "caption.move", cueId: "line-8", frames: [68, 96] },
      // take-9 does not exist, so the second operation fails.
      { op: "clip.delete", clipId: "take-9" },
    ]))).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
    // The caption did not move.
    const cue = before.sequence.tracks.flatMap(t => (t.kind === "caption" ? t.cues : []))[0]!;
    expect(cue.frames).toEqual([45, 60]);
  });

  it("rejects an unknown operation rather than forwarding it", () => {
    const before = baseline();
    expect(() => apply(before, request([
      { op: "timeline.razor", clipId: "take-2", atFrame: 75 } as never,
    ]))).toThrowError(/未知操作默认拒绝/);
  });

  it("rejects a split point outside the clip", () => {
    const before = baseline();
    for (const at of [10, 85, 5, 200]) {
      expect(() => apply(before, request([{ op: "clip.split", clipId: "take-2", atSourcePts: at }])))
        .toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
    }
  });
});

describe("ripple delete and anchors", () => {
  it("moves later clips earlier and reports them as affected", () => {
    const before = baseline();
    const result = apply(before, request([
      { op: "clip.rippleDelete", clipId: "take-1", frames: [0, 10] },
    ]));
    const clips = result.snapshot.sequence.tracks.flatMap(t => (t.kind === "linked-av" ? t.clips : []));
    const take2 = clips.find(c => c.assetId === "B")!;
    // take-2 started at 50 and moved 10 frames earlier.
    expect(take2.frames[0]).toBe(40);
    // The anchor map records the move.
    const moved = result.anchorMap.find(a => a.id === take2.id);
    expect(moved?.before?.frames).toEqual([50, 125]);
    expect(moved?.after?.frames).toEqual([40, 115]);
    // An affected range covers both where an object was and where it is now:
    // take-2 left [50,125) and now sits at [40,115), so the merged range spans
    // the whole program. Reporting only the new position would hide the region
    // a reviewer has to re-check because something moved out of it.
    expect(result.affected).toHaveLength(1);
    expect(result.affected[0]!.start).toBe(0n);
    expect(result.affected[0]!.end).toBe(125n);
    // Both clips are reported as modified, including the one only the ripple moved.
    expect(result.diff.map(d => d.id).sort()).toEqual(["take-1", "take-2"]);
  });

  it("refuses a ripple that would break an output-position constraint", () => {
    const raw = JSON.parse(JSON.stringify(baselineA.snapshot)) as Record<string, any>;
    for (const asset of raw.assets) asset.sha256 = "a".repeat(64);
    raw.fonts = [{ id: "font", sha256: "b".repeat(64) }];
    raw.constraints.push({ id: "c-out", kind: "protectOutput", frames: [0, 125] });
    const before = parseSnapshot(raw);
    expect(() => apply(before, request([
      { op: "clip.rippleDelete", clipId: "take-1", frames: [0, 10] },
    ]))).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });

  it("P1-02 refuses same-length replacement of protected output frames", () => {
    const raw = structuredClone(baselineA.snapshot);
    for (const asset of raw.assets) asset.sha256 = "a".repeat(64);
    raw.fonts = [{ id: "font", sha256: "b".repeat(64) }];
    const before = parseSnapshot({
      ...raw, constraints: [{ id: "first-ten", kind: "protectOutput", frames: [0, 10] }],
    });
    expect(() => apply(before, request([
      { op: "clip.trim", clipId: "take-1", frames: [0, 50], sourcePts: [26, 76] },
      { op: "caption.move", cueId: "line-8", frames: [60, 70] },
    ]))).toThrow(/first-ten/);
    expect(apply(before, request([
      { op: "clip.trim", clipId: "take-2", frames: [50, 125], sourcePts: [11, 86] },
    ])).diff).toHaveLength(1);
  });

  it("a content constraint survives a ripple that moves the clip", () => {
    const raw = JSON.parse(JSON.stringify(baselineA.snapshot)) as Record<string, any>;
    for (const asset of raw.assets) asset.sha256 = "a".repeat(64);
    raw.fonts = [{ id: "font", sha256: "b".repeat(64) }];
    raw.constraints = [{ id: "c-content", kind: "protectContent", clipId: "take-2", sourcePts: [20, 40] }];
    const before = parseSnapshot(raw);
    const result = apply(before, request([
      { op: "clip.rippleDelete", clipId: "take-1", frames: [0, 10] },
    ]));
    // take-2 moved but still covers source [20,40), so the batch is accepted.
    const take2 = result.snapshot.sequence.tracks.flatMap(t => (t.kind === "linked-av" ? t.clips : []))
      .find(c => c.assetId === "B")!;
    expect(take2.frames[0]).toBe(40);
    expect(take2.sourcePts).toEqual([10, 85]);
  });

  it("refuses a ripple that removes a protected source range", () => {
    const raw = JSON.parse(JSON.stringify(baselineA.snapshot)) as Record<string, any>;
    for (const asset of raw.assets) asset.sha256 = "a".repeat(64);
    raw.fonts = [{ id: "font", sha256: "b".repeat(64) }];
    raw.constraints = [{ id: "c-content", kind: "protectContent", clipId: "take-2", sourcePts: [10, 30] }];
    const before = parseSnapshot(raw);
    // Removing the head of take-2 would cut into the protected source range.
    expect(() => apply(before, request([
      { op: "clip.rippleDelete", clipId: "take-2", frames: [50, 70] },
    ]))).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });
});

describe("capability boundaries", () => {
  it("applies a transform to an unlocked clip", () => {
    const before = baseline();
    // take-2 carries no lock, so scaling it is an ordinary edit.
    const result = apply(before, request([
      { op: "clip.transform", clipId: "take-2", scale: [2, 1] },
    ]));
    const take2 = result.snapshot.sequence.tracks.flatMap(t => (t.kind === "linked-av" ? t.clips : []))
      .find(c => c.id === "take-2")!;
    expect(take2.transform?.scale).toEqual([2, 1]);
    // The transform does not change the clip's time mapping.
    expect(take2.frames).toEqual([50, 125]);
    expect(take2.sourcePts).toEqual([10, 85]);
  });

  it("refuses a transform on a locked clip", () => {
    const before = baseline();
    expect(() => apply(before, request([
      { op: "clip.transform", clipId: "take-1", scale: [2, 1] },
    ]))).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });

  it("a ripple may move a locked clip, because the lock guards the transform", () => {
    const before = baseline();
    // take-1 is locked, but a ripple only changes where it sits, not how it is
    // drawn, so this batch is legal.
    const result = apply(before, request([
      { op: "clip.rippleDelete", clipId: "take-1", frames: [0, 10] },
    ]));
    const take1 = result.snapshot.sequence.tracks.flatMap(t => (t.kind === "linked-av" ? t.clips : []))
      .find(c => c.id === "take-1")!;
    expect(take1.frames).toEqual([0, 40]);
    expect(take1.transform).toBeUndefined();
  });

  it("applies clip audio gain and refuses negative gain", () => {
    const before = baseline();
    const after = apply(before, request([
      { op: "audio.gain", clipId: "take-2", gain: [1, 2] },
    ]));
    const take2 = after.snapshot.sequence.tracks
      .flatMap(t => (t.kind === "linked-av" ? t.clips : []))
      .find(c => c.id === "take-2")!;
    expect(take2.gain).toEqual([1, 2]);
    expect(() => apply(before, request([
      { op: "audio.gain", clipId: "take-2", gain: [-1, 2] },
    ]))).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });

  it("refuses to split a retimed clip", () => {
    const before = baseline();
    // take-2 has 75 source ticks; speed 3/1 consumes 75/3 = 25 frames exactly.
    const retimed = apply(before, request([
      { op: "clip.retime", clipId: "take-2", speed: [3, 1], frames: [50, 75] },
    ]));
    expect(() => apply(retimed.snapshot, request([
      { op: "clip.split", clipId: "take-2", atSourcePts: 35 },
    ]))).toThrowError(expect.objectContaining({ code: "CAPABILITY_UNAVAILABLE" }));
  });
});

describe("placing and deleting", () => {
  it("places a clip at the requested frame", () => {
    const before = baseline();
    const result = apply(before, request([
      { op: "clip.place", assetId: "A", sourcePts: [0, 25], atFrame: 125, clipId: "take-3" },
    ]));
    const placed = result.snapshot.sequence.tracks.flatMap(t => (t.kind === "linked-av" ? t.clips : []))
      .find(c => c.id === "take-3")!;
    expect(placed.frames).toEqual([125, 150]);
    expect(placed.sourcePts).toEqual([0, 25]);
  });

  it("refuses an overlapping placement on the same track", () => {
    const before = baseline();
    expect(() => apply(before, request([
      { op: "clip.place", assetId: "A", sourcePts: [0, 25], atFrame: 100, clipId: "take-3" },
    ]))).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });

  it("deletes a clip and reports it as removed", () => {
    const before = baseline();
    const result = apply(before, request([{ op: "clip.delete", clipId: "take-2" }]));
    expect(result.diff.some(d => d.type === "remove" && d.id === "take-2")).toBe(true);
    const clips = result.snapshot.sequence.tracks.flatMap(t => (t.kind === "linked-av" ? t.clips : []));
    expect(clips).toHaveLength(1);
  });

  it("refuses to delete a clip that a lock constraint names", () => {
    const before = baseline();
    expect(() => apply(before, request([{ op: "clip.delete", clipId: "take-1" }])))
      .toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });
});

describe("source time base operations", () => {
  function ntsc(): Snapshot {
    return parseSnapshot({
      format: "ave", schemaVersion: 1,
      assets: [{ id: "N", sha256: "a".repeat(64), videoTimeBase: [1, 30000], audioRate: 48000 }],
      fonts: [],
      sequence: {
        id: "seq-n", size: [1920, 1080], fps: [30000, 1001], audioRate: 48000,
        tracks: [{ id: "main", kind: "linked-av", clips: [] }],
      },
      constraints: [], annotations: [],
    });
  }

  it("places whole source ticks at the exact output frame count", () => {
    const result = apply(ntsc(), request([
      { op: "clip.place", assetId: "N", sourcePts: [0, 3003], atFrame: 0, clipId: "placed" },
    ]));
    const placed = result.snapshot.sequence.tracks[0]!;
    expect(placed.kind).toBe("linked-av");
    if (placed.kind !== "linked-av") return;
    expect(placed.clips[0]).toMatchObject({
      id: "placed", sourcePts: [0, 3003], frames: [0, 3],
    });
    expect(placed.clips[0]!.speed).toBeUndefined();
  });
});

describe("captions", () => {
  it("adds a caption with a derived identifier", () => {
    const before = baseline();
    const result = apply(before, request([
      { op: "caption.add", frames: [0, 20], text: "新字幕", fontId: "font" },
    ]));
    const cues = result.snapshot.sequence.tracks.flatMap(t => (t.kind === "caption" ? t.cues : []));
    expect(cues).toHaveLength(2);
    expect(result.created).toHaveLength(1);
  });

  it("refuses a caption that names a missing font", () => {
    const before = baseline();
    expect(() => apply(before, request([
      { op: "caption.add", frames: [0, 20], text: "新字幕", fontId: "font-missing" },
    ]))).toThrowError(expect.objectContaining({ code: "ASSET_NOT_FOUND" }));
  });

  it("edits caption text without moving it", () => {
    const before = baseline();
    const result = apply(before, request([
      { op: "caption.edit", cueId: "line-8", text: "改过的字幕" },
    ]));
    const cue = result.snapshot.sequence.tracks.flatMap(t => (t.kind === "caption" ? t.cues : []))[0]!;
    expect(cue.text).toBe("改过的字幕");
    expect(cue.frames).toEqual([45, 60]);
  });
});
