/**
 * Property tests over generated snapshots.
 *
 * The baseline tables pin down specific cases. These tests generate many
 * snapshots from a deterministic seed and assert the invariants that must hold
 * for every project, so a change to the mapping cannot quietly break a shape
 * the fixtures happen not to cover.
 *
 * The generator is seeded and pure: no clock, no randomness from the host, so a
 * failure can always be reproduced from the seed printed in the failure.
 */
import { describe, expect, it } from "vitest";
import {
  PresentationIndex,
  Ratio,
  canonicalize,
  clipMappings,
  cutPoints,
  parseSnapshot,
  resolveFrame,
  sampleGrid,
  sequenceFrames,
  type Clip,
  type FrameSpan,
  type Snapshot,
} from "../src/index.js";

/** A small deterministic generator. xorshift32 keeps every run reproducible. */
function rng(seed: number) {
  let state = seed >>> 0 || 1;
  const next = () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state;
  };
  return {
    int: (low: number, high: number) => low + (next() % (high - low + 1)),
    bool: () => next() % 2 === 0,
    pick: <T,>(items: readonly T[]): T => items[next() % items.length]!,
  };
}

const SEEDS = [1, 7, 42, 2024, 31337, 999_983] as const;
const SHA = "a".repeat(64);

interface Generated {
  readonly snapshot: Snapshot;
  readonly index: PresentationIndex;
  readonly seed: number;
}

/** Build a valid snapshot: clips laid end to end, no overlap, exact lengths. */
function generate(seed: number, options: { reverse?: boolean; speed?: boolean } = {}): Generated {
  const random = rng(seed);
  const assetFrames = 400;
  const spans: FrameSpan[] = [];
  for (let i = 0; i < assetFrames; i++) spans.push({ pts: BigInt(i), duration: 1n });
  const index = PresentationIndex.of(spans, Ratio.reduced(1, 25));

  const clips: Clip[] = [];
  let outputAt = 0;
  let sourceAt = random.int(0, 50);
  const count = random.int(1, 6);
  for (let i = 0; i < count; i++) {
    const candidate = options.speed && random.bool()
      ? (random.pick([[2, 1], [3, 1], [1, 2], [3, 2]] as const) as [number, number])
      : undefined;
    const reverse = options.reverse === true && random.bool();
    // A retimed clip must consume its source interval exactly, so the source
    // length has to be a multiple of the speed's numerator. Picking the length
    // from the set that divides keeps every generated snapshot valid.
    const sourceLength = candidate
      ? random.int(1, 12) * candidate[0]
      : random.int(4, 40);
    const sourceEnd = Math.min(assetFrames, sourceAt + sourceLength);
    const sourceStart = sourceEnd - sourceLength;
    if (sourceStart < 0) break;
    const speed = candidate;
    const outputLength = speed
      ? Number((BigInt(sourceLength) * BigInt(speed[1])) / BigInt(speed[0]))
      : sourceLength;
    if (outputLength <= 0) continue;
    clips.push({
      id: `clip-${i}`,
      assetId: "X",
      sourcePts: [sourceStart, sourceEnd],
      frames: [outputAt, outputAt + outputLength],
      ...(speed ? { speed } : {}),
      ...(reverse ? { reverse: true } : {}),
    });
    outputAt += outputLength;
    sourceAt = Math.min(assetFrames - 41, sourceEnd + random.int(0, 20));
    if (sourceAt < 0) sourceAt = 0;
  }
  if (!clips.length) {
    clips.push({ id: "clip-0", assetId: "X", sourcePts: [0, 20], frames: [0, 20] });
  }

  const snapshot = parseSnapshot({
    format: "ave",
    schemaVersion: 1,
    assets: [{ id: "X", sha256: SHA, videoTimeBase: [1, 25], audioRate: 48000 }],
    fonts: [],
    sequence: {
      id: "seq-1",
      size: [1920, 1080],
      fps: [25, 1],
      audioRate: 48000,
      tracks: [{ id: "main", kind: "linked-av", clips }],
    },
    constraints: [],
    annotations: [],
  });
  return { snapshot, index, seed };
}

describe("mapping properties", () => {
  it("every output frame resolves to a source frame inside its clip's source interval", () => {
    for (const seed of SEEDS) {
      const { snapshot, index } = generate(seed);
      const mappings = clipMappings(snapshot);
      const total = sequenceFrames(snapshot);
      for (let frame = 0n; frame < total; frame++) {
        const resolved = resolveFrame(snapshot, frame, new Map([["X", index]]));
        expect(resolved.kind, `seed ${seed} frame ${frame}`).toBe("frame");
        if (resolved.kind !== "frame") continue;
        const mapping = mappings.find(m => m.clip.id === resolved.clipId)!;
        // The source range is exact, so compare it as a ratio against the clip.
        expect(
          resolved.sourceRange.start.compare(Ratio.of(mapping.source.start)) >= 0,
          `seed ${seed} frame ${frame} starts below its clip`,
        ).toBe(true);
        expect(
          resolved.sourceRange.end.compare(Ratio.of(mapping.source.end)) <= 0,
          `seed ${seed} frame ${frame} ends above its clip`,
        ).toBe(true);
        // The chosen source frame must actually cover the interval's left edge.
        const span = index.span(resolved.sourceFrame);
        expect(resolved.sourceRange.start.compare(Ratio.of(span.pts)) >= 0).toBe(true);
        expect(resolved.sourceRange.start.compare(Ratio.of(span.pts + span.duration)) < 0).toBe(true);
      }
    }
  });

  it("forward constant speed keeps source frames monotonically increasing", () => {
    for (const seed of SEEDS) {
      const { snapshot, index } = generate(seed);
      const mappings = clipMappings(snapshot);
      const total = sequenceFrames(snapshot);
      let previous: { clip: string; sourceFrame: number } | undefined;
      for (let frame = 0n; frame < total; frame++) {
        const resolved = resolveFrame(snapshot, frame, new Map([["X", index]]));
        if (resolved.kind !== "frame") continue;
        const mapping = mappings.find(m => m.clip.id === resolved.clipId)!;
        if (previous && previous.clip === resolved.clipId && !mapping.reverse) {
          expect(
            resolved.sourceFrame >= previous.sourceFrame,
            `seed ${seed} frame ${frame} went backwards inside a forward clip`,
          ).toBe(true);
        }
        previous = { clip: resolved.clipId, sourceFrame: resolved.sourceFrame };
      }
    }
  });

  it("a reversed clip walks source frames strictly backwards and uses its range exactly", () => {
    for (const seed of SEEDS) {
      const { snapshot, index } = generate(seed, { reverse: true });
      const mappings = clipMappings(snapshot).filter(m => m.reverse);
      for (const mapping of mappings) {
        const seen: number[] = [];
        for (let frame = mapping.output.start; frame < mapping.output.end; frame++) {
          const resolved = resolveFrame(snapshot, frame, new Map([["X", index]]));
          expect(resolved.kind, `seed ${seed} reversed frame ${frame}`).toBe("frame");
          if (resolved.kind === "frame") seen.push(resolved.sourceFrame);
        }
        // Strictly decreasing: no repeats, no reversals.
        for (let i = 1; i < seen.length; i++) {
          expect(seen[i], `seed ${seed} reversed clip ${mapping.clip.id} at ${i}`).toBeLessThan(seen[i - 1]!);
        }
        // The first frame shows the last source interval, the last shows the first.
        expect(seen[0]).toBe(Number(mapping.source.end) - 1);
        expect(seen[seen.length - 1]).toBe(Number(mapping.source.start));
      }
    }
  });

  it("a retimed clip never reads past its source interval", () => {
    for (const seed of SEEDS) {
      const { snapshot, index } = generate(seed, { speed: true });
      const mappings = clipMappings(snapshot).filter(m => !m.speed.equals(Ratio.of(1)));
      for (const mapping of mappings) {
        const seen: number[] = [];
        for (let frame = mapping.output.start; frame < mapping.output.end; frame++) {
          const resolved = resolveFrame(snapshot, frame, new Map([["X", index]]));
          expect(resolved.kind, `seed ${seed} frame ${frame}`).toBe("frame");
          if (resolved.kind !== "frame") continue;
          expect(
            resolved.sourceRange.start.compare(Ratio.of(mapping.source.start)) >= 0,
            `seed ${seed} frame ${frame} starts below its clip`,
          ).toBe(true);
          expect(
            resolved.sourceRange.end.compare(Ratio.of(mapping.source.end)) <= 0,
            `seed ${seed} frame ${frame} ends above its clip`,
          ).toBe(true);
          seen.push(resolved.sourceFrame);
        }
        // Source frames never go backwards, and a slowed clip may repeat one.
        for (let i = 1; i < seen.length; i++) {
          expect(seen[i], `seed ${seed} clip ${mapping.clip.id} at ${i}`).toBeGreaterThanOrEqual(seen[i - 1]!);
        }
        // A slowed clip repeats a source frame; a sped-up one skips one.
        const slowed = mapping.speed.compare(Ratio.of(1)) < 0;
        expect(
          new Set(seen).size < seen.length,
          `seed ${seed} slowed clip ${mapping.clip.id} should repeat a source frame`,
        ).toBe(slowed);
      }
    }
  });

  it("a slowed clip repeats a source frame and a sped-up one skips one", () => {
    // Deterministic cases, so the behaviour never depends on a seed.
    const build = (speed: [number, number], sourceLength: number) => parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "X", sha256: SHA, videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
      sequence: {
        id: "seq-1", size: [1920, 1080], fps: [25, 1], audioRate: 48000,
        tracks: [{
          id: "main",
          kind: "linked-av",
          clips: [{
            id: "c", assetId: "X",
            sourcePts: [0, sourceLength],
            frames: [0, (sourceLength * speed[1]) / speed[0]],
            speed,
          }],
        }],
      },
      constraints: [],
      annotations: [],
    });
    const spans: FrameSpan[] = [];
    for (let i = 0; i < 100; i++) spans.push({ pts: BigInt(i), duration: 1n });
    const index = PresentationIndex.of(spans, Ratio.reduced(1, 25));
    const map = new Map([["X", index]]);

    // Slowed to half speed: each source frame is shown twice.
    const slow = build([1, 2], 10);
    const slowFrames = Array.from({ length: 20 }, (_, f) => {
      const resolved = resolveFrame(slow, BigInt(f), map);
      return resolved.kind === "frame" ? resolved.sourceFrame : -1;
    });
    expect(slowFrames).toEqual([0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9]);

    // Sped up twofold: every other source frame is shown.
    const fast = build([2, 1], 10);
    const fastFrames = Array.from({ length: 5 }, (_, f) => {
      const resolved = resolveFrame(fast, BigInt(f), map);
      return resolved.kind === "frame" ? resolved.sourceFrame : -1;
    });
    expect(fastFrames).toEqual([0, 2, 4, 6, 8]);
  });

  it("output frames outside the program are refused, never clamped", () => {
    for (const seed of SEEDS) {
      const { snapshot, index } = generate(seed);
      const total = sequenceFrames(snapshot);
      const map = new Map([["X", index]]);
      expect(resolveFrame(snapshot, -1n, map).kind).toBe("outOfRange");
      expect(resolveFrame(snapshot, total, map).kind).toBe("outOfRange");
      expect(resolveFrame(snapshot, total + 1000n, map).kind).toBe("outOfRange");
      expect(resolveFrame(snapshot, total - 1n, map).kind).toBe("frame");
    }
  });
});

describe("cut point properties", () => {
  it("cut points are exactly the boundaries where two clips meet", () => {
    for (const seed of SEEDS) {
      const { snapshot } = generate(seed);
      const mappings = clipMappings(snapshot);
      const expected = new Set<bigint>();
      for (let i = 1; i < mappings.length; i++) {
        if (mappings[i - 1]!.output.end === mappings[i]!.output.start) {
          expected.add(mappings[i]!.output.start);
        }
      }
      expect(new Set(cutPoints(snapshot))).toEqual(expected);
      // Every cut point is inside the program.
      const total = sequenceFrames(snapshot);
      for (const cut of cutPoints(snapshot)) {
        expect(cut > 0n && cut < total).toBe(true);
      }
    }
  });
});

describe("sample boundary properties", () => {
  it("adjacent segments share exactly one sample boundary", () => {
    for (const seed of SEEDS) {
      const { snapshot } = generate(seed);
      const grid = sampleGrid(snapshot);
      const mappings = clipMappings(snapshot);
      for (let i = 1; i < mappings.length; i++) {
        const previous = mappings[i - 1]!;
        const current = mappings[i]!;
        if (previous.output.end !== current.output.start) continue;
        // The previous clip's last sample is the current clip's first sample.
        expect(grid.sampleAt(previous.output.end)).toBe(grid.sampleAt(current.output.start));
        expect(grid.range(previous.output).end).toBe(grid.range(current.output).start);
      }
    }
  });

  it("sample boundaries are monotonic and start at zero", () => {
    for (const seed of SEEDS) {
      const { snapshot } = generate(seed);
      const grid = sampleGrid(snapshot);
      const total = sequenceFrames(snapshot);
      expect(grid.sampleAt(0)).toBe(0n);
      let previous = 0n;
      for (let frame = 1n; frame <= total; frame++) {
        const sample = grid.sampleAt(frame);
        expect(sample > previous, `seed ${seed} frame ${frame} is not monotonic`).toBe(true);
        previous = sample;
      }
    }
  });

  it("an inexact grid still agrees with the exact ratio at every boundary", () => {
    // 30000/1001 does not divide 48000 evenly, so every boundary is rounded.
    const grid = sampleGrid(parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "X", sha256: SHA, videoTimeBase: [1, 30000], audioRate: 48000 }],
      fonts: [],
      sequence: {
        id: "seq-1", size: [1920, 1080], fps: [30000, 1001], audioRate: 48000,
        // 100 frames at 30000/1001 occupy 100*1001 ticks at 1/30000 s.
        tracks: [{ id: "main", kind: "linked-av", clips: [{ id: "c", assetId: "X", sourcePts: [0, 100100], frames: [0, 100] }] }],
      },
      constraints: [],
      annotations: [],
    }));
    expect(grid.isExact).toBe(false);
    const per = grid.samplesPerFrame;
    for (const frame of [0, 1, 2, 3, 5, 99, 100]) {
      expect(grid.sampleAt(frame)).toBe(per.scale(frame).round());
    }
    // Per-frame accumulation would drift; the absolute boundary does not.
    const accumulated = grid.samplesPerFrame.round() * 100n;
    expect(accumulated).not.toBe(grid.sampleAt(100));
  });
});

describe("canonical serialization properties", () => {
  it("key order does not change the canonical bytes", () => {
    for (const seed of SEEDS) {
      const { snapshot } = generate(seed);
      const reordered = JSON.parse(JSON.stringify(snapshot));
      // Rebuild the same object with reversed key order at every level.
      const reverseKeys = (value: unknown): unknown => {
        if (Array.isArray(value)) return value.map(reverseKeys);
        if (value === null || typeof value !== "object") return value;
        const entries = Object.entries(value as Record<string, unknown>).reverse();
        return Object.fromEntries(entries.map(([key, item]) => [key, reverseKeys(item)]));
      };
      expect(canonicalize(reverseKeys(reordered))).toBe(canonicalize(snapshot));
    }
  });

  it("canonicalization is idempotent through a JSON round trip", () => {
    for (const seed of SEEDS) {
      const { snapshot } = generate(seed);
      const once = canonicalize(snapshot);
      const again = canonicalize(JSON.parse(once));
      expect(again).toBe(once);
    }
  });

  it("different works canonicalize differently", () => {
    const seen = new Set<string>();
    for (const seed of SEEDS) {
      const { snapshot } = generate(seed);
      seen.add(canonicalize(snapshot));
    }
    expect(seen.size).toBe(SEEDS.length);
  });
});

describe("split lineage properties", () => {
  it("a split child records its parent and stays inside the parent's interval", () => {
    const parent = {
      id: "take-2",
      assetId: "X",
      sourcePts: [10, 85] as [number, number],
      frames: [50, 125] as [number, number],
    };
    const cut = 35;
    const head = {
      id: "take-2a",
      assetId: "X",
      sourcePts: [10, cut] as [number, number],
      frames: [50, 50 + (cut - 10)] as [number, number],
      split: { parentId: "take-2", parentSourcePts: parent.sourcePts, parentFrames: parent.frames, atSourcePts: cut },
    };
    const tail = {
      id: "take-2b",
      assetId: "X",
      sourcePts: [cut, 85] as [number, number],
      frames: [50 + (cut - 10), 125] as [number, number],
      split: { parentId: "take-2", parentSourcePts: parent.sourcePts, parentFrames: parent.frames, atSourcePts: cut },
    };
    const snapshot = parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "X", sha256: SHA, videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
      sequence: {
        id: "seq-1", size: [1920, 1080], fps: [25, 1], audioRate: 48000,
        tracks: [{ id: "main", kind: "linked-av", clips: [head, tail] }],
      },
      constraints: [],
      annotations: [],
    });
    // Total length is unchanged by the split.
    expect(sequenceFrames(snapshot)).toBe(125n);
    const mappings = clipMappings(snapshot);
    expect(mappings).toHaveLength(2);
    expect(mappings[0]!.source).toEqual({ start: 10n, end: 35n });
    expect(mappings[1]!.source).toEqual({ start: 35n, end: 85n });
    expect(cutPoints(snapshot)).toEqual([75n]);
  });

  it("a lineage cycle is refused", () => {
    expect(() => parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "X", sha256: SHA, videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
      sequence: {
        id: "seq-1", size: [1920, 1080], fps: [25, 1], audioRate: 48000,
        tracks: [{
          id: "main",
          kind: "linked-av",
          clips: [
            {
              id: "a", assetId: "X", sourcePts: [0, 10], frames: [0, 10],
              split: { parentId: "b", parentSourcePts: [0, 20], parentFrames: [0, 20], atSourcePts: 10 },
            },
            {
              id: "b", assetId: "X", sourcePts: [10, 20], frames: [10, 20],
              split: { parentId: "a", parentSourcePts: [0, 20], parentFrames: [0, 20], atSourcePts: 10 },
            },
          ],
        }],
      },
      constraints: [],
      annotations: [],
    })).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });

  it("a split point outside the parent is refused", () => {
    expect(() => parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "X", sha256: SHA, videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
      sequence: {
        id: "seq-1", size: [1920, 1080], fps: [25, 1], audioRate: 48000,
        tracks: [{
          id: "main",
          kind: "linked-av",
          clips: [{
            id: "a", assetId: "X", sourcePts: [0, 10], frames: [0, 10],
            split: { parentId: "p", parentSourcePts: [0, 20], parentFrames: [0, 20], atSourcePts: 20 },
          }, { id: "p", assetId: "X", sourcePts: [0, 20], frames: [10, 30] }],
        }],
      },
      constraints: [],
      annotations: [],
    })).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });
});

describe("transform order properties", () => {
  it("a repeated transform step is refused", () => {
    expect(() => parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "X", sha256: SHA, videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
      sequence: {
        id: "seq-1", size: [1920, 1080], fps: [25, 1], audioRate: 48000,
        tracks: [
          { id: "main", kind: "linked-av", clips: [{ id: "c", assetId: "X", sourcePts: [0, 20], frames: [0, 20] }] },
          { id: "titles", kind: "graphic", layers: [{ id: "t", frames: [0, 20], transformOrder: ["scale", "scale"] }] },
        ],
      },
      constraints: [],
      annotations: [],
    })).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });

  it("the transform order is saved explicitly, not inferred", () => {
    const snapshot = parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "X", sha256: SHA, videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
      sequence: {
        id: "seq-1", size: [1920, 1080], fps: [25, 1], audioRate: 48000,
        tracks: [
          { id: "main", kind: "linked-av", clips: [{ id: "c", assetId: "X", sourcePts: [0, 20], frames: [0, 20] }] },
          { id: "titles", kind: "graphic", layers: [{ id: "t", frames: [0, 20], transformOrder: ["scale", "rotate"] }] },
        ],
      },
      constraints: [],
      annotations: [],
    });
    const layer = snapshot.sequence.tracks.find(t => t.kind === "graphic")!;
    expect(layer.kind === "graphic" && layer.layers[0]!.transformOrder).toEqual(["scale", "rotate"]);
    // The order is part of the canonical bytes, so two orders are two works.
    expect(canonicalize({ order: ["scale", "rotate"] })).not.toBe(canonicalize({ order: ["rotate", "scale"] }));
  });
});
