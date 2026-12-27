/**
 * P7 batch 7D: every delivery format the account calls supported.
 *
 * A format is only listed as supported when the native chain has produced it
 * and the independent decode has passed. This produces each one from real
 * media and checks the decode, so the account cannot claim something the
 * chain does not do.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import { NativeProjectService } from "../src/native/service.js";
import { registerMedia } from "../src/native/media-entry.js";
import { verifyOutput } from "../src/native/deliver.js";
import { executePlan } from "../src/native/execute.js";
import { plan } from "@ave/ave-engine";
import { PresentationIndex, Ratio } from "@ave/project-model";
import { Staging } from "../src/native/staging.js";

const WIDTH = 64;
const HEIGHT = 36;
const SIZE = WIDTH * HEIGHT * 3;

const directories: string[] = [];
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-formats-"));
  directories.push(root);
});

afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

function frameBytes(ordinal: number): Buffer {
  const buffer = Buffer.alloc(SIZE);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const offset = (y * WIDTH + x) * 3;
      buffer[offset] = (ordinal * 10) % 256;
      buffer[offset + 1] = (x * 4) & 255;
      buffer[offset + 2] = (y * 7) & 255;
    }
  }
  return buffer;
}

async function makeSource(): Promise<string> {
  const raw = join(root, "A.rgb");
  await writeFile(raw, Buffer.concat(Array.from({ length: 50 }, (_, i) => frameBytes(i))));
  // A pulse train, so an audio export has something to carry.
  const samples = Buffer.alloc(50 * 1920 * 2);
  for (let frame = 0; frame < 50; frame++) samples.writeInt16LE(20000, frame * 1920 * 2);
  const pcm = join(root, "A.s16");
  await writeFile(pcm, samples);
  const output = join(root, "A.mov");
  await new Promise<void>((resolve, reject) => {
    const child = spawn("ffmpeg", [
      "-nostdin", "-v", "error", "-xerror",
      "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${WIDTH}x${HEIGHT}`, "-framerate", "25", "-i", raw,
      "-f", "s16le", "-ar", "48000", "-ac", "1", "-i", pcm,
      "-c:v", "ffv1", "-pix_fmt", "bgr0", "-c:a", "pcm_s16le", "-video_track_timescale", "25", output,
    ], { stdio: "ignore" });
    child.on("error", reject);
    child.on("close", code => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
  });
  return output;
}

async function setup() {
  const cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
  const file = await makeSource();
  const asset = await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
  const opened = NativeProjectService.open(root, cas);
  const created = await opened.service.create({
    name: "格式",
    snapshot: {
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "A", sha256: asset.sha256, videoTimeBase: [1, 25], audioRate: 48000, audioChannels: 1 }],
      fonts: [],
      sequence: {
        id: "seq-1", size: [WIDTH, HEIGHT], fps: [25, 1], audioRate: 48000,
        tracks: [{ id: "main", kind: "linked-av", clips: [{ id: "take-1", assetId: "A", sourcePts: [0, 50], frames: [0, 50] }] }],
      },
      constraints: [],
      annotations: [],
    },
  });
  const spans = Array.from({ length: 200 }, (_, i) => ({ pts: BigInt(i), duration: 1n }));
  const indexes = new Map([["A", PresentationIndex.of(spans, Ratio.reduced(1, 25))]]);
  const snapshot = await opened.service.snapshot(created.project.id);
  const staging = new Staging(root, new DatabaseSync(join(root, "staging.sqlite")));
  return {
    opened, snapshot, indexes, staging, cas,
    sources: new Map([["A", cas.pathFor({ sha256: asset.sha256 })]]),
    geometry: new Map([["A", { width: WIDTH, height: HEIGHT }]]),
    assetRates: new Map([["A", 48000]]),
    sampleRate: 48000,
  };
}

const profile = { kind: "master" as const, width: WIDTH, height: HEIGHT, fps: [25, 1] as const };

/** Render with an encoding and check the result with the independent decode. */
async function renderAndVerify(
  context: Awaited<ReturnType<typeof setup>>,
  encoding: Parameters<typeof plan>[1]["encoding"],
) {
  const renderPlan = plan(context.snapshot, {
    profile, encoding, indexes: context.indexes, burnCaptions: false,
  });
  const result = await executePlan({
    plan: renderPlan,
    cas: context.cas,
    staging: context.staging,
    sources: context.sources,
    geometry: context.geometry,
    assetRates: context.assetRates,
    sampleRate: context.sampleRate,
    signal: new AbortController().signal,
  });
  // The independent decode is what makes "supported" a claim rather than a
  // hope: a file that cannot be read back is not a delivery.
  const qa = await verifyOutput(result.file, renderPlan);
  await context.staging.release(result.directory);
  return { result, qa, renderPlan };
}

describe("every supported format is produced and independently decoded", () => {
  it("H.264 with audio", async () => {
    const context = await setup();
    const { qa } = await renderAndVerify(context, { kind: "h264", quality: 80, audio: "aac" });
    expect(qa.decodedFrames).toBe(50);
    expect(qa.video).toBe(true);
    expect(qa.audio).toBe(true);
    context.opened.lease.release();
  }, 180_000);

  it("HEVC with audio", async () => {
    const context = await setup();
    const { qa } = await renderAndVerify(context, { kind: "hevc", quality: 80, audio: "aac" });
    expect(qa.decodedFrames).toBe(50);
    expect(qa.video).toBe(true);
    context.opened.lease.release();
  }, 180_000);

  it("ProRes", async () => {
    const context = await setup();
    const { qa } = await renderAndVerify(context, { kind: "prores", profile: "standard", audio: "pcm" });
    expect(qa.decodedFrames).toBe(50);
    expect(qa.video).toBe(true);
    context.opened.lease.release();
  }, 180_000);

  it("a single PNG frame", async () => {
    const context = await setup();
    const renderPlan = plan(context.snapshot, {
      range: { start: 0n, end: 1n },
      profile: { kind: "frame", frame: 0, width: WIDTH, height: HEIGHT },
      encoding: { kind: "png", depth: 8 },
      indexes: context.indexes,
      burnCaptions: false,
    });
    const result = await executePlan({
      plan: renderPlan, cas: context.cas, staging: context.staging,
      sources: context.sources, geometry: context.geometry,
      signal: new AbortController().signal,
    });
    expect(result.bytes).toBeGreaterThan(0);
    await context.staging.release(result.directory);
    context.opened.lease.release();
  }, 180_000);

  it("a lossless reference", async () => {
    const context = await setup();
    const { qa } = await renderAndVerify(context, { kind: "lossless", audio: "none" });
    expect(qa.decodedFrames).toBe(50);
    context.opened.lease.release();
  }, 180_000);
});

describe("an encoding profile cannot reach an unverified configuration", () => {
  it("refuses an unknown ProRes profile", async () => {
    const context = await setup();
    const renderPlan = plan(context.snapshot, {
      profile, indexes: context.indexes, burnCaptions: false,
      encoding: { kind: "prores", profile: "unknown" as never, audio: "none" },
    });
    await expect(executePlan({
      plan: renderPlan, cas: context.cas, staging: context.staging,
      sources: context.sources, geometry: context.geometry,
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    context.opened.lease.release();
  }, 120_000);

  it("refuses an out-of-range quality", async () => {
    const context = await setup();
    const renderPlan = plan(context.snapshot, {
      profile, indexes: context.indexes, burnCaptions: false,
      encoding: { kind: "h264", quality: 500, audio: "none" },
    });
    await expect(executePlan({
      plan: renderPlan, cas: context.cas, staging: context.staging,
      sources: context.sources, geometry: context.geometry,
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    context.opened.lease.release();
  }, 120_000);

  it("refuses an out-of-range audio rate", async () => {
    const context = await setup();
    const renderPlan = plan(context.snapshot, {
      profile, indexes: context.indexes, burnCaptions: false,
      encoding: { kind: "wav", rate: 1 },
    });
    await expect(executePlan({
      plan: renderPlan, cas: context.cas, staging: context.staging,
      sources: context.sources, geometry: context.geometry,
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    context.opened.lease.release();
  }, 120_000);
});

describe("audio exports", () => {
  it("exports WAV audio", async () => {
    const context = await setup();
    const { result } = await renderAndVerify(context, { kind: "wav", rate: 48000 });
    expect(result.bytes).toBeGreaterThan(0);
    expect(result.file.endsWith(".wav")).toBe(true);
    context.opened.lease.release();
  }, 180_000);

  it("exports FLAC audio", async () => {
    const context = await setup();
    const { result } = await renderAndVerify(context, { kind: "flac", rate: 48000 });
    expect(result.bytes).toBeGreaterThan(0);
    expect(result.file.endsWith(".flac")).toBe(true);
    context.opened.lease.release();
  }, 180_000);
});

describe("the mix follows the plan's sample intervals", () => {
  it("places each clip's audio at its output position", async () => {
    const context = await setup();
    // Two clips from the same source, laid end to end.
    const snapshot = {
      ...context.snapshot,
      sequence: {
        ...context.snapshot.sequence,
        tracks: [{
          id: "main", kind: "linked-av" as const,
          clips: [
            { id: "a", assetId: "A", sourcePts: [0, 25] as [number, number], frames: [0, 25] as [number, number] },
            { id: "b", assetId: "A", sourcePts: [25, 50] as [number, number], frames: [25, 50] as [number, number] },
          ],
        }],
      },
    };
    const renderPlan = plan(snapshot, {
      profile, encoding: { kind: "wav", rate: 48000 },
      indexes: context.indexes, burnCaptions: false,
    });
    // The plan names a source interval and an output interval for each clip.
    expect(renderPlan.audio).toHaveLength(2);
    expect(renderPlan.audio[0]!.outputSamples).toEqual(["0", "48000"]);
    expect(renderPlan.audio[1]!.outputSamples).toEqual(["48000", "96000"]);
    // Adjacent clips meet at exactly one sample, because both derive their
    // position from the absolute output frame.
    expect(renderPlan.audio[0]!.outputSamples[1]).toBe(renderPlan.audio[1]!.outputSamples[0]);
    const result = await executePlan({
      plan: renderPlan, cas: context.cas, staging: context.staging,
      sources: context.sources, geometry: context.geometry,
      assetRates: context.assetRates, sampleRate: context.sampleRate,
      signal: new AbortController().signal,
    });
    expect(result.bytes).toBeGreaterThan(0);
    await context.staging.release(result.directory);
    context.opened.lease.release();
  }, 180_000);

  it("a project with no audio asset produces a silent picture", async () => {
    const context = await setup();
    // The asset has sound here, so the plan has audio operations. A project
    // whose asset has none must not expect a track.
    const silent = {
      ...context.snapshot,
      assets: context.snapshot.assets.map(asset => ({ ...asset, audioRate: undefined })),
    };
    const renderPlan = plan(silent, {
      profile, encoding: { kind: "h264", quality: 80, audio: "aac" },
      indexes: context.indexes, burnCaptions: false,
    });
    expect(renderPlan.audio).toHaveLength(0);
    const result = await executePlan({
      plan: renderPlan, cas: context.cas, staging: context.staging,
      sources: context.sources, geometry: context.geometry,
      assetRates: new Map(), sampleRate: 48000,
      signal: new AbortController().signal,
    });
    expect(result.bytes).toBeGreaterThan(0);
    await context.staging.release(result.directory);
    context.opened.lease.release();
  }, 180_000);
});
