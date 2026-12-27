/** P2-06: exact stream-end behavior at 24000/1001 fps and 48 kHz. */
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import { plan } from "@ave/ave-engine";
import { PresentationIndex, Ratio, parseSnapshot } from "@ave/project-model";
import { binaries } from "../src/runtime.js";
import { registerMedia } from "../src/native/media-entry.js";
import { executePlan, type AudioTailAdjustment } from "../src/native/execute.js";
import { Staging } from "../src/native/staging.js";

const WIDTH = 32;
const HEIGHT = 18;
const FRAMES = 48;
const RATE = 48000;
const TARGET_SAMPLES = 96_096; // 48 * 1001 / 24000 * 48000, exactly 2.002 s.
const directories: string[] = [];
let root: string;
let cas: ContentAddressedStore;
let staging: Staging;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-audio-tail-"));
  directories.push(root);
  cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
  staging = new Staging(root, new DatabaseSync(join(root, "staging.sqlite")));
});

afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

async function makeSource(name: string, audioSamples: number): Promise<string> {
  const raw = join(root, `${name}.rgb`);
  await writeFile(raw, Buffer.alloc(FRAMES * WIDTH * HEIGHT * 3, 128));
  const pcm = join(root, `${name}.s16`);
  const samples = Buffer.alloc(audioSamples * 2);
  for (let i = 0; i < audioSamples; i++) samples.writeInt16LE(1000, i * 2);
  await writeFile(pcm, samples);
  const file = join(root, `${name}.mov`);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(binaries.ffmpeg, [
      "-nostdin", "-v", "error", "-xerror",
      "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${WIDTH}x${HEIGHT}`,
      "-framerate", "24000/1001", "-i", raw,
      "-f", "s16le", "-ar", String(RATE), "-ac", "1", "-i", pcm,
      "-map", "0:v:0", "-map", "1:a:0",
      "-c:v", "ffv1", "-pix_fmt", "bgr0", "-c:a", "pcm_s16le",
      "-video_track_timescale", "24000", "-threads:v", "1", "-y", file,
    ], { stdio: "ignore" });
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`)));
  });
  return file;
}

async function renderTail(name: string, audioSamples: number) {
  const file = await makeSource(name, audioSamples);
  const asset = await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
  const snapshot = parseSnapshot({
    format: "ave", schemaVersion: 1,
    assets: [{
      id: "A", sha256: asset.sha256, videoTimeBase: [1, 24000],
      audioRate: RATE, audioChannels: 1,
    }],
    fonts: [],
    sequence: {
      id: "seq", size: [WIDTH, HEIGHT], fps: [24000, 1001], audioRate: RATE,
      tracks: [{
        id: "main", kind: "linked-av",
        clips: [{
          id: "clip", assetId: "A", sourcePts: [0, FRAMES * 1001], frames: [0, FRAMES],
          // The 1001 ticks per frame come from the time bases, not user retime.
        }],
      }],
    },
    constraints: [], annotations: [],
  });
  const spans = Array.from({ length: FRAMES }, (_, i) => ({ pts: BigInt(i * 1001), duration: 1001n }));
  const index = PresentationIndex.of(spans, Ratio.reduced(1, 24000));
  const renderPlan = plan(snapshot, {
    profile: { kind: "master", width: WIDTH, height: HEIGHT, fps: [24000, 1001] },
    encoding: { kind: "wav", rate: RATE },
    indexes: new Map([["A", index]]), burnCaptions: false,
  });
  expect(renderPlan.sampleRange).toEqual(["0", String(TARGET_SAMPLES)]);
  const result = await executePlan({
    plan: renderPlan, cas, staging,
    sources: new Map([["A", cas.pathFor({ sha256: asset.sha256 })]]),
    geometry: new Map([["A", { width: WIDTH, height: HEIGHT }]]),
    assetRates: new Map([["A", RATE]]), sampleRate: RATE,
    signal: new AbortController().signal,
  });
  const raw = execFileSync(binaries.ffmpeg, [
    "-nostdin", "-v", "error", "-i", result.file,
    "-f", "s16le", "-ar", String(RATE), "-ac", "2", "-",
  ], { maxBuffer: 16 * 1024 * 1024 });
  await staging.release(result.directory);
  return { raw, adjustments: result.audioAdjustments };
}

describe("P2-06 exact audio tail", () => {
  it("pads the declared 96-sample short tail with silence and records the amount", async () => {
    const { raw, adjustments } = await renderTail("short-96", TARGET_SAMPLES - 96);
    expect(raw.length).toBe(TARGET_SAMPLES * 4);
    expect(adjustments).toEqual([{
      clipId: "clip", assetId: "A", requestedSourceSamples: TARGET_SAMPLES,
      availableSourceSamples: TARGET_SAMPLES - 96,
      paddedSourceSamples: 96, trimmedSourceSamples: 0,
    } satisfies AudioTailAdjustment]);
    expect(raw.readInt16LE((TARGET_SAMPLES - 97) * 4)).toBe(1000);
    for (let sample = TARGET_SAMPLES - 96; sample < TARGET_SAMPLES; sample++) {
      expect(raw.readInt16LE(sample * 4), `left ${sample}`).toBe(0);
      expect(raw.readInt16LE(sample * 4 + 2), `right ${sample}`).toBe(0);
    }
  }, 180_000);

  it("does not pad an equal-length stream", async () => {
    const { raw, adjustments } = await renderTail("equal", TARGET_SAMPLES);
    expect(raw.length).toBe(TARGET_SAMPLES * 4);
    expect(adjustments).toEqual([]);
    expect(raw.readInt16LE((TARGET_SAMPLES - 1) * 4)).toBe(1000);
  }, 180_000);

  it("trims a 96-sample long tail to the explicit plan interval and records it", async () => {
    const { raw, adjustments } = await renderTail("long-96", TARGET_SAMPLES + 96);
    expect(raw.length).toBe(TARGET_SAMPLES * 4);
    expect(adjustments).toEqual([{
      clipId: "clip", assetId: "A", requestedSourceSamples: TARGET_SAMPLES,
      availableSourceSamples: TARGET_SAMPLES,
      paddedSourceSamples: 0, trimmedSourceSamples: 96,
    } satisfies AudioTailAdjustment]);
    expect(raw.readInt16LE((TARGET_SAMPLES - 1) * 4)).toBe(1000);
  }, 180_000);

  it("refuses a shortfall greater than one source frame", async () => {
    // One frame is exactly 2002 samples at this rate; this gap is 2096.
    await expect(renderTail("short-2096", TARGET_SAMPLES - 2096))
      .rejects.toMatchObject({ code: "QA_FAILED" });
  }, 180_000);

  it("refuses a corrupt truncated container instead of manufacturing a tail", async () => {
    const file = await makeSource("corrupt", TARGET_SAMPLES);
    const { stat } = await import("node:fs/promises");
    const size = (await stat(file)).size;
    await truncate(file, size - 4096);
    await expect(registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" })).rejects.toThrow();
  }, 180_000);
});
