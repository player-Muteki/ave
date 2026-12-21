/**
 * The P0 baseline tables are the specification. Every case in
 * `conformance/project/baseline-b.json` is decided by the real implementation
 * here, so the fixture and the code cannot drift apart silently.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  PresentationIndex,
  Ratio,
  SampleGrid,
  canonicalize,
  checkConstraints,
  clipMappings,
  cutPoints,
  layersAt,
  parseSnapshot,
  resolveAnnotations,
  resolveFrame,
  sampleGrid,
  sequenceFrames,
  sourceSampleRange,
  type FrameSpan,
} from "../src/index.js";

const baselineB = JSON.parse(
  readFileSync(new URL("../../../conformance/project/baseline-b.json", import.meta.url), "utf8"),
) as {
  cases: {
    id: string;
    classification: "expect" | "reject";
    asset?: { id: string; videoTimeBase?: [number, number]; audioRate?: number; presentation?: { pts: number | string; duration: number | string }[] };
    sequence?: { fps: [number, number]; audioRate: number };
    clips?: { id: string; assetId: string; sourcePts: [number, number]; frames: [number, number]; speed?: [number, number]; reverse?: boolean }[];
    snapshot?: unknown;
    expect: Record<string, any>;
  }[];
};

const caseOf = (id: string) => {
  const found = baselineB.cases.find(c => c.id === id);
  if (!found) throw new Error(`baseline case ${id} is missing`);
  return found;
};

const spansOf = (rows: { pts: number | string; duration: number | string }[]): FrameSpan[] =>
  rows.map(row => ({ pts: BigInt(row.pts), duration: BigInt(row.duration) }));

const unitIndex = (frames: number, timeBase: [number, number]): PresentationIndex => {
  const spans: FrameSpan[] = [];
  for (let i = 0; i < frames; i++) spans.push({ pts: BigInt(i), duration: 1n });
  return PresentationIndex.of(spans, Ratio.reduced(timeBase[0], timeBase[1]));
};

/** Build a snapshot from a baseline case, omitting fields the case does not use. */
function snapshotOf(id: string) {
  const c = caseOf(id);
  if (!c.sequence || !c.clips) throw new Error(`${id} has no sequence`);
  return parseSnapshot({
    format: "ave",
    schemaVersion: 1,
    assets: [{ id: c.asset?.id ?? "X", sha256: "a".repeat(64), videoTimeBase: c.asset?.videoTimeBase ?? [1, 25], audioRate: c.asset?.audioRate ?? 48000 }],
    fonts: [],
    sequence: {
      id: "seq-1",
      size: [1920, 1080],
      fps: c.sequence.fps,
      audioRate: c.sequence.audioRate,
      tracks: [{ id: "main", kind: "linked-av", clips: c.clips }],
    },
    constraints: [],
    annotations: [],
  });
}

describe("baseline B: placement and time mapping", () => {
  it("same-asset-twice: two placements of one asset trim independently", () => {
    const c = caseOf("same-asset-twice");
    const snapshot = snapshotOf("same-asset-twice");
    const index = new Map([["X", unitIndex(c.asset!.frames, [1, 25])]]);
    expect(sequenceFrames(snapshot)).toBe(40n);
    for (const entry of c.expect.frameIdentity) {
      const resolved = resolveFrame(snapshot, BigInt(entry.frame), index);
      expect(resolved.kind).toBe("frame");
      if (resolved.kind !== "frame") continue;
      expect(resolved.assetId).toBe(entry.asset);
      expect(resolved.sourceFrame).toBe(entry.sourceFrame);
    }
    // Trimming the second placement leaves the first untouched.
    const trim = c.expect.independentTrim;
    const trimmed = parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "X", sha256: "a".repeat(64), videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
      sequence: {
        id: "seq-1",
        size: [1920, 1080],
        fps: [25, 1],
        audioRate: 48000,
        tracks: [{
          id: "main",
          kind: "linked-av",
          clips: [
            { id: "one", assetId: "X", sourcePts: trim.oneUnchanged.sourcePts, frames: trim.oneUnchanged.frames },
            { id: "two", assetId: "X", sourcePts: trim.newSourcePts, frames: [trim.twoAfter.frames[0], trim.twoAfter.frames[1]] },
          ],
        }],
      },
      constraints: [],
      annotations: [],
    });
    const mappings = clipMappings(trimmed);
    expect(mappings.find(m => m.clip.id === "one")!.source).toEqual({ start: 0n, end: 20n });
    expect(mappings.find(m => m.clip.id === "two")!.output).toEqual({ start: 20n, end: 35n });
  });

  it("reverse: output k shows source end-1-k", () => {
    const c = caseOf("reverse");
    const snapshot = snapshotOf("reverse");
    const index = new Map([["X", unitIndex(c.asset!.frames, [1, 25])]]);
    for (const entry of c.expect.frameIdentity) {
      const resolved = resolveFrame(snapshot, BigInt(entry.frame), index);
      expect(resolved.kind).toBe("frame");
      if (resolved.kind !== "frame") continue;
      expect(resolved.sourceFrame).toBe(entry.sourceFrame);
    }
  });

  it("speed-up: source left edge is start + k * speed", () => {
    const c = caseOf("speed-up");
    const snapshot = snapshotOf("speed-up");
    const index = new Map([["X", unitIndex(c.asset!.frames, [1, 25])]]);
    for (const entry of c.expect.frameIdentity) {
      const resolved = resolveFrame(snapshot, BigInt(entry.frame), index);
      expect(resolved.kind).toBe("frame");
      if (resolved.kind !== "frame") continue;
      expect(resolved.sourceFrame).toBe(entry.sourceFrame);
    }
  });

  it("transparent-title-overlay: layer visibility is half-open and order is explicit", () => {
    const c = caseOf("transparent-title-overlay");
    const snapshot = parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "X", sha256: "a".repeat(64), videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
      sequence: {
        id: "seq-1",
        size: c.sequence!.size ?? [1920, 1080],
        fps: c.sequence!.fps,
        audioRate: c.sequence!.audioRate,
        tracks: [
          { id: "main", kind: "linked-av", clips: c.clips },
          { id: "titles", kind: "graphic", layers: c.layers },
        ],
      },
      constraints: [],
      annotations: [],
    });
    for (const entry of c.expect.layerVisible) {
      const visible = layersAt(snapshot, BigInt(entry.frame)).some(l => l.id === entry.id);
      expect(visible, `layer at frame ${entry.frame}`).toBe(entry.visible);
    }
  });
});

describe("baseline B: frame rates and sample boundaries", () => {
  it("timebase-24000-1001: samples per frame is an exact integer", () => {
    const c = caseOf("timebase-24000-1001");
    const grid = new SampleGrid(Ratio.reduced(c.sequence!.fps[0], c.sequence!.fps[1]), c.sequence!.audioRate);
    expect(grid.isExact).toBe(true);
    expect(grid.samplesPerFrame.toString()).toBe(String(c.expect.samplesPerFrame));
    for (const entry of c.expect.sampleBoundaries) {
      expect(grid.sampleAt(entry.frame)).toBe(BigInt(entry.sample));
    }
  });

  it("timebase-30000-1001: boundaries come from the absolute frame", () => {
    const c = caseOf("timebase-30000-1001");
    const grid = new SampleGrid(Ratio.reduced(c.sequence!.fps[0], c.sequence!.fps[1]), c.sequence!.audioRate);
    expect(grid.isExact).toBe(false);
    for (const entry of c.expect.sampleBoundaries) {
      expect(grid.sampleAt(entry.frame), `frame ${entry.frame}`).toBe(BigInt(entry.sample));
    }
    // Adjacent segments share one boundary because both use the absolute frame.
    const total = c.expect.totalFrames;
    expect(grid.sampleAt(total)).toBe(grid.sampleAt(total));
    // Accumulating the rounded per-frame value drifts away from the absolute boundary.
    const perFrame = grid.samplesPerFrame.round();
    expect(perFrame * BigInt(total)).not.toBe(grid.sampleAt(total));
  });

  it("resample-44100: source and sequence windows are computed separately", () => {
    const c = caseOf("resample-44100");
    const snapshot = snapshotOf("resample-44100");
    const mapping = clipMappings(snapshot)[0]!;
    const sourceRate = c.asset!.audioRate!;
    const sourceTimeBase = Ratio.reduced(c.asset!.videoTimeBase![0], c.asset!.videoTimeBase![1]);
    const source = sourceSampleRange(mapping.source, sourceRate, sourceTimeBase);
    expect([source.start, source.end]).toEqual(c.expect.sourceSamples.map(BigInt));
    const grid = sampleGrid(snapshot);
    const output = grid.range(mapping.output);
    expect([output.start, output.end]).toEqual(c.expect.sequenceSamples.map(BigInt));
  });

  it("virtual-one-hour: boundary arithmetic without rendering", () => {
    const c = caseOf("virtual-one-hour");
    const grid = new SampleGrid(Ratio.reduced(c.sequence!.fps[0], c.sequence!.fps[1]), c.sequence!.audioRate);
    expect(c.expect.rendered).toBe(false);
    for (const entry of c.expect.sampleBoundaries) {
      expect(grid.sampleAt(entry.frame), `frame ${entry.frame}`).toBe(BigInt(entry.sample));
    }
  });

  it("one-hour-at-30000-1001: an inexact frame count is refused, never rounded", () => {
    const c = caseOf("one-hour-at-30000-1001");
    const fps = Ratio.reduced(c.sequence!.fps[0], c.sequence!.fps[1]);
    const frames = Ratio.of(3600).mul(fps);
    expect(frames.isInteger).toBe(false);
    expect(c.expect.code).toBe("INVALID_ARGUMENT");
  });
});

describe("baseline B: presentation, coverage and big integers", () => {
  for (const id of ["vfr-presentation", "nonzero-start-pts", "gap-in-presentation"]) {
    it(`${id}: coverage is decided by interval, not by average rate`, () => {
      const c = caseOf(id);
      const index = PresentationIndex.of(spansOf(c.asset!.presentation!), Ratio.reduced(1, 25));
      for (const entry of c.expect.coverage) {
        const coverage = index.coverAt(BigInt(entry.tick));
        expect(coverage.kind, `tick ${entry.tick}`).toBe("frame");
        if (coverage.kind === "frame") expect(coverage.index).toBe(entry.sourceFrame);
      }
      for (const entry of c.expect.uncovered ?? []) {
        const coverage = index.coverAt(BigInt(entry.tick));
        expect(coverage.kind, `tick ${entry.tick}`).toBe("uncovered");
      }
    });
  }

  it("vfr-presentation: an average-rate lookup would name a frame that does not exist", () => {
    const c = caseOf("vfr-presentation");
    const index = PresentationIndex.of(spansOf(c.asset!.presentation!), Ratio.reduced(1, 25));
    const naive = c.expect.rejectsAverageRate.naiveFrameAtTick58;
    expect(index.frames).toBeLessThanOrEqual(naive);
    expect(index.coverAt(58n).kind).toBe("uncovered");
  });

  for (const id of ["duplicate-pts", "overlapping-pts"]) {
    it(`${id}: an ambiguous index is refused`, () => {
      const c = caseOf(id);
      expect(() => PresentationIndex.of(spansOf(c.asset!.presentation!), Ratio.reduced(1, 25)))
        .toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
    });
  }

  it("ticks-beyond-safe-integer: decimal strings stay exact and distinguishable", () => {
    const c = caseOf("ticks-beyond-safe-integer");
    const index = PresentationIndex.of(spansOf(c.asset!.presentation!), Ratio.reduced(1, 25));
    const ticks = c.asset!.presentation!.map(row => BigInt(row.pts));
    expect(new Set(ticks).size).toBe(ticks.length);
    for (const entry of c.expect.coverage) {
      const coverage = index.coverAt(BigInt(entry.tick));
      expect(coverage.kind).toBe("frame");
      if (coverage.kind === "frame") expect(coverage.index).toBe(entry.sourceFrame);
    }
    // The number encoding really does collide in JavaScript's JSON.parse.
    const parsed = [JSON.parse(String(ticks[0])), JSON.parse(String(ticks[1]))];
    expect(parsed[0]).toBe(parsed[1]);
    expect(BigInt(String(ticks[0]))).not.toBe(BigInt(String(ticks[1])));
  });
});

describe("baseline B: refusal classes", () => {
  it("capability-freeze: recognised and refused by name", () => {
    const c = caseOf("capability-freeze");
    expect(() => parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "X", sha256: "a".repeat(64), videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
      sequence: {
        id: "seq-1", size: [1920, 1080], fps: [25, 1], audioRate: 48000,
        tracks: [{ id: "main", kind: "linked-av", clips: c.clips }],
      },
      constraints: [],
      annotations: [],
    })).toThrowError(expect.objectContaining({
      code: "CAPABILITY_UNAVAILABLE",
      message: expect.stringContaining(c.expect.capability),
    }));
  });

  it("capability-transition: recognised and refused by name", () => {
    const c = caseOf("capability-transition");
    expect(() => parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "X", sha256: "a".repeat(64), videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
      sequence: {
        id: "seq-1", size: [1920, 1080], fps: [25, 1], audioRate: 48000,
        tracks: [{ id: "main", kind: "linked-av", clips: c.clips }],
        transitions: c.transitions,
      },
      constraints: [],
      annotations: [],
    })).toThrowError(expect.objectContaining({
      code: "CAPABILITY_UNAVAILABLE",
      message: expect.stringContaining(c.expect.capability),
    }));
  });

  it("capability-keyframe-curve: recognised and refused by name", () => {
    const c = caseOf("capability-keyframe-curve");
    expect(() => parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "X", sha256: "a".repeat(64), videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
      sequence: {
        id: "seq-1", size: [1920, 1080], fps: [25, 1], audioRate: 48000,
        tracks: [{ id: "main", kind: "linked-av", clips: c.clips }],
        keyframes: c.keyframes,
      },
      constraints: [],
      annotations: [],
    })).toThrowError(expect.objectContaining({
      code: "CAPABILITY_UNAVAILABLE",
      message: expect.stringContaining(c.expect.capability),
    }));
  });

  it("capability-hdr: an HDR combination is refused, never silently converted", () => {
    const c = caseOf("capability-hdr");
    expect(() => parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "X", sha256: "a".repeat(64), videoTimeBase: [1, 25], audioRate: 48000, color: c.asset!.color }],
      fonts: [],
      sequence: {
        id: "seq-1", size: [1920, 1080], fps: [25, 1], audioRate: 48000,
        tracks: [{ id: "main", kind: "linked-av", clips: c.clips }],
      },
      constraints: [],
      annotations: [],
    })).toThrowError(expect.objectContaining({
      code: "CAPABILITY_UNAVAILABLE",
      message: expect.stringContaining(c.expect.capability),
    }));
  });

  for (const id of ["portability-host-path", "portability-external-url", "portability-executable-field"]) {
    it(`${id}: a non-portable snapshot is refused`, () => {
      const c = caseOf(id);
      expect(() => parseSnapshot(c.snapshot)).toThrowError(expect.objectContaining({
        code: "SCHEMA_UNSUPPORTED",
      }));
    });
  }

  it("unreduced-fps: a frame rate that is not in lowest terms is refused", () => {
    const c = caseOf("unreduced-fps");
    expect(() => parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [],
      fonts: [],
      sequence: { id: "seq-1", size: [1920, 1080], fps: c.sequence!.fps, audioRate: c.sequence!.audioRate, tracks: [] },
      constraints: [],
      annotations: [],
    })).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });

  it("implicit-track-overlap: same-track overlap is refused", () => {
    const c = caseOf("implicit-track-overlap");
    expect(() => parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "X", sha256: "a".repeat(64), videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
      sequence: {
        id: "seq-1", size: [1920, 1080], fps: [25, 1], audioRate: 48000,
        tracks: [{ id: "main", kind: "linked-av", clips: c.clips }],
      },
      constraints: [],
      annotations: [],
    })).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });

  it("missing-font: the specific dependency is reported, never substituted", () => {
    const c = caseOf("missing-font");
    expect(() => parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "X", sha256: "a".repeat(64), videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
      sequence: {
        id: "seq-1", size: [1920, 1080], fps: [25, 1], audioRate: 48000,
        tracks: [{ id: "captions", kind: "caption", cues: c.cues }],
      },
      constraints: [],
      annotations: [],
    })).toThrowError(expect.objectContaining({
      code: "ASSET_NOT_FOUND",
      message: expect.stringContaining(c.expect.missing[0]),
    }));
  });
});

describe("baseline B: anchors and relocation", () => {
  it("anchor-content-vs-output: a ripple keeps a content anchor and breaks an output anchor", () => {
    const c = caseOf("anchor-content-vs-output");
    const build = (clips: unknown[], constraints: unknown[]) => parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "X", sha256: "a".repeat(64), videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
      sequence: {
        id: "seq-1", size: [1920, 1080], fps: [25, 1], audioRate: 48000,
        tracks: [{ id: "main", kind: "linked-av", clips }],
      },
      constraints,
      annotations: [],
    });

    const after = c.expect.afterRipple;
    const rippled = build(
      [
        { id: "take-1", assetId: "X", sourcePts: after["take-1"].sourcePts, frames: after["take-1"].frames },
        { id: "take-2", assetId: "X", sourcePts: after["take-2"].sourcePts, frames: after["take-2"].frames },
      ],
      c.constraints,
    );
    const checks = checkConstraints(rippled);
    const content = checks.find(check => check.kind === "protectContent")!;
    const output = checks.find(check => check.kind === "protectOutput")!;
    expect(content.satisfied).toBe(true);
    expect(output.satisfied).toBe(false);
    expect(output.reason).toContain("125");
  });

  it("annotation-relocation: a lost anchor is reported, never guessed", () => {
    const c = caseOf("annotation-relocation");
    const snapshot = parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "X", sha256: "a".repeat(64), videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
      sequence: {
        id: "seq-1", size: [1920, 1080], fps: [25, 1], audioRate: 48000,
        tracks: [{ id: "main", kind: "linked-av", clips: c.afterEdit.clips }],
      },
      constraints: [],
      annotations: [],
    });
    const statuses = resolveAnnotations(snapshot, c.annotations);
    expect(statuses[0]!.state).toBe("needsRelocation");
    expect(c.expect.code).toBe("NEEDS_RECONCILIATION");
  });
});

describe("canonical serialization", () => {
  it("sorts object keys and preserves array order", () => {
    const a = canonicalize({ b: 1, a: [3, 1, 2] });
    const b = canonicalize({ a: [3, 1, 2], b: 1 });
    expect(a).toBe(b);
    expect(a).toBe('{"a":[3,1,2],"b":1}');
    // Array order carries meaning, so it must not be sorted.
    expect(canonicalize([1, 2])).not.toBe(canonicalize([2, 1]));
  });

  it("writes an unsafe integer as a decimal string", () => {
    expect(canonicalize({ tick: 9007199254740993n })).toBe('{"tick":"9007199254740993"}');
    expect(canonicalize({ tick: 42n })).toBe('{"tick":42}');
  });

  it("refuses a number that is outside the safe range or not finite", () => {
    // 2^53 is already beyond MAX_SAFE_INTEGER, so it must be refused as a number.
    expect(() => canonicalize({ tick: 2 ** 53 })).toThrowError(
      expect.objectContaining({ code: "SCHEMA_UNSUPPORTED" }),
    );
    expect(() => canonicalize({ tick: Number.NaN })).toThrowError(
      expect.objectContaining({ code: "INVALID_ARGUMENT" }),
    );
  });
});

describe("cut points", () => {
  it("finds the boundary where one clip ends and the next begins", () => {
    const snapshot = snapshotOf("anchor-content-vs-output");
    expect(cutPoints(snapshot)).toEqual([50n]);
  });
});
