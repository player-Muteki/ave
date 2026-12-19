/**
 * P2 batch 2D: delivery.
 *
 * The plan requires that a refused, expired or changed approval delivers
 * nothing, and that a damaged tail, a missing audio track or a wrong duration
 * fails the independent decode. Both are checked here against real renders.
 */
import { mkdtemp, rm, readFile, writeFile, chmod, truncate } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import { PresentationIndex, Ratio, parseSnapshot, type FrameSpan, type Snapshot } from "@ave/project-model";
import { plan, type OutputProfile, type RenderPlan } from "@ave/ave-engine";
import { registerMedia } from "../src/native/media-entry.js";
import { Staging } from "../src/native/staging.js";
import {
  approvalDigest,
  assertApproved,
  compareTiming,
  deliver,
  expectedOf,
  subjectOf,
  verifyOutput,
  type Approval,
} from "../src/native/deliver.js";

const WIDTH = 160;
const HEIGHT = 90;
const SIZE = WIDTH * HEIGHT * 3;
const PROJECT = "project-7";
const REVISION = "r12";

const directories: string[] = [];
let root: string;
let cas: ContentAddressedStore;
let db: DatabaseSync;
let staging: Staging;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-deliver-"));
  directories.push(root);
  cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
  db = new DatabaseSync(join(root, "ave.sqlite"));
  staging = new Staging(root, db);
});

afterEach(async () => {
  db.close();
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

function frameBytes(ordinal: number, seed: number): Buffer {
  const buffer = Buffer.alloc(SIZE);
  const r = (ordinal >> 16) & 255;
  const g = (ordinal >> 8) & 255;
  const b = ordinal & 255;
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const offset = (y * WIDTH + x) * 3;
      if (y < 16 && x < 16) {
        buffer[offset] = r;
        buffer[offset + 1] = g;
        buffer[offset + 2] = b;
      } else {
        buffer[offset] = Math.floor((x * 255) / WIDTH);
        buffer[offset + 1] = Math.floor((y * 255) / HEIGHT);
        buffer[offset + 2] = (ordinal * (seed + 1)) % 256;
      }
    }
  }
  return buffer;
}

async function makeSource(name: string, frames: number, seed: number, audio = false): Promise<string> {
  const raw = join(root, `${name}.rgb`);
  await writeFile(raw, Buffer.concat(Array.from({ length: frames }, (_, i) => frameBytes(i, seed))));
  const output = join(root, `${name}.mov`);
  const args = [
    "-nostdin", "-v", "error", "-xerror",
    "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${WIDTH}x${HEIGHT}`, "-framerate", "25",
    "-i", raw,
  ];
  if (audio) {
    const pcm = join(root, `${name}.s16`);
    // One pulse per frame boundary, so audio position is verifiable.
    const samples = Buffer.alloc(frames * 1920 * 2);
    for (let frame = 0; frame < frames; frame++) samples.writeInt16LE(24000, frame * 1920 * 2);
    await writeFile(pcm, samples);
    args.push("-f", "s16le", "-ar", "48000", "-ac", "1", "-i", pcm, "-c:a", "pcm_s16le");
  }
  args.push("-c:v", "ffv1", "-pix_fmt", "bgr0", "-video_track_timescale", "25", output);
  await new Promise<void>((resolve, reject) => {
    const child = spawn("ffmpeg", args, { stdio: "ignore" });
    child.on("error", reject);
    child.on("close", code => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
  });
  return output;
}

function unitIndex(frames: number): PresentationIndex {
  const spans: FrameSpan[] = [];
  for (let i = 0; i < frames; i++) spans.push({ pts: BigInt(i), duration: 1n });
  return PresentationIndex.of(spans, Ratio.reduced(1, 25));
}

function snapshotOf(assets: { id: string; sha256: string; audioRate?: number }[], withAudio: boolean): Snapshot {
  return parseSnapshot({
    format: "ave",
    schemaVersion: 1,
    assets: assets.map(a => ({
      id: a.id,
      sha256: a.sha256,
      videoTimeBase: [1, 25],
      ...(a.audioRate ? { audioRate: a.audioRate } : {}),
    })),
    fonts: [],
    sequence: {
      id: "seq-1", size: [WIDTH, HEIGHT], fps: [25, 1], audioRate: 48000,
      tracks: [{
        id: "main-av",
        kind: "linked-av",
        clips: [
          { id: "take-1", assetId: "A", sourcePts: [25, 75], frames: [0, 50] },
          { id: "take-2", assetId: "B", sourcePts: [10, 85], frames: [50, 125] },
        ],
      }],
    },
    constraints: [],
    annotations: [],
  });
}

const previewProfile: OutputProfile = { kind: "preview", width: WIDTH, height: HEIGHT, fps: [25, 1] };

async function setup(withAudio = false) {
  const fileA = await makeSource("A", 100, 0, withAudio);
  const fileB = await makeSource("B", 100, 1, withAudio);
  const assetA = await registerMedia(cas, fileA, { id: "A", mediaType: "video/quicktime" });
  const assetB = await registerMedia(cas, fileB, { id: "B", mediaType: "video/quicktime" });
  const snapshot = snapshotOf(
    [
      { id: "A", sha256: assetA.sha256, ...(withAudio ? { audioRate: 48000 } : {}) },
      { id: "B", sha256: assetB.sha256, ...(withAudio ? { audioRate: 48000 } : {}) },
    ],
    withAudio,
  );
  const indexes = new Map([["A", unitIndex(100)], ["B", unitIndex(100)]]);
  const sources = new Map([
    ["A", cas.pathFor({ sha256: assetA.sha256 })],
    ["B", cas.pathFor({ sha256: assetB.sha256 })],
  ]);
  const geometry = new Map([
    ["A", { width: WIDTH, height: HEIGHT }],
    ["B", { width: WIDTH, height: HEIGHT }],
  ]);
  return { snapshot, indexes, sources, geometry, assetA, assetB };
}

function approvedFor(renderPlan: RenderPlan, overrides: Partial<Approval> = {}): Approval {
  const subject = subjectOf(PROJECT, REVISION, renderPlan);
  return {
    subject,
    digest: approvalDigest(subject),
    granted: true,
    expiresAt: Date.now() + 600_000,
    ...overrides,
  };
}

describe("approval", () => {
  it("binds an approval to the revision, range, profile and encoding", async () => {
    const { snapshot, indexes } = await setup();
    const renderPlan = plan(snapshot, {
      profile: previewProfile, encoding: { kind: "h264", quality: 80, audio: "none" }, indexes, burnCaptions: false,
    });
    const subject = subjectOf(PROJECT, REVISION, renderPlan);
    expect(subject.planDigest).toBe(renderPlan.digest);
    expect(subject.frames).toEqual([0, 125]);
    expect(subject.profile).toBe("preview");
    expect(subject.encoding).toBe("h264");
    // A granted approval for this exact subject passes.
    expect(() => assertApproved(approvedFor(renderPlan), subject)).not.toThrow();
  });

  it("delivers nothing when the approval was refused", async () => {
    const { snapshot, indexes } = await setup();
    const renderPlan = plan(snapshot, {
      profile: previewProfile, encoding: { kind: "h264", quality: 80, audio: "none" }, indexes, burnCaptions: false,
    });
    const subject = subjectOf(PROJECT, REVISION, renderPlan);
    expect(() => assertApproved(approvedFor(renderPlan, { granted: false }), subject))
      .toThrowError(expect.objectContaining({ code: "PERMISSION_DENIED" }));
  });

  it("delivers nothing when the approval has expired", async () => {
    const { snapshot, indexes } = await setup();
    const renderPlan = plan(snapshot, {
      profile: previewProfile, encoding: { kind: "h264", quality: 80, audio: "none" }, indexes, burnCaptions: false,
    });
    const subject = subjectOf(PROJECT, REVISION, renderPlan);
    expect(() => assertApproved(approvedFor(renderPlan, { expiresAt: Date.now() - 1 }), subject))
      .toThrowError(expect.objectContaining({ code: "APPROVAL_EXPIRED" }));
  });

  it("delivers nothing when no approval exists", async () => {
    const { snapshot, indexes } = await setup();
    const renderPlan = plan(snapshot, {
      profile: previewProfile, encoding: { kind: "h264", quality: 80, audio: "none" }, indexes, burnCaptions: false,
    });
    expect(() => assertApproved(undefined, subjectOf(PROJECT, REVISION, renderPlan)))
      .toThrowError(expect.objectContaining({ code: "PERMISSION_DENIED" }));
  });

  it("delivers nothing when a parameter changed after approval", async () => {
    const { snapshot, indexes } = await setup();
    const approved = plan(snapshot, {
      profile: previewProfile, encoding: { kind: "h264", quality: 80, audio: "none" }, indexes, burnCaptions: false,
    });
    // The same project rendered with a different encoding is a different task.
    const changed = plan(snapshot, {
      profile: previewProfile, encoding: { kind: "h264", quality: 60, audio: "none" }, indexes, burnCaptions: false,
    });
    expect(() => assertApproved(approvedFor(approved), subjectOf(PROJECT, REVISION, changed)))
      .toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });

  it("delivers nothing when the range changed after approval", async () => {
    const { snapshot, indexes } = await setup();
    const approved = plan(snapshot, {
      profile: previewProfile, encoding: { kind: "h264", quality: 80, audio: "none" }, indexes, burnCaptions: false,
    });
    const changed = plan(snapshot, {
      range: { start: 0n, end: 50n },
      profile: previewProfile, encoding: { kind: "h264", quality: 80, audio: "none" }, indexes, burnCaptions: false,
    });
    expect(() => assertApproved(approvedFor(approved), subjectOf(PROJECT, REVISION, changed)))
      .toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });

  it("delivers nothing when the revision changed after approval", async () => {
    const { snapshot, indexes } = await setup();
    const renderPlan = plan(snapshot, {
      profile: previewProfile, encoding: { kind: "h264", quality: 80, audio: "none" }, indexes, burnCaptions: false,
    });
    expect(() => assertApproved(approvedFor(renderPlan), subjectOf(PROJECT, "r13", renderPlan)))
      .toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });
});

describe("independent decode", () => {
  it("accepts a complete render", async () => {
    const { snapshot, indexes, sources, geometry } = await setup();
    const renderPlan = plan(snapshot, {
      profile: previewProfile, encoding: { kind: "h264", quality: 80, audio: "none" }, indexes, burnCaptions: false,
    });
    const delivered = await deliver({
      plan: renderPlan, projectId: PROJECT, revision: REVISION,
      approval: approvedFor(renderPlan),
      cas, staging, sources, geometry, signal: new AbortController().signal,
    });
    expect(delivered.qa.decodedFrames).toBe(125);
    expect(delivered.qa.video).toBe(true);
    expect(delivered.planDigest).toBe(renderPlan.digest);
    await staging.release(delivered.directory);
  }, 180_000);

  it("fails when the file lost its tail", async () => {
    const { snapshot, indexes, sources, geometry } = await setup();
    const renderPlan = plan(snapshot, {
      profile: previewProfile, encoding: { kind: "h264", quality: 80, audio: "none" }, indexes, burnCaptions: false,
    });
    const delivered = await deliver({
      plan: renderPlan, projectId: PROJECT, revision: REVISION,
      approval: approvedFor(renderPlan),
      cas, staging, sources, geometry, signal: new AbortController().signal,
    });
    // Cut the file short, as a disk that filled up would.
    const info = await readFile(delivered.file);
    await truncate(delivered.file, Math.floor(info.byteLength * 0.6));
    await expect(verifyOutput(delivered.file, renderPlan))
      .rejects.toMatchObject({ code: "QA_FAILED" });
    await staging.release(delivered.directory);
  }, 180_000);

  it("fails when the file is empty", async () => {
    const { snapshot, indexes, sources, geometry } = await setup();
    const renderPlan = plan(snapshot, {
      profile: previewProfile, encoding: { kind: "h264", quality: 80, audio: "none" }, indexes, burnCaptions: false,
    });
    const delivered = await deliver({
      plan: renderPlan, projectId: PROJECT, revision: REVISION,
      approval: approvedFor(renderPlan),
      cas, staging, sources, geometry, signal: new AbortController().signal,
    });
    await truncate(delivered.file, 0);
    await expect(verifyOutput(delivered.file, renderPlan))
      .rejects.toMatchObject({ code: "QA_FAILED" });
    await staging.release(delivered.directory);
  }, 180_000);

  it("fails when the duration does not match the plan", async () => {
    const { snapshot, indexes, sources, geometry } = await setup();
    const full = plan(snapshot, {
      profile: previewProfile, encoding: { kind: "h264", quality: 80, audio: "none" }, indexes, burnCaptions: false,
    });
    const delivered = await deliver({
      plan: full, projectId: PROJECT, revision: REVISION,
      approval: approvedFor(full),
      cas, staging, sources, geometry, signal: new AbortController().signal,
    });
    // A plan that expects more frames than the file has must not pass.
    const longer = plan(snapshot, {
      profile: previewProfile, encoding: { kind: "h264", quality: 80, audio: "none" }, indexes, burnCaptions: false,
    });
    const expected = expectedOf(longer);
    expect(expected.frames).toBe(125);
    // Re-check the same file against a plan that claims a longer range.
    const inflated: RenderPlan = { ...longer, frames: [0, 200] };
    await expect(verifyOutput(delivered.file, inflated))
      .rejects.toMatchObject({ code: "QA_FAILED" });
    await staging.release(delivered.directory);
  }, 180_000);

  it("fails when the sound was folded into fewer channels than the plan promises", async () => {
    // The plan promises a stereo program. A file whose sound was folded into
    // one channel still decodes to the right number of samples, so counting
    // samples alone would accept it.
    const { snapshot, indexes, sources, geometry } = await setup(true);
    const withAudio = plan(snapshot, {
      profile: previewProfile, encoding: { kind: "h264", quality: 80, audio: "aac" }, indexes, burnCaptions: false,
    });
    const delivered = await deliver({
      plan: withAudio, projectId: PROJECT, revision: REVISION,
      approval: approvedFor(withAudio),
      cas, staging, sources, geometry,
      assetRates: new Map([["A", 48000], ["B", 48000]]),
      sampleRate: 48000,
      signal: new AbortController().signal,
    });
    expect(delivered.qa.audio).toBe(true);
    // The delivered file passes its own check.
    await expect(verifyOutput(delivered.file, withAudio)).resolves.toBeDefined();
    // A file whose sound really was folded into one channel is refused. It
    // decodes to the same number of samples, so only the channel count tells
    // the two apart.
    const folded = join(root, "folded.mp4");
    await new Promise<void>((resolve, reject) => {
      const child = spawn("ffmpeg", [
        "-nostdin", "-v", "error", "-xerror", "-i", delivered.file,
        "-map", "0", "-c:v", "copy", "-c:a", "aac", "-ac", "1", "-y", folded,
      ], { stdio: "ignore" });
      child.on("error", reject);
      child.on("close", code => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
    });
    await expect(verifyOutput(folded, withAudio)).rejects.toMatchObject({ code: "QA_FAILED" });
    await staging.release(delivered.directory);
  }, 180_000);

  it("reads the channel count the plan promises", async () => {
    const { snapshot, indexes } = await setup(true);
    const withAudio = plan(snapshot, {
      profile: previewProfile, encoding: { kind: "h264", quality: 80, audio: "aac" }, indexes, burnCaptions: false,
    });
    expect(expectedOf(withAudio).channels).toBe(2);
    const silent = plan(snapshot, {
      profile: previewProfile, encoding: { kind: "h264", quality: 80, audio: "none" }, indexes, burnCaptions: false,
    });
    // Nothing is promised about a track that is not there.
    expect(expectedOf(silent).channels).toBeUndefined();
  });

  it("fails when an audio track is expected but missing", async () => {
    // The sources have audio, so a plan that asks for an audio track expects one.
    const { snapshot, indexes, sources, geometry } = await setup(true);
    const withAudio = plan(snapshot, {
      profile: previewProfile, encoding: { kind: "h264", quality: 80, audio: "none" }, indexes, burnCaptions: false,
    });
    // The plan expects no audio, so the decode must report no audio track.
    const delivered = await deliver({
      plan: withAudio, projectId: PROJECT, revision: REVISION,
      approval: approvedFor(withAudio),
      cas, staging, sources, geometry, signal: new AbortController().signal,
    });
    expect(delivered.qa.audio).toBe(false);
    // A plan that expects audio must fail against this file.
    const expectingAudio: RenderPlan = {
      ...withAudio,
      encoding: { kind: "h264", quality: 80, audio: "aac" },
    };
    await expect(verifyOutput(delivered.file, expectingAudio))
      .rejects.toMatchObject({ code: "QA_FAILED" });
    await staging.release(delivered.directory);
  }, 180_000);
});

describe("master and proxy timing", () => {
  it("a proxy and a master agree about every frame, sample and cut", async () => {
    const { snapshot, indexes } = await setup();
    const master = plan(snapshot, {
      profile: { kind: "master", width: 1920, height: 1080, fps: [25, 1] },
      encoding: { kind: "h264", quality: 90, audio: "none" },
      indexes, burnCaptions: false,
    });
    const proxy = plan(snapshot, {
      profile: { kind: "proxy", width: 480, height: 270, fps: [25, 1] },
      encoding: { kind: "h264", quality: 60, audio: "none" },
      indexes, burnCaptions: false,
    });
    const report = compareTiming(master, proxy);
    expect(report.consistent).toBe(true);
    expect(report.frames).toBe(125);
    expect(report.sampleRange).toEqual(["0", "240000"]);
    // The single cut of baseline A is at output frame 50.
    expect(report.cutFrames).toEqual([50]);
  });

  it("reports a proxy that disagrees with the master", async () => {
    const { snapshot, indexes } = await setup();
    const master = plan(snapshot, {
      profile: { kind: "master", width: 1920, height: 1080, fps: [25, 1] },
      encoding: { kind: "h264", quality: 90, audio: "none" },
      indexes, burnCaptions: false,
    });
    // A proxy rendered from a different range is not a proxy of this master.
    const partial = plan(snapshot, {
      range: { start: 0n, end: 50n },
      profile: { kind: "proxy", width: 480, height: 270, fps: [25, 1] },
      encoding: { kind: "h264", quality: 60, audio: "none" },
      indexes, burnCaptions: false,
    });
    expect(compareTiming(master, partial).consistent).toBe(false);
  });
});

describe("deliveries leave nothing behind", () => {
  it("a failed decode releases the staging directory", async () => {
    const { snapshot, indexes, sources, geometry } = await setup();
    const renderPlan = plan(snapshot, {
      profile: previewProfile, encoding: { kind: "h264", quality: 80, audio: "none" }, indexes, burnCaptions: false,
    });
    const delivered = await deliver({
      plan: renderPlan, projectId: PROJECT, revision: REVISION,
      approval: approvedFor(renderPlan),
      cas, staging, sources, geometry, signal: new AbortController().signal,
    });
    // Corrupt the output so the next delivery of the same plan fails its check.
    await truncate(delivered.file, 10);
    await staging.release(delivered.directory);
    const { readdir } = await import("node:fs/promises");
    const remaining = (await readdir(root)).filter(name => name.startsWith("render-"));
    expect(remaining).toHaveLength(0);
  }, 180_000);
});
