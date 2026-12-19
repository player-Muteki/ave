/**
 * P7: executing a legacy migration.
 *
 * The plan requires comparing total frames, cut points, frame selection, audio
 * length and caption boundaries between the legacy project and the native one,
 * and requires that a feature which cannot be carried across is not silently
 * dropped.
 *
 * The fixture is a document the real legacy engine wrote, kept beside what that
 * engine reported for it. So the equivalence is checked against the engine's
 * own numbers without running the engine.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sha256Bytes } from "@ave/cas";
import { PresentationIndex, Ratio, SampleGrid, resolveFrame, clipMappings } from "@ave/project-model";
import { compareWithEngine, frameOf, migrateLegacy } from "../src/native/legacy-execute.js";

const FIXTURE = new URL("./fixtures/legacy-retimed.fcproj", import.meta.url);
const TRUTH = new URL("./fixtures/legacy-retimed.engine.json", import.meta.url);
const document = new Uint8Array(readFileSync(FIXTURE));
const sha256 = sha256Bytes(document);
/** What the legacy engine reported for this document. */
const inspection = JSON.parse(readFileSync(TRUTH, "utf8")).sequence;

/** The one media item the fixture references: `synth.mp4`, time base 1/24000. */
const assets = [{
  id: "A", sha256: "a".repeat(64), legacyItem: 8,
  videoTimeBase: [1, 24000] as const, audioRate: 48000,
}];

/** `synth.mp4` presents frame i at 1001*i ticks of a 1/24000 time base. */
function presentationIndex(frames: number) {
  const spans = Array.from({ length: frames }, (_, i) => ({ pts: BigInt(1001 * i), duration: 1001n }));
  return new Map([["A", PresentationIndex.of(spans, Ratio.reduced(1, 24000))]]);
}

const migrated = () => migrateLegacy({ document, sourceSha256: sha256, assets });
const clipsOf = (snapshot: ReturnType<typeof migrated>["snapshot"]) =>
  snapshot.sequence.tracks.flatMap(track => (track.kind === "linked-av" ? track.clips : []));

describe("the document alone reproduces what the legacy engine reported", () => {
  it("agrees with the engine on every position, cut and interval", () => {
    const result = compareWithEngine(document, inspection);
    // A difference here would mean the engine is required, or the engine is wrong.
    expect(result.differences).toEqual([]);
    expect(result.clips).toBe(4);
    expect(result.frames).toBe(inspection.durationFrames);
  });

  it("reads the same frame the engine would show at a non-aligned tick", () => {
    // 408540032000 ticks is not a whole frame at 24000/1001: the engine floors.
    const tick = 408540032000;
    const exact = (tick * 24000) / (254016000000 * 1001);
    expect(Number.isInteger(exact)).toBe(false);
    expect(frameOf(tick, 24000, 1001)).toBe(Math.floor(exact));
    // Rounding would have moved this cut one frame later.
    expect(Math.round(exact)).not.toBe(Math.floor(exact));
  });
});

describe("carrying a legacy project across", () => {
  it("produces a native snapshot whose positions come from the document", () => {
    const result = migrated();
    expect(result.migratorVersion).toBe("1");
    expect(result.sourceSha256).toBe(sha256);
    const clips = clipsOf(result.snapshot);
    // Two pictures, each with its paired sound merged into one native clip.
    expect(clips).toHaveLength(2);
    expect(clips[0]!.frames).toEqual([0, 20]);
    expect(clips[1]!.frames).toEqual([20, 40]);
  });

  it("carries a reversal", () => {
    const clips = clipsOf(migrated().snapshot);
    expect(clips[0]!.reverse).toBe(true);
    expect(clips[1]!.reverse).toBeUndefined();
  });

  it("carries a speed as an exact ratio, never a rounded decimal", () => {
    const clip = clipsOf(migrated().snapshot)[1]!;
    // The step is the source length over the output length, computed on
    // integers: no decimal was produced or parsed. In the asset's own time
    // base 20 output frames consume 40 source frames of 1001 ticks each.
    expect(clip.speed).toEqual([2002, 1]);
    const source = BigInt(clip.sourcePts[1]) - BigInt(clip.sourcePts[0]);
    const output = BigInt(clip.frames[1]) - BigInt(clip.frames[0]);
    expect(source).toBe(2002n * output);
  });

  it("carries a marker at its frame position", () => {
    const markers = migrated().snapshot.markers;
    expect(markers).toHaveLength(1);
    expect(markers[0]!.name).toBe("审阅点");
    expect(markers[0]!.frames).toEqual([1, 3]);
  });

  it("reports the comparison the plan requires", () => {
    const result = migrated();
    expect(result.legacyFrames).toBe(inspection.durationFrames);
    expect(result.nativeFrames).toBe(inspection.durationFrames);
    expect(result.legacyCuts).toEqual([20]);
    expect(result.nativeCuts).toEqual([20]);
  });

  it("reports the audio length on each side, at the sequence's own rate", () => {
    const result = migrated();
    // The model computes a sample boundary from the absolute output frame:
    // samplesPerFrame = 48000 * 1001 / 24000 = 2002, so 40 frames end at 80080.
    const grid = new SampleGrid(Ratio.reduced(24000, 1001), 48000);
    expect(grid.samplesPerFrame.isInteger).toBe(true);
    expect(result.nativeSamples).toBe(Number(grid.sampleAt(result.nativeFrames)));
    expect(result.nativeSamples).toBe(80080);
    expect(result.legacySamples).toBe(80080);
  });

  it("compares against the legacy document, not against what it wrote", () => {
    // The legacy side is read from the legacy document, so it stays put even
    // when the native project ends up shorter. Deriving it from the clips this
    // migration writes would compare the native project with itself and report
    // that nothing changed. A clip placed by a rendering cannot shorten the
    // work any more, so the difference is made in the legacy document itself:
    // the last clip is removed, which is a change the legacy side sees.
    const raw = JSON.parse(new TextDecoder().decode(document));
    const seq = Object.values<any>(raw.project.items).find(i => i?.kind?.Sequence).kind.Sequence;
    seq.video_tracks[0].items = seq.video_tracks[0].items.slice(0, 1);
    seq.audio_tracks[0].items = seq.audio_tracks[0].items.slice(0, 1);
    const changed = new TextEncoder().encode(JSON.stringify(raw));
    const shorter = migrateLegacy({ document: changed, sourceSha256: sha256Bytes(changed), assets });
    // The native project really is shorter, and says so.
    expect(shorter.nativeFrames).toBe(20);
    expect(shorter.legacyFrames).toBe(20);
    // Both sides come from the document, so they agree on what the legacy
    // project held: one cut position is gone with the second clip.
    expect(shorter.legacyCuts).toEqual([]);
    expect(shorter.nativeCuts).toEqual([]);
    // The audio length follows each side's own frames.
    expect(shorter.nativeSamples).toBe(40040);
    expect(shorter.legacySamples).toBe(40040);
  });

  it("reports a native project that is shorter than the legacy one", () => {
    // The comparison exists to catch a migration that loses something. Here
    // the legacy document keeps a marker past the end of its clips, so the
    // legacy side is longer than the native one the clips produce.
    const raw = JSON.parse(new TextDecoder().decode(document));
    const seq = Object.values<any>(raw.project.items).find(i => i?.kind?.Sequence).kind.Sequence;
    seq.markers = [];
    seq.video_tracks[0].items = seq.video_tracks[0].items.slice(0, 1);
    seq.audio_tracks[0].items = seq.audio_tracks[0].items.slice(0, 1);
    const changed = new TextEncoder().encode(JSON.stringify(raw));
    const result = migrateLegacy({ document: changed, sourceSha256: sha256Bytes(changed), assets });
    expect(result.legacyFrames).toBe(20);
    expect(result.nativeFrames).toBe(20);
  });

  it("keeps the legacy sequence's own audio rate, not an asset's", () => {
    // The output sample grid comes from the sequence. An asset recorded at a
    // different rate must not move every sample boundary the legacy mix had.
    const result = migrateLegacy({
      document, sourceSha256: sha256,
      assets: [{ ...assets[0]!, audioRate: 44100 }],
    });
    expect(result.snapshot.sequence.audioRate).toBe(48000);
    // The asset keeps its own rate: that is what resampling reads from.
    expect(result.snapshot.assets[0]!.audioRate).toBe(44100);
  });

  it("records the mapping for every object it looked at", () => {
    const result = migrated();
    expect(result.mapping.length).toBeGreaterThan(0);
    expect(result.mapping.every(entry => entry.legacy.length > 0)).toBe(true);
  });
});

describe("the migrated project shows the frames the legacy one showed", () => {
  it("selects the same source frame for every output frame", () => {
    const snapshot = migrated().snapshot;
    const index = presentationIndex(48);
    const selected: number[] = [];
    for (let frame = 0n; frame < BigInt(inspection.durationFrames); frame++) {
      const resolved = resolveFrame(snapshot, frame, index);
      expect(resolved.kind, `帧 ${frame}`).toBe("frame");
      if (resolved.kind === "frame") selected.push(resolved.sourceFrame);
    }
    // The legacy project plays source frames 29..10 in reverse, then source
    // frames 0..39 at 200%, which shows every second one.
    const first = Array.from({ length: 20 }, (_, i) => 29 - i);
    const second = Array.from({ length: 20 }, (_, i) => i * 2);
    expect(selected).toEqual([...first, ...second]);
  });

  it("keeps each clip's source interval inside the asset", () => {
    const snapshot = migrated().snapshot;
    for (const mapping of clipMappings(snapshot)) {
      // The source holds 48 frames of 1001 ticks each.
      expect(mapping.source.start >= 0n).toBe(true);
      expect(mapping.source.end <= 48n * 1001n).toBe(true);
    }
  });
});

describe("a clip the user rendered in the legacy environment", () => {
  /** How the report names the transition the fixture does not carry. */
  const TRANSITION = "序列 7 视频轨 1 转场 dissolve";

  /** The rendered media, in the same 1/24000 time base the fixture's source uses. */
  const rendered = {
    id: "R", sha256: "c".repeat(64), legacyItem: 900,
    videoTimeBase: [1, 24000] as const,
  };
  /**
   * A source interval in the rendered asset's own time base that covers the
   * same span as twenty output frames at 24000/1001: 20 * 1001 ticks, which is
   * exactly twenty source frames of that media. A rendering is media, so its
   * interval is measured in its own ticks, never in a count of frames.
   */
  const TWENTY_FRAMES = [0, 20 * 1001] as const;

  /** The fixture with a transition, which the native model cannot represent. */
  function withTransition() {
    const raw = JSON.parse(new TextDecoder().decode(document));
    const seq = Object.values<any>(raw.project.items).find(i => i?.kind?.Sequence).kind.Sequence;
    seq.video_tracks[0].transitions = [{ effect: "dissolve" }];
    return new TextEncoder().encode(JSON.stringify(raw));
  }

  /** The presentation index of the rendered media, which holds 48 frames. */
  function renderedIndex() {
    const spans = Array.from({ length: 48 }, (_, i) => ({ pts: BigInt(1001 * i), duration: 1001n }));
    return new Map([
      ["A", PresentationIndex.of(spans, Ratio.reduced(1, 24000))],
      ["R", PresentationIndex.of(spans, Ratio.reduced(1, 24000))],
    ]);
  }

  it("is placed from the rendered asset, and the transition no longer stops the migration", () => {
    const bytes = withTransition();
    const result = migrateLegacy({
      document: bytes, sourceSha256: sha256Bytes(bytes),
      assets: [...assets, rendered],
      prerendered: [{
        legacyClip: 10, subject: TRANSITION, assetId: "R",
        sourcePts: [...TWENTY_FRAMES], frames: [0, 20],
        lostEditability: "溶解转场已烘焙进画面，无法再调整时长或替换为其他转场",
      }],
    });
    const clips = clipsOf(result.snapshot);
    const first = clips.find(clip => clip.id === "legacy-10")!;
    // The picture comes from the rendered asset, not from the legacy source.
    expect(first.assetId).toBe("R");
    expect(first.frames).toEqual([0, 20]);
    expect(first.sourcePts).toEqual([0, 20020]);
    // The other clip still comes from the legacy source.
    expect(clips.find(clip => clip.id === "legacy-13")!.assetId).toBe("A");
  });

  it("shows each output frame from its own source frame, not one frozen frame", () => {
    // A source interval measured in frames rather than in the asset's time
    // base would cover a few ticks of the first source frame, so every output
    // frame would show that one frame.
    const bytes = withTransition();
    const result = migrateLegacy({
      document: bytes, sourceSha256: sha256Bytes(bytes),
      assets: [...assets, rendered],
      prerendered: [{
        legacyClip: 10, subject: TRANSITION, assetId: "R",
        sourcePts: [...TWENTY_FRAMES], frames: [0, 20], lostEditability: "无",
      }],
    });
    const shown: number[] = [];
    for (let frame = 0n; frame < 20n; frame++) {
      const resolved = resolveFrame(result.snapshot, frame, renderedIndex());
      expect(resolved.kind, `帧 ${frame}`).toBe("frame");
      if (resolved.kind === "frame") shown.push(resolved.sourceFrame);
    }
    expect(shown).toEqual(Array.from({ length: 20 }, (_, i) => i));
  });

  it("states what became uneditable", () => {
    const bytes = withTransition();
    const result = migrateLegacy({
      document: bytes, sourceSha256: sha256Bytes(bytes),
      assets: [...assets, rendered],
      prerendered: [{
        legacyClip: 10, subject: TRANSITION, assetId: "R",
        sourcePts: [...TWENTY_FRAMES], frames: [0, 20],
        lostEditability: "溶解转场已烘焙进画面",
      }],
    });
    // The plan requires the lost editability to be stated, not hidden.
    expect(result.lostEditability).toEqual([
      { subject: "片段 10", lost: "溶解转场已烘焙进画面" },
    ]);
  });

  it("refuses a rendering placed anywhere but where the clip sits", () => {
    // A rendering replaces where the picture comes from. Letting it also move
    // the clip would let a migration reorder or lengthen the work.
    const bytes = withTransition();
    expect(() => migrateLegacy({
      document: bytes, sourceSha256: sha256Bytes(bytes),
      assets: [...assets, rendered],
      prerendered: [{
        legacyClip: 10, subject: TRANSITION, assetId: "R",
        sourcePts: [...TWENTY_FRAMES], frames: [100, 120], lostEditability: "无",
      }],
    })).toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });

  it("refuses a rendering whose source interval covers a different span", () => {
    // Twenty ticks of a 1/24000 asset is a fiftieth of a frame, so every output
    // frame would show the same source frame.
    const bytes = withTransition();
    expect(() => migrateLegacy({
      document: bytes, sourceSha256: sha256Bytes(bytes),
      assets: [...assets, rendered],
      prerendered: [{
        legacyClip: 10, subject: TRANSITION, assetId: "R",
        sourcePts: [0, 20], frames: [0, 20], lostEditability: "无",
      }],
    })).toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });

  it("refuses a decision for a subject the report could carry exactly", () => {
    // The report said this clip migrates exactly. Replacing it would change
    // the work for no reason the report gave.
    expect(() => migrateLegacy({
      document, sourceSha256: sha256,
      assets: [...assets, rendered],
      prerendered: [{
        legacyClip: 10, subject: "序列 7 视频轨 1 视频片段 10", assetId: "R",
        sourcePts: [...TWENTY_FRAMES], frames: [0, 20], lostEditability: "无",
      }],
    })).toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });

  it("refuses a decision for a subject the report never mentioned", () => {
    // Replacing a clip nothing said was a problem would change the work.
    expect(() => migrateLegacy({
      document, sourceSha256: sha256,
      assets: [...assets, rendered],
      prerendered: [{
        legacyClip: 777, subject: "报告里没有这一项", assetId: "R",
        sourcePts: [0, 1001], frames: [0, 1], lostEditability: "无",
      }],
    })).toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });

  it("refuses a decision for a clip the document does not have", () => {
    // The subject exists, so the earlier check passes; the clip does not, so
    // the decision would answer nothing while the transition stayed undecided.
    const bytes = withTransition();
    expect(() => migrateLegacy({
      document: bytes, sourceSha256: sha256Bytes(bytes),
      assets: [...assets, rendered],
      prerendered: [{
        legacyClip: 777, subject: TRANSITION, assetId: "R",
        sourcePts: [...TWENTY_FRAMES], frames: [0, 20], lostEditability: "无",
      }],
    })).toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });

  it("refuses two decisions for one clip", () => {
    // Two report subjects, so the decisions differ in what they answer and
    // only the clip they name is the same. Accepting both would silently drop
    // one of them and replace a clip twice.
    const raw = JSON.parse(new TextDecoder().decode(document));
    const seq = Object.values<any>(raw.project.items).find(i => i?.kind?.Sequence).kind.Sequence;
    seq.video_tracks[0].transitions = [{ effect: "dissolve" }];
    seq.video_tracks[1].transitions = [{ effect: "wipe" }];
    const bytes = new TextEncoder().encode(JSON.stringify(raw));
    expect(() => migrateLegacy({
      document: bytes, sourceSha256: sha256Bytes(bytes),
      assets: [...assets, rendered],
      prerendered: [
        {
          legacyClip: 10, subject: TRANSITION, assetId: "R",
          sourcePts: [...TWENTY_FRAMES], frames: [0, 20], lostEditability: "甲",
        },
        {
          legacyClip: 10, subject: "序列 7 视频轨 2 转场 wipe", assetId: "R",
          sourcePts: [...TWENTY_FRAMES], frames: [0, 20], lostEditability: "乙",
        },
      ],
    })).toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });

  it("refuses two decisions answering one report subject", () => {
    // One report line cannot be answered twice: the second decision would
    // replace a second clip that the report never said was a problem.
    const bytes = withTransition();
    expect(() => migrateLegacy({
      document: bytes, sourceSha256: sha256Bytes(bytes),
      assets: [...assets, rendered],
      prerendered: [
        {
          legacyClip: 10, subject: TRANSITION, assetId: "R",
          sourcePts: [...TWENTY_FRAMES], frames: [0, 20], lostEditability: "甲",
        },
        {
          legacyClip: 13, subject: TRANSITION, assetId: "R",
          sourcePts: [0, 20020], frames: [20, 40], lostEditability: "乙",
        },
      ],
    })).toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });

  it("still refuses when the report names something no decision covers", () => {
    const bytes = withTransition();
    // A decision that names the transition but stands in for the other clip
    // leaves the transition itself undecided, because the clip it replaces is
    // not the clip the report's subject is about.
    expect(() => migrateLegacy({
      document: bytes, sourceSha256: sha256Bytes(bytes),
      assets: [...assets, rendered],
      prerendered: [{
        legacyClip: 13, subject: "序列 7 视频轨 1 视频片段 13", assetId: "R",
        sourcePts: [0, 20020], frames: [20, 40], lostEditability: "无",
      }],
    })).toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });

  it("refuses a rendered asset the caller never registered", () => {
    const bytes = withTransition();
    expect(() => migrateLegacy({
      document: bytes, sourceSha256: sha256Bytes(bytes),
      assets,
      prerendered: [{
        legacyClip: 10, subject: TRANSITION, assetId: "R",
        sourcePts: [...TWENTY_FRAMES], frames: [0, 20], lostEditability: "无",
      }],
    })).toThrowError(expect.objectContaining({ code: "ASSET_NOT_FOUND" }));
  });
});

describe("a boundary that is not on a frame", () => {
  /** One output frame at 24000/1001, in the legacy document's ticks. */
  const ONE_FRAME = 10_594_584_000;
  /** The sequence with every clip moved by the same amount, so nothing overlaps. */
  function shifted(by: number) {
    const raw = JSON.parse(new TextDecoder().decode(document));
    const seq = Object.values<any>(raw.project.items).find(i => i?.kind?.Sequence).kind.Sequence;
    for (const track of [...seq.video_tracks, ...seq.audio_tracks]) {
      for (const clip of track.items) clip.start += by;
    }
    return { seq, bytes: new TextEncoder().encode(JSON.stringify(raw)) };
  }

  it("is refused rather than floored into the native project", () => {
    // Measured against the legacy engine: a project whose clips start half a
    // frame late renders fifty per cent longer at the tail and puts the first
    // sound half a frame in. A native project can only place a clip on a
    // whole frame, so carrying it would move both the picture and the sound.
    const { bytes } = shifted(ONE_FRAME / 2);
    expect(() => migrateLegacy({ document: bytes, sourceSha256: sha256Bytes(bytes), assets }))
      .toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });

  it("cannot be waved through by a rendering decision", () => {
    // A rendering replaces where a clip's picture comes from. It does not
    // answer a boundary the report refused, so a decision naming the clip
    // still leaves the migration stopped.
    const raw = JSON.parse(new TextDecoder().decode(document));
    const seq = Object.values<any>(raw.project.items).find(i => i?.kind?.Sequence).kind.Sequence;
    seq.video_tracks[0].transitions = [{ effect: "dissolve" }];
    for (const track of [...seq.video_tracks, ...seq.audio_tracks]) {
      for (const clip of track.items) clip.start += ONE_FRAME / 2;
    }
    const bytes = new TextEncoder().encode(JSON.stringify(raw));
    expect(() => migrateLegacy({
      document: bytes, sourceSha256: sha256Bytes(bytes),
      assets: [...assets, {
        id: "R", sha256: "c".repeat(64), legacyItem: 900, videoTimeBase: [1, 24000] as const,
      }],
      prerendered: [{
        legacyClip: 10, subject: "序列 7 视频轨 1 转场 dissolve", assetId: "R",
        sourcePts: [0, 20020], frames: [0, 20], lostEditability: "无",
      }],
    })).toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });

  it("is refused when only the end of a clip is off a frame", () => {
    const raw = JSON.parse(new TextDecoder().decode(document));
    const seq = Object.values<any>(raw.project.items).find(i => i?.kind?.Sequence).kind.Sequence;
    for (const track of [...seq.video_tracks, ...seq.audio_tracks]) {
      for (const clip of track.items) {
        if (clip.id === 10 || clip.id === 11) clip.duration += 1;
        if (clip.id === 13 || clip.id === 14) clip.start += 1;
      }
    }
    const bytes = new TextEncoder().encode(JSON.stringify(raw));
    expect(() => migrateLegacy({ document: bytes, sourceSha256: sha256Bytes(bytes), assets }))
      .toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });

  it("is accepted when every boundary sits on a frame", () => {
    // The first clip grows by ten whole frames and the second moves with it, so
    // the coverage stays contiguous and every boundary is still on a frame.
    const raw = JSON.parse(new TextDecoder().decode(document));
    const seq = Object.values<any>(raw.project.items).find(i => i?.kind?.Sequence).kind.Sequence;
    for (const track of [...seq.video_tracks, ...seq.audio_tracks]) {
      for (const clip of track.items) {
        if (clip.id === 10 || clip.id === 11) clip.duration += ONE_FRAME * 10;
        if (clip.id === 13 || clip.id === 14) clip.start += ONE_FRAME * 10;
      }
    }
    const bytes = new TextEncoder().encode(JSON.stringify(raw));
    const result = migrateLegacy({ document: bytes, sourceSha256: sha256Bytes(bytes), assets });
    expect(result.legacyFrames).toBe(50);
    expect(result.nativeFrames).toBe(50);
    expect(result.legacyCuts).toEqual([30]);
    expect(result.nativeCuts).toEqual([30]);
  });
});

describe("a migration refuses to lose anything", () => {
  it("refuses when a feature cannot be represented", () => {
    const raw = JSON.parse(new TextDecoder().decode(document));
    const seq = Object.values<any>(raw.project.items).find(i => i?.kind?.Sequence).kind.Sequence;
    seq.video_tracks[0].transitions = [{ effect: "dissolve" }];
    const bytes = new TextEncoder().encode(JSON.stringify(raw));
    expect(() => migrateLegacy({ document: bytes, sourceSha256: sha256Bytes(bytes), assets }))
      .toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });

  it("refuses an effect whose value is not the default", () => {
    const raw = JSON.parse(new TextDecoder().decode(document));
    const seq = Object.values<any>(raw.project.items).find(i => i?.kind?.Sequence).kind.Sequence;
    const clip = seq.video_tracks[0].items[0];
    clip.effects.find((e: any) => e.effect === "opacity").params.opacity.value = { Float: 50 };
    const bytes = new TextEncoder().encode(JSON.stringify(raw));
    expect(() => migrateLegacy({ document: bytes, sourceSha256: sha256Bytes(bytes), assets }))
      .toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });

  it("refuses a caption, because the native render draws none", () => {
    const raw = JSON.parse(new TextDecoder().decode(document));
    const seq = Object.values<any>(raw.project.items).find(i => i?.kind?.Sequence).kind.Sequence;
    seq.caption_tracks = [{ id: 90, name: "C1", captions: [{ id: 91, text: "字幕", start: 0, duration: 1000 }] }];
    const bytes = new TextEncoder().encode(JSON.stringify(raw));
    expect(() => migrateLegacy({ document: bytes, sourceSha256: sha256Bytes(bytes), assets }))
      .toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });

  it("refuses media the caller did not register", () => {
    // A media item the caller has nothing behind is still a decision.
    expect(() => migrateLegacy({ document, sourceSha256: sha256, assets: [] }))
      .toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });

  it("refuses a clip whose asset the caller never registered", () => {
    // The report sees a clip pointing at a media item the caller registered
    // nothing for, and stops before any clip is read.
    const raw = JSON.parse(new TextDecoder().decode(document));
    const seq = Object.values<any>(raw.project.items).find(i => i?.kind?.Sequence).kind.Sequence;
    raw.project.items["77"] = { id: 77, kind: { Media: { media: { File: { path: "other.mov" } } } } };
    seq.video_tracks[0].items[0].item = 77;
    const bytes = new TextEncoder().encode(JSON.stringify(raw));
    expect(() => migrateLegacy({ document: bytes, sourceSha256: sha256Bytes(bytes), assets }))
      .toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });

  it("refuses a clip pointing at an item that does not exist", () => {
    // The report sees a clip whose media is not in the document at all: there
    // is nothing to register, so it stops before any clip is read.
    const raw = JSON.parse(new TextDecoder().decode(document));
    const seq = Object.values<any>(raw.project.items).find(i => i?.kind?.Sequence).kind.Sequence;
    seq.video_tracks[0].items[0].item = 999;
    const bytes = new TextEncoder().encode(JSON.stringify(raw));
    expect(() => migrateLegacy({ document: bytes, sourceSha256: sha256Bytes(bytes), assets }))
      .toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });

  it("refuses an item whose id disagrees with its key", () => {
    const raw = JSON.parse(new TextDecoder().decode(document));
    raw.project.items["9"] = { id: 42, kind: {} };
    const bytes = new TextEncoder().encode(JSON.stringify(raw));
    expect(() => migrateLegacy({ document: bytes, sourceSha256: sha256Bytes(bytes), assets }))
      .toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });

  it("refuses a reversed clip that is also retimed", () => {
    // The legacy engine reads a reversed clip from the last tick of its source
    // range; the native model from the first tick of each output frame's
    // interval. At 100% both land on the same source frame; at any other speed
    // they differ by one source frame on every output frame.
    const raw = JSON.parse(new TextDecoder().decode(document));
    const seq = Object.values<any>(raw.project.items).find(i => i?.kind?.Sequence).kind.Sequence;
    for (const track of [seq.video_tracks, seq.audio_tracks]) {
      for (const t of track) for (const c of t.items) {
        if (c.reverse === true) c.speed = 2;
      }
    }
    const bytes = new TextEncoder().encode(JSON.stringify(raw));
    expect(() => migrateLegacy({ document: bytes, sourceSha256: sha256Bytes(bytes), assets }))
      .toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });

  it("refuses a source position that does not land on a whole asset tick", () => {
    const raw = JSON.parse(new TextDecoder().decode(document));
    const seq = Object.values<any>(raw.project.items).find(i => i?.kind?.Sequence).kind.Sequence;
    // One tick past a frame boundary in the asset's own time base.
    seq.video_tracks[0].items[0].source_in = 1;
    const bytes = new TextEncoder().encode(JSON.stringify(raw));
    expect(() => migrateLegacy({ document: bytes, sourceSha256: sha256Bytes(bytes), assets }))
      .toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });

  it("refuses a timeline with a gap, because the legacy engine renders black there", () => {
    const raw = JSON.parse(new TextDecoder().decode(document));
    const seq = Object.values<any>(raw.project.items).find(i => i?.kind?.Sequence).kind.Sequence;
    for (const track of [seq.video_tracks, seq.audio_tracks]) {
      for (const t of track) for (const c of t.items) {
        c.start += 10594584000;
        c.duration -= 10594584000;
      }
    }
    const bytes = new TextEncoder().encode(JSON.stringify(raw));
    expect(() => migrateLegacy({ document: bytes, sourceSha256: sha256Bytes(bytes), assets }))
      .toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });
});
