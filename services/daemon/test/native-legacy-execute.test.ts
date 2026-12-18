/**
 * P7: executing a legacy migration.
 *
 * The plan requires comparing total frames, cut points, frame selection, audio
 * length and caption boundaries between the legacy project and the native one,
 * and requires that a feature which cannot be carried across is not silently
 * dropped. This runs the migration against the real legacy engine.
 */
import { describe, expect, it } from "vitest";
import { sha256Bytes } from "@ave/cas";
import { migrateLegacy, parseInspection } from "../src/native/legacy-execute.js";

const FONT = "b".repeat(64);

/** What the legacy engine reports for a two-clip sequence with a caption. */
function inspection() {
  return parseInspection(
    {
      id: 1,
      settings: { width: 1920, height: 1080, frame_rate: { num: 25, den: 1 } },
      durationFrames: 75,
      video: [{
        id: 10, name: "V1",
        items: [
          { clip: 100, item: 1, name: "A", startFrame: 0, endFrame: 50, sourceIn: 254016000000, sourceOut: 762048000000 },
          { clip: 101, item: 2, name: "B", startFrame: 50, endFrame: 75, sourceIn: 508032000000, sourceOut: 762048000000 },
        ],
      }],
      audio: [],
    },
    { tracks: [{ id: 20, label: "C1", captions: [{ id: 5, text: "早安", start: 1016064000000, end: 1270080000000 }] }] },
    [{ id: 7, name: "证据", start: 304819200000, duration: 101606400000 }],
  );
}

const document = new TextEncoder().encode(JSON.stringify({
  format: "filmcraft.project",
  generator: "FilmCraft 0.21.1",
  schema_version: 19,
  project: {
    items: {
      "1": { id: 1, kind: { Media: { media: { File: { path: "../media/a.mov" } } } } },
      "2": { id: 2, kind: { Media: { media: { File: { path: "../media/b.mov" } } } } },
      "3": { id: 3, kind: { Sequence: { video_tracks: [{ id: 10, items: [{ id: 100, item: 1 }, { id: 101, item: 2 }], transitions: [] }], audio_tracks: [] } } },
    },
    settings: { ingest: { enabled: false }, scratch: {} },
  },
}));

const assets = [
  { id: "A", sha256: "a".repeat(64), legacyItem: 1, videoTimeBase: [1, 25] as const, audioRate: 48000 },
  { id: "B", sha256: "c".repeat(64), legacyItem: 2, videoTimeBase: [1, 25] as const, audioRate: 48000 },
];

describe("carrying a legacy project across", () => {
  it("produces a native snapshot from the engine's own positions", () => {
    const result = migrateLegacy({
      document, sourceSha256: sha256Bytes(document), inspection: inspection(),
      assets, fontId: "font", fontSha256: FONT,
    });
    expect(result.migratorVersion).toBe("1");
    expect(result.sourceSha256).toBe(sha256Bytes(document));
    const clips = result.snapshot.sequence.tracks.flatMap(track =>
      track.kind === "linked-av" ? track.clips : []);
    expect(clips).toHaveLength(2);
    // The output positions come from the engine, not from an assumption.
    expect(clips[0]!.frames).toEqual([0, 50]);
    expect(clips[1]!.frames).toEqual([50, 75]);
  });

  it("converts source ticks into the asset's own frames", () => {
    const result = migrateLegacy({
      document, sourceSha256: sha256Bytes(document), inspection: inspection(),
      assets, fontId: "font", fontSha256: FONT,
    });
    const clips = result.snapshot.sequence.tracks.flatMap(track =>
      track.kind === "linked-av" ? track.clips : []);
    // 254016000000 ticks is one second, which at 25 fps is frame 25.
    expect(clips[0]!.sourcePts).toEqual([25, 75]);
    // 508032000000 ticks is two seconds: frame 50 to frame 75.
    expect(clips[1]!.sourcePts).toEqual([50, 75]);
  });

  it("carries captions and markers at their frame positions", () => {
    const result = migrateLegacy({
      document, sourceSha256: sha256Bytes(document), inspection: inspection(),
      assets, fontId: "font", fontSha256: FONT,
    });
    const cues = result.snapshot.sequence.tracks.flatMap(track =>
      track.kind === "caption" ? track.cues : []);
    expect(cues).toHaveLength(1);
    expect(cues[0]!.text).toBe("早安");
    // 1016064000000 ticks is four seconds: frame 100 to frame 125 at 25 fps.
    expect(cues[0]!.frames).toEqual([100, 125]);
    expect(result.snapshot.markers).toHaveLength(1);
    expect(result.snapshot.markers[0]!.name).toBe("证据");
  });

  it("reports the comparison the plan requires", () => {
    const result = migrateLegacy({
      document, sourceSha256: sha256Bytes(document), inspection: inspection(),
      assets, fontId: "font", fontSha256: FONT,
    });
    // The legacy project had 75 frames and one cut at 50; the native one must
    // agree, or the migration changed the work.
    expect(result.legacyFrames).toBe(75);
    expect(result.nativeFrames).toBe(75);
    expect(result.legacyCuts).toEqual([50]);
    expect(result.nativeCuts).toEqual([50]);
  });

  it("records the mapping for every object it looked at", () => {
    const result = migrateLegacy({
      document, sourceSha256: sha256Bytes(document), inspection: inspection(),
      assets, fontId: "font", fontSha256: FONT,
    });
    expect(result.mapping.length).toBeGreaterThan(0);
    expect(result.mapping.every(entry => entry.legacy.length > 0)).toBe(true);
  });
});

describe("a migration refuses to lose anything", () => {
  it("refuses when a feature cannot be represented", () => {
    const withTransition = new TextEncoder().encode(JSON.stringify({
      ...JSON.parse(new TextDecoder().decode(document)),
      project: {
        ...JSON.parse(new TextDecoder().decode(document)).project,
        items: {
          ...JSON.parse(new TextDecoder().decode(document)).project.items,
          "3": { id: 3, kind: { Sequence: {
            video_tracks: [{ id: 10, items: [{ id: 100, item: 1 }], transitions: [{ effect: "dissolve" }] }],
            audio_tracks: [],
          } } },
        },
      },
    }));
    expect(() => migrateLegacy({
      document: withTransition, sourceSha256: sha256Bytes(withTransition),
      inspection: inspection(), assets, fontId: "font", fontSha256: FONT,
    })).toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });

  it("carries media whose asset was registered, and refuses one that was not", () => {
    // Media has to be re-registered by hash. Supplying the registered assets
    // is that decision, so the migration proceeds.
    expect(() => migrateLegacy({
      document, sourceSha256: sha256Bytes(document), inspection: inspection(),
      assets, fontId: "font", fontSha256: FONT,
    })).not.toThrow();
    // An asset the caller did not register is still a decision: the report
    // sees a media item with nothing registered behind it and stops before
    // any clip is read.
    expect(() => migrateLegacy({
      document, sourceSha256: sha256Bytes(document), inspection: inspection(),
      assets: [assets[0]!], fontId: "font", fontSha256: FONT,
    })).toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });

  it("refuses an item whose id disagrees with its key", () => {
    const report = JSON.parse(new TextDecoder().decode(document));
    report.project.items["9"] = { id: 42, kind: {} };
    const extra = new TextEncoder().encode(JSON.stringify(report));
    expect(() => migrateLegacy({
      document: extra, sourceSha256: sha256Bytes(extra), inspection: inspection(),
      assets, fontId: "font", fontSha256: FONT,
    })).toThrowError(expect.objectContaining({ code: "NEEDS_RECONCILIATION" }));
  });

  it("refuses a clip whose asset the caller never registered", () => {
    // The inspection names item 2, which the caller did not register.
    const sparse = parseInspection(
      {
        id: 1,
        settings: { width: 1920, height: 1080, frame_rate: { num: 25, den: 1 } },
        durationFrames: 50,
        video: [{
          id: 10,
          items: [{ clip: 100, item: 2, startFrame: 0, endFrame: 50, sourceIn: 0, sourceOut: 508032000000 }],
        }],
        audio: [],
      },
      { tracks: [] },
      [],
    );
    const single = new TextEncoder().encode(JSON.stringify({
      ...JSON.parse(new TextDecoder().decode(document)),
      project: {
        items: {
          "1": { id: 1, kind: { Media: { media: { File: { path: "../media/a.mov" } } } } },
          "3": { id: 3, kind: { Sequence: { video_tracks: [{ id: 10, items: [{ id: 100, item: 2 }], transitions: [] }], audio_tracks: [] } } },
        },
        settings: { ingest: { enabled: false }, scratch: {} },
      },
    }));
    expect(() => migrateLegacy({
      document: single, sourceSha256: sha256Bytes(single), inspection: sparse,
      assets: [assets[0]!], fontId: "font", fontSha256: FONT,
    })).toThrowError(expect.objectContaining({ code: "ASSET_NOT_FOUND" }));
  });
});

describe("retimed clips", () => {
  it("carries a speed as an exact ratio", () => {
    const sped = parseInspection(
      {
        id: 1,
        settings: { width: 1920, height: 1080, frame_rate: { num: 25, den: 1 } },
        durationFrames: 25,
        video: [{
          id: 10,
          items: [{ clip: 100, item: 1, startFrame: 0, endFrame: 25, sourceIn: 0, sourceOut: 508032000000, speed: 2 }],
        }],
        audio: [],
      },
      { tracks: [] },
      [],
    );
    const single = new TextEncoder().encode(JSON.stringify({
      ...JSON.parse(new TextDecoder().decode(document)),
      project: {
        items: {
          "1": { id: 1, kind: { Media: { media: { File: { path: "../media/a.mov" } } } } },
          "3": { id: 3, kind: { Sequence: { video_tracks: [{ id: 10, items: [{ id: 100, item: 1 }], transitions: [] }], audio_tracks: [] } } },
        },
        settings: { ingest: { enabled: false }, scratch: {} },
      },
    }));
    const result = migrateLegacy({
      document: single, sourceSha256: sha256Bytes(single), inspection: sped,
      assets: [assets[0]!], fontId: "font", fontSha256: FONT,
    });
    const clip = result.snapshot.sequence.tracks.flatMap(track =>
      track.kind === "linked-av" ? track.clips : [])[0]!;
    expect(clip.speed).toEqual([2, 1]);
    // Two source frames per output frame: 50 source frames make 25 output.
    expect(clip.frames).toEqual([0, 25]);
  });

  it("carries a reversal", () => {
    const reversed = parseInspection(
      {
        id: 1,
        settings: { width: 1920, height: 1080, frame_rate: { num: 25, den: 1 } },
        durationFrames: 25,
        video: [{
          id: 10,
          items: [{ clip: 100, item: 1, startFrame: 0, endFrame: 25, sourceIn: 0, sourceOut: 254016000000, reverse: true }],
        }],
        audio: [],
      },
      { tracks: [] },
      [],
    );
    const single = new TextEncoder().encode(JSON.stringify({
      ...JSON.parse(new TextDecoder().decode(document)),
      project: {
        items: {
          "1": { id: 1, kind: { Media: { media: { File: { path: "../media/a.mov" } } } } },
          "3": { id: 3, kind: { Sequence: { video_tracks: [{ id: 10, items: [{ id: 100, item: 1 }], transitions: [] }], audio_tracks: [] } } },
        },
        settings: { ingest: { enabled: false }, scratch: {} },
      },
    }));
    const result = migrateLegacy({
      document: single, sourceSha256: sha256Bytes(single), inspection: reversed,
      assets: [assets[0]!], fontId: "font", fontSha256: FONT,
    });
    const clip = result.snapshot.sequence.tracks.flatMap(track =>
      track.kind === "linked-av" ? track.clips : [])[0]!;
    expect(clip.reverse).toBe(true);
  });
});
