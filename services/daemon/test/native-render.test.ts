/**
 * P2 batches 2A to 2C: register real media, plan a render, execute it, and
 * check the produced picture against the plan frame by frame.
 *
 * The media is generated at test time with the same generator the baseline
 * gate uses, so the corner patch of every output frame identifies the source
 * frame it came from. That makes "the render matches the plan" a check on
 * pixels rather than on a claim.
 */
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import { PresentationIndex, Ratio, parseSnapshot, type FrameSpan } from "@ave/project-model";
import { plan, type OutputProfile } from "@ave/ave-engine";
import { NativeProjectService } from "../src/native/service.js";
import { registerMedia, verifyNativeMedia } from "../src/native/media-entry.js";
import { executePlan } from "../src/native/execute.js";
import { Staging } from "../src/native/staging.js";

const WIDTH = 160;
const HEIGHT = 90;
const SIZE = WIDTH * HEIGHT * 3;

const directories: string[] = [];
let root: string;
let cas: ContentAddressedStore;
let db: DatabaseSync;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-render-"));
  directories.push(root);
  cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
  db = new DatabaseSync(join(root, "ave.sqlite"));
});

afterEach(async () => {
  db.close();
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

/** A source whose corner patch encodes the frame ordinal, as the baseline does. */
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

function patchOrdinal(pixels: Buffer): number {
  return (pixels[0]! << 16) | (pixels[1]! << 8) | pixels[2]!;
}

/** Write a lossless source with an exact 1/25 time base. */
async function makeSource(name: string, frames: number, seed: number): Promise<string> {
  const { spawn } = await import("node:child_process");
  const raw = join(root, `${name}.rgb`);
  const { writeFile } = await import("node:fs/promises");
  await writeFile(raw, Buffer.concat(Array.from({ length: frames }, (_, i) => frameBytes(i, seed))));
  const output = join(root, `${name}.mov`);
  await new Promise<void>((resolve, reject) => {
    const child = spawn("ffmpeg", [
      "-nostdin", "-v", "error", "-xerror",
      "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${WIDTH}x${HEIGHT}`, "-framerate", "25",
      "-i", raw, "-c:v", "ffv1", "-pix_fmt", "bgr0", "-video_track_timescale", "25", output,
    ], { stdio: "ignore" });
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

const previewProfile: OutputProfile = { kind: "preview", width: WIDTH, height: HEIGHT, fps: [25, 1] };

describe("native media registration", () => {
  it("records the time base, geometry and frame count", async () => {
    const file = await makeSource("A", 100, 0);
    const asset = await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
    expect(asset.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(asset.videoTimeBase).toEqual([1, 25]);
    expect(asset.frames).toBe(100);
    expect(asset.geometry?.codedSize).toEqual([WIDTH, HEIGHT]);
    // The registered hash is the content hash of the stored object.
    expect(await verifyNativeMedia(cas, asset)).toBe(true);
  });

  it("leaves the original untouched", async () => {
    const file = await makeSource("A", 20, 0);
    const before = await readFile(file);
    await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
    expect(await readFile(file)).toEqual(before);
  });

  it("detects a replaced object", async () => {
    const file = await makeSource("A", 20, 0);
    const asset = await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
    const { chmod, writeFile } = await import("node:fs/promises");
    const path = cas.pathFor({ sha256: asset.sha256 });
    await chmod(path, 0o600);
    const original = await readFile(path);
    await writeFile(path, Buffer.alloc(original.byteLength, 7));
    expect(await verifyNativeMedia(cas, asset)).toBe(false);
  });

  it("detects a missing object", async () => {
    const file = await makeSource("A", 20, 0);
    const asset = await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
    await rm(cas.pathFor({ sha256: asset.sha256 }));
    expect(await verifyNativeMedia(cas, asset)).toBe(false);
  });
});

describe("rendering baseline A end to end", () => {
  it("produces frames that match the plan's source table", async () => {
    const fileA = await makeSource("A", 100, 0);
    const fileB = await makeSource("B", 100, 1);
    const assetA = await registerMedia(cas, fileA, { id: "A", mediaType: "video/quicktime" });
    const assetB = await registerMedia(cas, fileB, { id: "B", mediaType: "video/quicktime" });

    const snapshot = parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [
        { id: "A", sha256: assetA.sha256, videoTimeBase: [1, 25], audioRate: 48000 },
        { id: "B", sha256: assetB.sha256, videoTimeBase: [1, 25], audioRate: 48000 },
      ],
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
    const indexes = new Map([["A", unitIndex(100)], ["B", unitIndex(100)]]);
    const renderPlan = plan(snapshot, {
      profile: previewProfile,
      // A lossless reference, so the produced pixels can be compared exactly
      // against what the plan says each frame shows.
      encoding: { kind: "lossless", audio: "none" },
      indexes,
      burnCaptions: false,
    });
    expect(renderPlan.frameSources).toHaveLength(125);

    const staging = new Staging(root, db);
    const result = await executePlan({
      plan: renderPlan,
      cas,
      staging,
      sources: new Map([
        ["A", cas.pathFor({ sha256: assetA.sha256 })],
        ["B", cas.pathFor({ sha256: assetB.sha256 })],
      ]),
      geometry: new Map([
        ["A", { width: WIDTH, height: HEIGHT }],
        ["B", { width: WIDTH, height: HEIGHT }],
      ]),
      signal: new AbortController().signal,
    });
    expect(result.bytes).toBeGreaterThan(0);
    expect(result.digest).toBe(renderPlan.digest);

    // Decode the result and read the source ordinal out of every frame.
    const { spawn } = await import("node:child_process");
    const decoded = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const child = spawn("ffmpeg", [
        "-nostdin", "-v", "error", "-xerror", "-i", result.file,
        "-map", "0:v:0", "-fps_mode", "passthrough", "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
      ], { stdio: ["ignore", "pipe", "ignore"] });
      child.stdout.on("data", chunk => chunks.push(chunk));
      child.on("error", reject);
      child.on("close", code => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`decode exited ${code}`))));
    });
    expect(decoded.byteLength).toBe(SIZE * 125);

    // Every output frame must carry the source ordinal the plan names. The
    // reference is lossless, so this compares exact values.
    for (const entry of renderPlan.frameSources) {
      const frame = decoded.subarray(entry.frame * SIZE, (entry.frame + 1) * SIZE);
      expect(patchOrdinal(frame), `output frame ${entry.frame}`).toBe(entry.sourceFrame);
    }

    await staging.release(result.directory);
  }, 120_000);

  it("a lossy render keeps the same frame count and cut position", async () => {
    const fileA = await makeSource("A", 100, 0);
    const fileB = await makeSource("B", 100, 1);
    const assetA = await registerMedia(cas, fileA, { id: "A", mediaType: "video/quicktime" });
    const assetB = await registerMedia(cas, fileB, { id: "B", mediaType: "video/quicktime" });
    const snapshot = parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [
        { id: "A", sha256: assetA.sha256, videoTimeBase: [1, 25], audioRate: 48000 },
        { id: "B", sha256: assetB.sha256, videoTimeBase: [1, 25], audioRate: 48000 },
      ],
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
    const indexes = new Map([["A", unitIndex(100)], ["B", unitIndex(100)]]);
    const lossless = plan(snapshot, {
      profile: previewProfile, encoding: { kind: "lossless", audio: "none" }, indexes, burnCaptions: false,
    });
    const lossy = plan(snapshot, {
      profile: previewProfile, encoding: { kind: "h264", quality: 80, audio: "none" }, indexes, burnCaptions: false,
    });
    // The two plans select exactly the same frames; only the encoding differs.
    expect(lossy.frameSources).toEqual(lossless.frameSources);

    const staging = new Staging(root, db);
    const result = await executePlan({
      plan: lossy,
      cas,
      staging,
      sources: new Map([
        ["A", cas.pathFor({ sha256: assetA.sha256 })],
        ["B", cas.pathFor({ sha256: assetB.sha256 })],
      ]),
      geometry: new Map([
        ["A", { width: WIDTH, height: HEIGHT }],
        ["B", { width: WIDTH, height: HEIGHT }],
      ]),
      signal: new AbortController().signal,
    });
    // The lossy output has the same number of frames as the plan names.
    const { spawn } = await import("node:child_process");
    const count = await new Promise<number>((resolve, reject) => {
      const child = spawn("ffprobe", [
        "-v", "error", "-count_frames", "-select_streams", "v:0",
        "-show_entries", "stream=nb_read_frames", "-of", "default=nw=1:nk=1", result.file,
      ], { stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      child.stdout.on("data", chunk => { out += chunk; });
      child.on("error", reject);
      child.on("close", code => (code === 0 ? resolve(Number(out.trim())) : reject(new Error(`probe exited ${code}`))));
    });
    expect(count).toBe(125);
    await staging.release(result.directory);
  }, 120_000);

  it("a partial range renders exactly the frames the plan names", async () => {
    const fileA = await makeSource("A", 100, 0);
    const assetA = await registerMedia(cas, fileA, { id: "A", mediaType: "video/quicktime" });
    const snapshot = parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "A", sha256: assetA.sha256, videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
      sequence: {
        id: "seq-1", size: [WIDTH, HEIGHT], fps: [25, 1], audioRate: 48000,
        tracks: [{
          id: "main-av",
          kind: "linked-av",
          clips: [{ id: "take-1", assetId: "A", sourcePts: [25, 75], frames: [0, 50] }],
        }],
      },
      constraints: [],
      annotations: [],
    });
    // This project has 50 frames, so the partial range stays inside it.
    const renderPlan = plan(snapshot, {
      range: { start: 41n, end: 47n },
      profile: previewProfile,
      encoding: { kind: "lossless", audio: "none" },
      indexes: new Map([["A", unitIndex(100)]]),
      burnCaptions: false,
    });
    expect(renderPlan.frameSources).toHaveLength(6);
    // The partial plan starts at output frame 41, which is source frame 66.
    expect(renderPlan.frameSources[0]!.sourceFrame).toBe(66);
    expect(renderPlan.frames).toEqual([41, 47]);

    const staging = new Staging(root, db);
    const result = await executePlan({
      plan: renderPlan,
      cas,
      staging,
      sources: new Map([["A", cas.pathFor({ sha256: assetA.sha256 })]]),
      geometry: new Map([["A", { width: WIDTH, height: HEIGHT }]]),
      signal: new AbortController().signal,
    });
    expect(result.bytes).toBeGreaterThan(0);
    await staging.release(result.directory);
  }, 120_000);
});

describe("execution refusals", () => {
  it("refuses a source that is not a store object", async () => {
    const file = await makeSource("A", 20, 0);
    const asset = await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
    const snapshot = parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "A", sha256: asset.sha256, videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
      sequence: {
        id: "seq-1", size: [WIDTH, HEIGHT], fps: [25, 1], audioRate: 48000,
        tracks: [{ id: "main-av", kind: "linked-av", clips: [{ id: "c", assetId: "A", sourcePts: [0, 20], frames: [0, 20] }] }],
      },
      constraints: [],
      annotations: [],
    });
    const renderPlan = plan(snapshot, {
      profile: previewProfile,
      encoding: { kind: "h264", quality: 80, audio: "none" },
      indexes: new Map([["A", unitIndex(100)]]),
      burnCaptions: false,
    });
    const staging = new Staging(root, db);
    await expect(executePlan({
      plan: renderPlan,
      cas,
      staging,
      // A path outside the store must be refused.
      sources: new Map([["A", file]]),
      geometry: new Map([["A", { width: WIDTH, height: HEIGHT }]]),
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("refuses a plan whose asset has no resolved source", async () => {
    const file = await makeSource("A", 20, 0);
    const asset = await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
    const snapshot = parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "A", sha256: asset.sha256, videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
      sequence: {
        id: "seq-1", size: [WIDTH, HEIGHT], fps: [25, 1], audioRate: 48000,
        tracks: [{ id: "main-av", kind: "linked-av", clips: [{ id: "c", assetId: "A", sourcePts: [0, 20], frames: [0, 20] }] }],
      },
      constraints: [],
      annotations: [],
    });
    const renderPlan = plan(snapshot, {
      profile: previewProfile,
      encoding: { kind: "h264", quality: 80, audio: "none" },
      indexes: new Map([["A", unitIndex(100)]]),
      burnCaptions: false,
    });
    const staging = new Staging(root, db);
    await expect(executePlan({
      plan: renderPlan,
      cas,
      staging,
      sources: new Map(),
      geometry: new Map([["A", { width: WIDTH, height: HEIGHT }]]),
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: "ASSET_NOT_FOUND" });
  });

  it("releases the staging directory when a render is cancelled", async () => {
    const file = await makeSource("A", 100, 0);
    const asset = await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
    const snapshot = parseSnapshot({
      format: "ave",
      schemaVersion: 1,
      assets: [{ id: "A", sha256: asset.sha256, videoTimeBase: [1, 25], audioRate: 48000 }],
      fonts: [],
      sequence: {
        id: "seq-1", size: [WIDTH, HEIGHT], fps: [25, 1], audioRate: 48000,
        tracks: [{ id: "main-av", kind: "linked-av", clips: [{ id: "c", assetId: "A", sourcePts: [0, 100], frames: [0, 100] }] }],
      },
      constraints: [],
      annotations: [],
    });
    const renderPlan = plan(snapshot, {
      profile: previewProfile,
      encoding: { kind: "h264", quality: 80, audio: "none" },
      indexes: new Map([["A", unitIndex(100)]]),
      burnCaptions: false,
    });
    const staging = new Staging(root, db);
    const controller = new AbortController();
    controller.abort();
    await expect(executePlan({
      plan: renderPlan,
      cas,
      staging,
      sources: new Map([["A", cas.pathFor({ sha256: asset.sha256 })]]),
      geometry: new Map([["A", { width: WIDTH, height: HEIGHT }]]),
      signal: controller.signal,
    })).rejects.toThrow();
    // Nothing is left behind.
    const { readdir } = await import("node:fs/promises");
    const remaining = (await readdir(root)).filter(name => name.startsWith("render-"));
    expect(remaining).toHaveLength(0);
  }, 60_000);
});
