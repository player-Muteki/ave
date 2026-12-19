/**
 * Regression suite covering post-P7 hardening & runtime wiring fixes:
 * - Euclidean floor (div_euclid) in legacy-time.ts
 * - sample_aspect_ratio parsing in media-entry.ts
 * - expectedOf wantsAudio parity across all 7 audio encodings in deliver.ts
 * - composite graph (graphic layers + SRT captions + CAS path boundary) & ratio gain parsing in execute.ts
 * - ReviewBook evidence.ts / review-state.ts enforcement gate
 * - NativeProjectService Scheduler / RenderCache / pixelweaveCapabilities wiring
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import type { RenderPlan } from "@ave/ave-engine";
import { frameOf, LEGACY_TICKS_PER_SECOND } from "../src/native/legacy-time.js";
import { describeMedia } from "../src/native/media-entry.js";
import { expectedOf } from "../src/native/deliver.js";
import { buildCaptionsSrt, buildCompositeGraph, parseRatio } from "../src/native/execute.js";
import { NativeProjectService } from "../src/native/service.js";
import { Scheduler } from "../src/native/scheduler.js";
import { RenderCache } from "../src/native/cache.js";
import { Store } from "../src/store.js";
import { ReviewBook } from "../src/review.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function basePlan(overrides: Partial<RenderPlan> = {}): RenderPlan {
  return {
    frames: [0, 50],
    profile: { kind: "master", width: 1280, height: 720, fps: [25, 1] },
    encoding: { kind: "h264", quality: 80, audio: "aac" },
    frameSources: [],
    layers: [],
    captions: [],
    audio: [{
      clipId: "c1",
      assetId: "a1",
      sourceSamples: ["0", "96000"],
      outputSamples: ["0", "96000"],
      sourceChannels: 2,
    }],
    sampleRange: ["0", "96000"],
    digest: "a".repeat(64),
    ...overrides,
  };
}

describe("Batch A/B/C hardening & wiring regressions", () => {
  it("computes Euclidean floor (div_euclid) for negative ticks in frameOf", () => {
    const oneFrameAt25 = LEGACY_TICKS_PER_SECOND / 25n;
    expect(frameOf(0n, 25, 1)).toBe(0);
    expect(frameOf(oneFrameAt25 - 1n, 25, 1)).toBe(0);
    expect(frameOf(oneFrameAt25, 25, 1)).toBe(1);
    // Negative ticks with non-zero remainder must floor toward -infinity, not truncate toward 0.
    expect(frameOf(-1n, 25, 1)).toBe(-1);
    expect(frameOf(-oneFrameAt25, 25, 1)).toBe(-1);
    expect(frameOf(-oneFrameAt25 - 1n, 25, 1)).toBe(-2);
  });

  it("parses sample_aspect_ratio in describeMedia and falls back to [1, 1]", () => {
    const info = {
      format: "mp4", duration: 2, frames: 50, width: 720, height: 576,
      fps: { num: 25, den: 1 }, timeBase: { num: 1, den: 25 },
      video: true, audio: false, sampleRate: 0, streams: [],
    };
    const anamorphic = describeMedia(info, {
      streams: [{ codec_type: "video", width: 720, height: 576, sample_aspect_ratio: "16:15", time_base: "1/25" }],
    });
    expect(anamorphic.geometry?.pixelAspect).toEqual([16, 15]);

    const fallback = describeMedia(info, {
      streams: [{ codec_type: "video", width: 720, height: 576, sample_aspect_ratio: "0:1", time_base: "1/25" }],
    });
    expect(fallback.geometry?.pixelAspect).toEqual([1, 1]);
  });

  it("matches expectedOf audio expectation across all 7 audio-capable encodings", () => {
    expect(expectedOf(basePlan({ encoding: { kind: "h264", quality: 80, audio: "aac" } })).audio).toBe(true);
    expect(expectedOf(basePlan({ encoding: { kind: "hevc", quality: 80, audio: "aac" } })).audio).toBe(true);
    expect(expectedOf(basePlan({ encoding: { kind: "prores", profile: "standard", audio: "pcm" } })).audio).toBe(true);
    expect(expectedOf(basePlan({ encoding: { kind: "lossless", audio: "pcm" } })).audio).toBe(true);
    expect(expectedOf(basePlan({ encoding: { kind: "pcm", rate: 48000 } })).audio).toBe(true);
    expect(expectedOf(basePlan({ encoding: { kind: "wav", rate: 48000 } })).audio).toBe(true);
    expect(expectedOf(basePlan({ encoding: { kind: "flac", rate: 48000 } })).audio).toBe(true);
    expect(expectedOf(basePlan({ encoding: { kind: "hevc", quality: 80, audio: "none" } })).audio).toBe(false);
    expect(expectedOf(basePlan({ encoding: { kind: "prores", profile: "lt", audio: "none" } })).audio).toBe(false);
  });

  it("parses exact ratio strings for audio gain and layer opacity", () => {
    expect(parseRatio("1/2")).toBeCloseTo(0.5);
    expect(parseRatio("3/2")).toBeCloseTo(1.5);
    expect(parseRatio("0")).toBe(0);
    expect(parseRatio(undefined, 1)).toBe(1);
    expect(parseRatio("invalid", 1)).toBe(1);
  });

  it("builds SRT subtitles and deterministic composite graph for graphic layers and captions", () => {
    const planWithOverlays = basePlan({
      frames: [25, 75],
      layers: [{
        kind: "graphic",
        id: "overlay-1",
        order: 2,
        opacity: "1/2",
        frames: [30, 60],
        source: { assetId: "png-1", sourceBounds: [100, 50, 200, 100] },
      }],
      captions: [{
        id: "cap-1",
        text: "你好世界",
        fontId: "font-1",
        frames: [25, 50],
      }],
    });

    const srt = buildCaptionsSrt(planWithOverlays);
    expect(srt).toContain("00:00:00,000 --> 00:00:01,000");
    expect(srt).toContain("你好世界");

    const sources = new Map([["png-1", "/tmp/cas/objects/ab/abcdef"]]);
    const graph = buildCompositeGraph(planWithOverlays, sources, 2, "/tmp/stage/captions.srt");
    expect(graph.extraInputArgs).toEqual(["-i", "/tmp/cas/objects/ab/abcdef"]);
    expect(graph.filterArgs[0]).toBe("-filter_complex");
    expect(graph.filterArgs[1]).toContain("colorchannelmixer=aa=0.500000");
    expect(graph.filterArgs[1]).toContain("overlay=x=100:y=50:enable='between(n,5,34)'");
    expect(graph.filterArgs[1]).toContain("subtitles='/tmp/stage/captions.srt'");
    expect(graph.videoMap).toBe("[vcap]");

    // Rejects graphic layer assets outside CAS /objects/
    expect(() => buildCompositeGraph(
      planWithOverlays,
      new Map([["png-1", "/etc/passwd"]]),
      2,
    )).toThrowError(/内容库/);
  });

  it("wires Scheduler, RenderCache, and PixelWeave capabilities into NativeProjectService", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ave-svc-wire-"));
    tempDirs.push(dir);
    const db = new DatabaseSync(join(dir, "ave.db"));
    const cas = new ContentAddressedStore(join(dir, "cas"));
    const scheduler = new Scheduler();
    const cache = new RenderCache(join(dir, "cache"), cas, "test-engine-1");
    const service = new NativeProjectService(db, cas, join(dir, "stage"), { scheduler, cache });

    const pw = await service.pixelweaveCapabilities();
    expect(pw.available).toBe(false);
    await service.drain();
    db.close();
  });

  it("enforces evidence.ts and review-state.ts gates in ReviewBook", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ave-review-wire-"));
    tempDirs.push(dir);
    const store = new Store(dir);
    const cas = new ContentAddressedStore(join(dir, "cas"));
    const book = new ReviewBook(store, cas);

    book.recordEvidence("proj-1", "turn-1", {
      id: "ev-still-1",
      kind: "still",
      revision: "rev-1",
      frames: [10, 11],
      observed: [10],
    });
    book.recordFinding("proj-1", {
      id: "find-1",
      revision: "rev-1",
      subject: "clip-1",
      frames: [10, 20],
      text: "转场处出现跳帧",
      evidence: ["ev-still-1"],
      resolved: false,
    });

    const gate = book.evaluateGate(
      "proj-1",
      "rev-1",
      {
        revision: "rev-1",
        outcome: "continue",
        checks: [],
        evidence: ["ev-still-1"],
        spent: { operations: 1, renderSeconds: 1, evidenceFrames: 1 },
      },
      { operations: 10, renderSeconds: 60, evidenceFrames: 100 },
      "rev-0",
    );
    expect(gate.passed).toBe(false);
    expect(gate.report?.openFindings).toHaveLength(1);
    expect(gate.report?.missingEvidence.length).toBeGreaterThan(0);
    store.close();
  });
});
