/**
 * P2 batch 2B: a render plan is data, and the plan for baseline A must agree
 * with the baseline table about cuts, caption boundaries and sample positions.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PresentationIndex, Ratio, parseSnapshot, type FrameSpan, type Snapshot } from "@ave/project-model";
import { plan, sourceTable, type OutputProfile, type EncodingProfile } from "../src/index.js";

const baselineA = JSON.parse(
  readFileSync(new URL("../../../conformance/project/baseline-a.json", import.meta.url), "utf8"),
) as { snapshot: unknown; expect: Record<string, any> };

function baseline(): Snapshot {
  const raw = JSON.parse(JSON.stringify(baselineA.snapshot)) as Record<string, any>;
  for (const asset of raw.assets) asset.sha256 = "a".repeat(64);
  raw.fonts = [{ id: "font", sha256: "b".repeat(64) }];
  return parseSnapshot(raw);
}

function unitIndex(frames: number): PresentationIndex {
  const spans: FrameSpan[] = [];
  for (let i = 0; i < frames; i++) spans.push({ pts: BigInt(i), duration: 1n });
  return PresentationIndex.of(spans, Ratio.reduced(1, 25));
}

const indexes = () => new Map([["A", unitIndex(100)], ["B", unitIndex(100)]]);

const previewProfile: OutputProfile = { kind: "preview", width: 960, height: 540, fps: [25, 1] };
const h264: EncodingProfile = { kind: "h264", quality: 80, audio: "aac" };

describe("baseline A plan", () => {
  it("resolves every output frame to the source frame the table predicts", () => {
    const rendered = plan(baseline(), { profile: previewProfile, encoding: h264, indexes: indexes() });
    expect(rendered.frames).toEqual([0, 125]);
    expect(rendered.frameSources).toHaveLength(125);
    for (const entry of baselineA.expect.frameIdentity) {
      const source = sourceTable(rendered).get(entry.frame)!;
      expect(source.assetId, `frame ${entry.frame}`).toBe(entry.asset);
      expect(source.sourceFrame, `frame ${entry.frame}`).toBe(entry.sourceFrame);
    }
  });

  it("places the cut exactly where the table says", () => {
    const rendered = plan(baseline(), { profile: previewProfile, encoding: h264, indexes: indexes() });
    const table = sourceTable(rendered);
    // The last frame before the cut and the first after it come from different clips.
    const before = table.get(49)!;
    const after = table.get(50)!;
    expect(before.clipId).toBe("take-1");
    expect(after.clipId).toBe("take-2");
    expect(before.sourceFrame).toBe(74);
    expect(after.sourceFrame).toBe(10);
    // Only one transition between clips in the whole plan.
    let transitions = 0;
    for (let frame = 1; frame < 125; frame++) {
      if (table.get(frame)!.clipId !== table.get(frame - 1)!.clipId) transitions++;
    }
    expect(transitions).toBe(1);
  });

  it("covers the caption over exactly the frames the table says", () => {
    const rendered = plan(baseline(), { profile: previewProfile, encoding: h264, indexes: indexes() });
    expect(rendered.captions).toHaveLength(1);
    expect(rendered.captions[0]!.frames).toEqual([45, 60]);
    expect(rendered.captions[0]!.text).toBe("过了桥就到了");
    expect(rendered.captions[0]!.fontId).toBe("font");
  });

  it("omits captions when they are not burned in", () => {
    const rendered = plan(baseline(), {
      profile: previewProfile, encoding: h264, indexes: indexes(), burnCaptions: false,
    });
    expect(rendered.captions).toHaveLength(0);
  });

  it("computes the sample range from absolute frames", () => {
    const rendered = plan(baseline(), { profile: previewProfile, encoding: h264, indexes: indexes() });
    expect(rendered.sampleRange).toEqual(["0", "240000"]);
  });

  it("computes a partial range the way the table predicts", () => {
    const partial = baselineA.expect.partialPreview;
    const rendered = plan(baseline(), {
      range: { start: BigInt(partial.range[0]), end: BigInt(partial.range[1]) },
      profile: previewProfile,
      encoding: h264,
      indexes: indexes(),
    });
    expect(rendered.frameSources).toHaveLength(partial.frames);
    expect(rendered.frames).toEqual(partial.range);
    // Samples come from the absolute frame, so a partial range agrees with the
    // full plan at the same boundaries.
    expect(rendered.sampleRange).toEqual(partial.audioSamples.map(String));
    // The caption covers every frame of the partial range.
    expect(rendered.captions).toHaveLength(1);
    expect(rendered.captions[0]!.frames[0]).toBeLessThanOrEqual(partial.range[0]);
    expect(rendered.captions[0]!.frames[1]).toBeGreaterThanOrEqual(partial.range[1]);
  });

  it("agrees with the full plan at every shared frame", () => {
    const full = plan(baseline(), { profile: previewProfile, encoding: h264, indexes: indexes() });
    const partial = plan(baseline(), {
      range: { start: 47n, end: 53n }, profile: previewProfile, encoding: h264, indexes: indexes(),
    });
    for (const entry of partial.frameSources) {
      const same = sourceTable(full).get(entry.frame)!;
      expect(entry.clipId).toBe(same.clipId);
      expect(entry.sourceFrame).toBe(same.sourceFrame);
      expect(entry.sourceStart).toBe(same.sourceStart);
      expect(entry.sourceEnd).toBe(same.sourceEnd);
    }
  });

  it("covers each clip's audio from its own source rate", () => {
    const rendered = plan(baseline(), { profile: previewProfile, encoding: h264, indexes: indexes() });
    expect(rendered.audio).toHaveLength(2);
    const take1 = rendered.audio.find(a => a.clipId === "take-1")!;
    const take2 = rendered.audio.find(a => a.clipId === "take-2")!;
    // take-1 shows source [25,75) at 48 kHz and 25 fps: 1920 samples per frame.
    expect(take1.sourceSamples).toEqual(["48000", "144000"]);
    expect(take1.outputSamples).toEqual(["0", "96000"]);
    expect(take2.sourceSamples).toEqual(["19200", "163200"]);
    expect(take2.outputSamples).toEqual(["96000", "240000"]);
    // Adjacent clips meet at exactly one sample.
    expect(take1.outputSamples[1]).toBe(take2.outputSamples[0]);
  });
});

describe("source time base conversion", () => {
  it("maps 30000/1001 output frames to exact source ticks and samples without a fake retime", () => {
    const snapshot = parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "N", sha256: "a".repeat(64), videoTimeBase: [1, 30000], audioRate: 48000, audioChannels: 1 }],
      fonts: [],
      sequence: {
        id: "seq-n", size: [1920, 1080], fps: [30000, 1001], audioRate: 48000,
        tracks: [{
          id: "main", kind: "linked-av",
          clips: [{ id: "clip-n", assetId: "N", sourcePts: [0, 3003], frames: [0, 3] }],
        }],
      },
      constraints: [], annotations: [],
    });
    const spans: FrameSpan[] = Array.from({ length: 3 }, (_, frame) => ({
      pts: BigInt(frame * 1001), duration: 1001n,
    }));
    const indexes = new Map([["N", PresentationIndex.of(spans, Ratio.reduced(1, 30000))]]);
    const rendered = plan(snapshot, {
      profile: { kind: "master", width: 1920, height: 1080, fps: [30000, 1001] },
      encoding: { kind: "lossless", audio: "pcm" }, indexes,
    });
    expect(rendered.frameSources.map(frame => frame.sourceFrame)).toEqual([0, 1, 2]);
    expect(rendered.frameSources.map(frame => frame.sourceStart)).toEqual(["0", "1001", "2002"]);
    expect(rendered.audio).toHaveLength(1);
    expect(rendered.audio[0]).toMatchObject({
      sourceSamples: ["0", "4805"], outputSamples: ["0", "4805"],
    });
    expect(rendered.sampleRange).toEqual(["0", "4805"]);
  });
});

describe("plan identity", () => {
  it("binds the plan to its inputs through a digest", () => {
    const first = plan(baseline(), { profile: previewProfile, encoding: h264, indexes: indexes() });
    const second = plan(baseline(), { profile: previewProfile, encoding: h264, indexes: indexes() });
    expect(first.digest).toBe(second.digest);
    expect(first.digest).toMatch(/^[a-f0-9]{64}$/);
  });

  it("changes the digest when the range changes", () => {
    const full = plan(baseline(), { profile: previewProfile, encoding: h264, indexes: indexes() });
    const partial = plan(baseline(), {
      range: { start: 47n, end: 53n }, profile: previewProfile, encoding: h264, indexes: indexes(),
    });
    expect(partial.digest).not.toBe(full.digest);
  });

  it("changes the digest when the encoding changes", () => {
    const a = plan(baseline(), { profile: previewProfile, encoding: h264, indexes: indexes() });
    const b = plan(baseline(), {
      profile: previewProfile, encoding: { kind: "h264", quality: 60, audio: "aac" }, indexes: indexes(),
    });
    expect(a.digest).not.toBe(b.digest);
  });

  it("keeps cut points identical between a proxy and a master", () => {
    const proxy = plan(baseline(), {
      profile: { kind: "proxy", width: 480, height: 270, fps: [25, 1] },
      encoding: { kind: "h264", quality: 60, audio: "aac" },
      indexes: indexes(),
    });
    const master = plan(baseline(), {
      profile: { kind: "master", width: 1920, height: 1080, fps: [25, 1] },
      encoding: { kind: "h264", quality: 90, audio: "aac" },
      indexes: indexes(),
    });
    // Different resolution and quality, but the same picture in time.
    expect(proxy.frameSources).toEqual(master.frameSources);
    expect(proxy.sampleRange).toEqual(master.sampleRange);
    expect(proxy.captions).toEqual(master.captions);
    // Only the profile differs, so the digests differ.
    expect(proxy.digest).not.toBe(master.digest);
  });
});

describe("plan refusals", () => {
  it("refuses a range beyond the program", () => {
    expect(() => plan(baseline(), {
      range: { start: 0n, end: 200n }, profile: previewProfile, encoding: h264, indexes: indexes(),
    })).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });

  it("refuses an empty range", () => {
    expect(() => plan(baseline(), {
      range: { start: 10n, end: 10n }, profile: previewProfile, encoding: h264, indexes: indexes(),
    })).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });

  it("refuses a range whose frames have no source", () => {
    // A clip whose source interval runs past its own presentation index, so the
    // frames it claims have nothing behind them.
    const raw = JSON.parse(JSON.stringify(baselineA.snapshot)) as Record<string, any>;
    for (const asset of raw.assets) asset.sha256 = "a".repeat(64);
    raw.fonts = [{ id: "font", sha256: "b".repeat(64) }];
    raw.assets[1].videoTimeBase = [1, 25];
    // B is indexed for 100 frames; asking for source [10,185) exceeds it.
    raw.sequence.tracks[0].clips[1].sourcePts = [10, 185];
    raw.sequence.tracks[0].clips[1].frames = [50, 225];
    const broken = parseSnapshot(raw);
    expect(() => plan(broken, { profile: previewProfile, encoding: h264, indexes: indexes() }))
      .toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });

  it("refuses overlapping base clips instead of silently dropping the upper track", () => {
    const raw = JSON.parse(JSON.stringify(baseline())) as Record<string, any>;
    const main = raw.sequence.tracks.find((track: any) => track.kind === "linked-av");
    const upper = JSON.parse(JSON.stringify(main));
    upper.id = "upper";
    upper.clips = [{ ...upper.clips[0], id: "upper-clip", sourcePts: [0, 25], frames: [0, 25] }];
    raw.sequence.tracks.push(upper);
    expect(() => plan(parseSnapshot(raw), {
      profile: previewProfile, encoding: h264, indexes: indexes(),
    })).toThrowError(expect.objectContaining({ code: "CAPABILITY_UNAVAILABLE" }));
  });

  it("refuses a project whose asset has no presentation index", () => {
    expect(() => plan(baseline(), { profile: previewProfile, encoding: h264, indexes: new Map() }))
      .toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });
});

describe("transform validation", () => {
  const rawBaseline = () => JSON.parse(JSON.stringify(baseline())) as Record<string, any>;
  const firstClip = (raw: Record<string, any>) => raw.sequence.tracks.find((track: any) => track.kind === "linked-av").clips[0];

  it("refuses out-of-range scale, anchor, opacity and gain before a revision is written", () => {
    for (const transform of [{ scale: [0, 1] }, { anchor: [2, 1] }, { opacity: [-1, 1] }]) {
      const raw = rawBaseline();
      firstClip(raw).transform = transform;
      expect(() => parseSnapshot(raw)).toThrow();
    }
    const gain = rawBaseline();
    firstClip(gain).gain = [-1, 1];
    expect(() => parseSnapshot(gain)).toThrowError(/增益/);
    const layer = rawBaseline();
    layer.sequence.tracks.push({ id: "graphics", kind: "graphic", layers: [{ id: "g", frames: [0, 1], anchor: [2, 1] }] });
    expect(() => parseSnapshot(layer)).toThrowError(/锚点/);
  });

  it("preserves exact zero opacity, anchor and gain instead of rejecting them as time ratios", () => {
    const raw = rawBaseline();
    firstClip(raw).transform = { opacity: [0, 1], anchor: [0, 1] };
    firstClip(raw).gain = [0, 1];
    const rendered = plan(parseSnapshot(raw), { profile: previewProfile, encoding: h264, indexes: indexes() });
    expect(rendered.layers.find(layer => layer.id === firstClip(raw).id)).toMatchObject({ opacity: "0", anchor: "0" });
    expect(rendered.audio.find(op => op.clipId === firstClip(raw).id)?.gain).toBe("0");
  });

  it("carries the executable fit transform and refuses native/fill instead of ignoring them", () => {
    for (const fitMode of ["native", "fill"]) {
      const raw = rawBaseline();
      firstClip(raw).transform = { fitMode };
      expect(() => plan(parseSnapshot(raw), { profile: previewProfile, encoding: h264, indexes: indexes() }))
        .toThrowError(/fitMode/);
    }
    const raw = rawBaseline();
    firstClip(raw).transform = { fitMode: "fit", scale: [2, 1], anchor: [0, 1], opacity: [1, 2] };
    const rendered = plan(parseSnapshot(raw), { profile: previewProfile, encoding: h264, indexes: indexes() });
    expect(rendered.layers.find(layer => layer.id === firstClip(raw).id)).toMatchObject({
      fitMode: "fit", scale: "2", anchor: "0", opacity: "1/2",
    });
  });
});

describe("plan shape", () => {
  it("carries no command line, path or filter string", () => {
    const rendered = plan(baseline(), { profile: previewProfile, encoding: h264, indexes: indexes() });
    const text = JSON.stringify(rendered);
    // A plan is data. Nothing in it may look like an executable fragment.
    for (const forbidden of ["-vf", "-filter", "ffmpeg", "/", "\\\\", "file:", "http", "shell", ";"]) {
      expect(text.includes(forbidden), `plan must not contain ${forbidden}`).toBe(false);
    }
  });

  it("orders layers explicitly and stably", () => {
    const raw = JSON.parse(JSON.stringify(baselineA.snapshot)) as Record<string, any>;
    for (const asset of raw.assets) asset.sha256 = "a".repeat(64);
    raw.fonts = [{ id: "font", sha256: "b".repeat(64) }];
    // Two layers on one graphic track must not overlap in time, so they are
    // placed on separate tracks; their explicit order still decides stacking.
    raw.sequence.tracks.push(
      { id: "titles-back", kind: "graphic", layers: [{ id: "back", frames: [0, 125], order: 2 }] },
      { id: "titles-front", kind: "graphic", layers: [{ id: "front", frames: [0, 125], order: 1 }] },
    );
    const rendered = plan(parseSnapshot(raw), { profile: previewProfile, encoding: h264, indexes: indexes() });
    const graphic = rendered.layers.filter(l => l.kind === "graphic");
    expect(graphic.map(l => l.id)).toEqual(["front", "back"]);
    // Planning twice gives the same order.
    const again = plan(parseSnapshot(raw), { profile: previewProfile, encoding: h264, indexes: indexes() });
    expect(again.layers).toEqual(rendered.layers);
  });
});
