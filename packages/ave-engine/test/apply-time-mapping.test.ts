import { describe, expect, it } from "vitest";
import { parseSnapshot, type Snapshot } from "@ave/project-model";
import { apply, type EditRequest } from "../src/index.js";

function request(operations: EditRequest["operations"]): EditRequest {
  return { requestId: "edit-ntsc", baseRevision: "r1", expectedVersion: 1, operations };
}

function snapshot(options: {
  sourcePts: [number, number];
  frames: [number, number];
  videoTimeBase?: [number, number];
  gain?: [number, number];
  transform?: { opacity: [number, number] };
}): Snapshot {
  return parseSnapshot({
    format: "ave",
    schemaVersion: 1,
    assets: [{
      id: "N",
      sha256: "a".repeat(64),
      videoTimeBase: options.videoTimeBase ?? [1, 30000],
      audioRate: 48000,
    }],
    fonts: [],
    sequence: {
      id: "seq-n",
      size: [1920, 1080],
      fps: [30000, 1001],
      audioRate: 48000,
      tracks: [{
        id: "main",
        kind: "linked-av",
        clips: [{
          id: "n",
          assetId: "N",
          sourcePts: options.sourcePts,
          frames: options.frames,
          ...(options.gain ? { gain: options.gain } : {}),
          ...(options.transform ? { transform: options.transform } : {}),
        }],
      }],
    },
    constraints: [],
    annotations: [],
  });
}

function ntsc(): Snapshot {
  // 30000/1001 fps and a 1/30000 s time base mean exactly 1001 source
  // ticks per output frame at the user's normal speed.
  return snapshot({ sourcePts: [0, 3003], frames: [0, 3] });
}

function fractionalStep(): Snapshot {
  // One output frame is 1001/30 source ticks. The whole 30-frame clip is
  // valid, but a one-frame edit has no exact integer source boundary.
  return snapshot({ sourcePts: [0, 1001], frames: [0, 30], videoTimeBase: [1, 1000] });
}

function withFollowing(frames: [string, string]): Snapshot {
  const base = ntsc();
  const track = base.sequence.tracks[0]!;
  if (track.kind !== "linked-av") throw new Error("expected a linked-av track");
  return parseSnapshot({
    ...base,
    sequence: {
      ...base.sequence,
      tracks: [{
        ...track,
        clips: [...track.clips, { id: "following", assetId: "N", sourcePts: [0, 1001], frames }],
      }],
    },
  });
}

function clips(snapshot: Snapshot) {
  return snapshot.sequence.tracks.flatMap(track => track.kind === "linked-av" ? track.clips : []);
}

function intervals(snapshot: Snapshot) {
  return clips(snapshot).map(clip => ({
    id: clip.id,
    sourcePts: clip.sourcePts,
    frames: clip.frames,
  }));
}

describe("time-base-aware clip edits", () => {
  it("splits at an exact output frame and preserves clip metadata", () => {
    const before = snapshot({
      sourcePts: [0, 3003], frames: [0, 3], gain: [1, 2], transform: { opacity: [1, 2] },
    });
    const original = structuredClone(before);
    const result = apply(before, request([{
      op: "clip.split",
      clipId: "n",
      atSourcePts: 1001,
      headClipId: "head",
      tailClipId: "tail",
    }]));

    expect(intervals(result.snapshot)).toEqual([
      { id: "head", sourcePts: [0, 1001], frames: [0, 1] },
      { id: "tail", sourcePts: [1001, 3003], frames: [1, 3] },
    ]);
    for (const clip of clips(result.snapshot)) {
      expect(clip).toMatchObject({ gain: [1, 2], transform: { opacity: [1, 2] } });
    }
    expect(before).toEqual(original);
  });

  it("ripples an exact NTSC source interval out of the middle and records the new tail", () => {
    const result = apply(ntsc(), request([{
      op: "clip.rippleDelete",
      clipId: "n",
      frames: [1, 2],
    }]));

    const remaining = clips(result.snapshot);
    expect(remaining).toHaveLength(2);
    expect(remaining[0]).toMatchObject({ id: "n", sourcePts: [0, 1001], frames: [0, 1] });
    expect(remaining[1]).toMatchObject({ sourcePts: [2002, 3003], frames: [1, 2] });
    expect(remaining[1]!.id).not.toBe("n");
    expect(result.created).toEqual([remaining[1]!.id]);
  });

  it("handles head, tail and whole NTSC ripple deletes", () => {
    const cases: { frames: [number, number]; expected: unknown }[] = [
      {
        frames: [0, 1],
        expected: [{ id: "n", sourcePts: [1001, 3003], frames: [0, 2] }],
      },
      {
        frames: [2, 3],
        expected: [{ id: "n", sourcePts: [0, 2002], frames: [0, 2] }],
      },
      { frames: [0, 3], expected: [] },
    ];
    for (const item of cases) {
      const result = apply(ntsc(), request([{
        op: "clip.rippleDelete", clipId: "n", frames: item.frames,
      }]));
      expect(intervals(result.snapshot)).toEqual(item.expected);
    }
  });

  it("uses absolute output positions when a clip starts after frame zero", () => {
    const before = snapshot({ sourcePts: [0, 3003], frames: [10, 13] });
    const split = apply(before, request([{
      op: "clip.split", clipId: "n", atSourcePts: 1001, headClipId: "head", tailClipId: "tail",
    }]));
    expect(intervals(split.snapshot).map(clip => clip.frames)).toEqual([[10, 11], [11, 13]]);

    const rippled = apply(before, request([{
      op: "clip.rippleDelete", clipId: "n", frames: [11, 12],
    }]));
    expect(intervals(rippled.snapshot)).toEqual([
      { id: "n", sourcePts: [0, 1001], frames: [10, 11] },
      { id: intervals(rippled.snapshot)[1]!.id, sourcePts: [2002, 3003], frames: [11, 12] },
    ]);
  });

  it("allows whole ripple deletion of split-derived clips", () => {
    const cases: { clipId: string; frames: [number, number]; expected: unknown }[] = [
      {
        clipId: "head",
        frames: [0, 1],
        expected: [{ id: "tail", sourcePts: [1001, 3003], frames: [0, 2] }],
      },
      {
        clipId: "tail",
        frames: [1, 3],
        expected: [{ id: "head", sourcePts: [0, 1001], frames: [0, 1] }],
      },
    ];
    for (const item of cases) {
      const split = apply(ntsc(), request([{
        op: "clip.split", clipId: "n", atSourcePts: 1001, headClipId: "head", tailClipId: "tail",
      }]));
      const result = apply(split.snapshot, request([{
        op: "clip.rippleDelete", clipId: item.clipId, frames: item.frames,
      }]));
      expect(intervals(result.snapshot)).toEqual(item.expected);
    }
  });

  it("re-splits derived clips with immediate lineage and preserved metadata", () => {
    const before = snapshot({
      sourcePts: [0, 3003], frames: [0, 3], gain: [1, 2], transform: { opacity: [1, 2] },
    });
    const first = apply(before, request([{
      op: "clip.split", clipId: "n", atSourcePts: 1001, headClipId: "head", tailClipId: "tail",
    }]));
    const second = apply(first.snapshot, request([{
      op: "clip.split",
      clipId: "tail",
      atSourcePts: 2002,
      headClipId: "tail-head",
      tailClipId: "tail-tail",
    }]));

    expect(intervals(second.snapshot)).toEqual([
      { id: "head", sourcePts: [0, 1001], frames: [0, 1] },
      { id: "tail-head", sourcePts: [1001, 2002], frames: [1, 2] },
      { id: "tail-tail", sourcePts: [2002, 3003], frames: [2, 3] },
    ]);
    for (const clip of clips(second.snapshot)) {
      expect(clip).toMatchObject({ gain: [1, 2], transform: { opacity: [1, 2] } });
    }
    for (const clip of clips(second.snapshot).filter(item => item.id.startsWith("tail-"))) {
      expect(clip.split).toMatchObject({
        parentId: "tail",
        parentSourcePts: [1001, 3003],
        parentFrames: [1, 3],
        atSourcePts: 2002,
      });
    }
  });

  it("refuses a split between output frames before constructing children", () => {
    const before = fractionalStep();
    const original = structuredClone(before);
    expect(() => apply(before, request([{
      op: "clip.split",
      clipId: "n",
      atSourcePts: 1,
    }]))).toThrowError(expect.objectContaining({
      code: "CAPABILITY_UNAVAILABLE",
      message: expect.stringContaining("不能静默取整"),
    }));
    expect(before).toEqual(original);
  });

  it("refuses a ripple whose source boundary is fractional without changing the input", () => {
    const before = fractionalStep();
    const original = structuredClone(before);
    expect(() => apply(before, request([{
      op: "clip.rippleDelete",
      clipId: "n",
      frames: [1, 2],
    }]))).toThrowError(expect.objectContaining({
      code: "CAPABILITY_UNAVAILABLE",
      message: expect.stringContaining("不能静默取整"),
    }));
    expect(before).toEqual(original);
  });

  it("rejects reversed exact-string intervals by numeric value", () => {
    const before = snapshot({ sourcePts: [0, 20020], frames: [0, 20] });
    const original = structuredClone(before);
    expect(() => apply(before, request([{
      op: "clip.rippleDelete",
      clipId: "n",
      frames: ["10", "2"],
    }]))).toThrowError(/必须是非空的左闭右开区间/);
    expect(before).toEqual(original);
  });

  it("refuses a partial ripple of split-derived lineage before final validation", () => {
    const split = apply(ntsc(), request([{
      op: "clip.split", clipId: "n", atSourcePts: 1001, headClipId: "head", tailClipId: "tail",
    }]));
    const before = split.snapshot;
    const original = structuredClone(before);
    expect(() => apply(before, request([{
      op: "clip.rippleDelete",
      clipId: "tail",
      frames: [1, 2],
    }]))).toThrowError(expect.objectContaining({
      code: "CAPABILITY_UNAVAILABLE",
      message: expect.stringContaining("血缘"),
    }));
    expect(before).toEqual(original);
  });

  it("keeps exact-string frame positions when ripple moves a following clip", () => {
    const start = BigInt(Number.MAX_SAFE_INTEGER) + 10n;
    const before = withFollowing([start.toString(), (start + 1n).toString()]);
    const result = apply(before, request([{
      op: "clip.rippleDelete",
      clipId: "n",
      frames: [0, 3],
    }]));
    expect(clips(result.snapshot).find(clip => clip.id === "following")?.frames).toEqual([
      (start - 3n).toString(),
      (start - 2n).toString(),
    ]);
  });

  it("keeps explicit speed and reverse ripple refusals early", () => {
    for (const mapping of [{ speed: [1, 1] as [number, number] }, { reverse: true }]) {
      const mapped = apply(ntsc(), request([{
        op: "clip.retime", clipId: "n", frames: [0, 3], ...mapping,
      }]));
      expect(() => apply(mapped.snapshot, request([{
        op: "clip.rippleDelete", clipId: "n", frames: [1, 2],
      }]))).toThrowError(expect.objectContaining({ code: "CAPABILITY_UNAVAILABLE" }));
    }
  });
});
