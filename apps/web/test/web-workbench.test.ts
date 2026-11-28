import { describe, expect, it } from "vitest";
import {
  buildSingleTrimDraft,
  clampTrimWindow,
  describeAssetMeta,
  formatBytes,
  formatTimecode,
  parseComposerCommand,
  readTrimRange,
  secondsToCleanString,
} from "../src/workbench-state.js";

describe("@ave/web workbench", () => {
  it("builds single-trim EditPlanDraftV1 with rational time and ffmpeg backend", () => {
    const hash = "a".repeat(64);
    const draft = buildSingleTrimDraft(
      {
        protocolVersion: "1",
        projectId: "proj-1",
        title: "Test",
        revision: "1",
        baseAssetManifestHash: hash,
        assets: [],
        plans: [],
        approvals: [],
        jobs: [],
        objectEdits: [],
        latestSeq: "0",
      },
      {
        assetId: "asset-1",
        original: { sha256: hash, bytes: "100", mediaType: "video/mp4" },
        displayName: "clip.mp4",
        streams: [
          {
            streamUid: "stream:0",
            streamIndex: 0,
            kind: "video",
            codec: "h264",
            timeBase: { num: "1", den: "25" },
            disposition: {},
          },
        ],
        presentationIndex: { sha256: hash, bytes: "10", mediaType: "application/json" },
        probe: { sha256: hash, bytes: "10", mediaType: "application/json" },
        sourceNeverWritable: true,
      },
      readTrimRange("0", "2"),
      "Keep 2s",
    );

    expect(draft.preferredDeterministicBackendId).toBe("ffmpeg");
    expect(draft.trimOperations[0]!.recordRange.duration).toEqual({ num: "2", den: "1" });
    expect(() =>
      buildSingleTrimDraft(
        {
          protocolVersion: "1",
          projectId: "proj-1",
          title: "Test",
          revision: "1",
          baseAssetManifestHash: hash,
          assets: [],
          plans: [],
          approvals: [],
          jobs: [],
          objectEdits: [],
          latestSeq: "0",
        },
        {
          assetId: "asset-1",
          original: { sha256: hash, bytes: "100", mediaType: "video/mp4" },
          displayName: "clip.mp4",
          streams: [],
          presentationIndex: { sha256: hash, bytes: "10", mediaType: "application/json" },
          probe: { sha256: hash, bytes: "10", mediaType: "application/json" },
          sourceNeverWritable: true,
        },
        readTrimRange("0", "1"),
        "bad",
      ),
    ).toThrow();
  });

  it("preserves decimal seconds without floating-point conversion", () => {
    expect(readTrimRange(".25", "2.0020")).toEqual({
      start: { num: "25", den: "100" },
      duration: { num: "2002", den: "1000" },
    });
    expect(() => readTrimRange("-1", "2")).toThrow();
    expect(() => readTrimRange("0", "0.00")).toThrow();
  });

  it("formats SMPTE timecodes, byte sizes, and clamps timeline trim handles safely", () => {
    expect(formatTimecode(0, 25)).toBe("00:00:00:00");
    expect(formatTimecode(62.4, 25)).toBe("00:01:02:10");
    expect(formatTimecode(-3, 30)).toBe("00:00:00:00");
    expect(formatBytes("934610")).toBe("912.7 KB");
    expect(formatBytes(2 * 1024 * 1024)).toBe("2.00 MB");
    expect(secondsToCleanString(1.2500001)).toBe("1.25");
    expect(clampTrimWindow(-1, 10, 4)).toEqual({ start: 0, duration: 4 });
    expect(clampTrimWindow(3.5, 2, 4)).toEqual({ start: 3.5, duration: 0.5 });
  });

  it("parses Agent composer slash commands and summarizes asset metadata", () => {
    expect(parseComposerCommand("/trim 0.5 1.5 保留精彩片段")).toEqual({
      kind: "trim",
      start: "0.5",
      duration: "1.5",
      intent: "保留精彩片段",
    });
    expect(parseComposerCommand("/cuts")).toEqual({ kind: "cuts" });
    expect(parseComposerCommand("/waveform")).toEqual({ kind: "waveform" });
    expect(parseComposerCommand("/object")).toEqual({ kind: "object" });
    expect(parseComposerCommand("帮我保留前两秒")).toEqual({
      kind: "prompt",
      text: "帮我保留前两秒",
    });

    const hash = "b".repeat(64);
    const meta = describeAssetMeta(
      {
        assetId: "a1",
        original: { sha256: hash, bytes: "1000", mediaType: "video/mp4" },
        displayName: "demo.mp4",
        streams: [
          {
            streamUid: "v0",
            streamIndex: 0,
            kind: "video",
            codec: "h264",
            width: 1920,
            height: 1080,
            averageRate: { num: "30000", den: "1001" },
            timeBase: { num: "1", den: "30000" },
            disposition: {},
          },
          {
            streamUid: "a0",
            streamIndex: 1,
            kind: "audio",
            codec: "aac",
            timeBase: { num: "1", den: "48000" },
            disposition: {},
          },
        ],
        presentationIndex: { sha256: hash, bytes: "10", mediaType: "application/json" },
        probe: { sha256: hash, bytes: "10", mediaType: "application/json" },
        sourceNeverWritable: true,
      },
      null,
    );
    expect(meta.width).toBe(1920);
    expect(meta.height).toBe(1080);
    expect(meta.fps).toBeCloseTo(29.97, 2);
    expect(meta.videoCodec).toBe("h264");
    expect(meta.audioCodec).toBe("aac");
  });
});
