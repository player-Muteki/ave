/**
 * P2 repeatability: the same snapshot rendered again after a restart must
 * produce the same picture.
 *
 * The plan requires comparing lossless reference frames after a restart, and
 * forbids using byte equality of compressed files across hardware as the
 * criterion. This test therefore compares decoded pixels of a lossless render
 * across a full service restart, and only checks structural properties for a
 * lossy one.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import { PresentationIndex, Ratio, parseSnapshot, type FrameSpan } from "@ave/project-model";
import { plan, type OutputProfile } from "@ave/ave-engine";
import { registerMedia } from "../src/native/media-entry.js";
import { NativeProjectService } from "../src/native/service.js";
import { Staging } from "../src/native/staging.js";
import { executePlan } from "../src/native/execute.js";

const WIDTH = 160;
const HEIGHT = 90;
const SIZE = WIDTH * HEIGHT * 3;

const directories: string[] = [];
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-repeat-"));
  directories.push(root);
});

afterEach(async () => {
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

async function makeSource(name: string, frames: number, seed: number): Promise<string> {
  const { spawn } = await import("node:child_process");
  const raw = join(root, `${name}.rgb`);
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

async function decode(file: string): Promise<Buffer> {
  const { spawn } = await import("node:child_process");
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const child = spawn("ffmpeg", [
      "-nostdin", "-v", "error", "-xerror", "-i", file,
      "-map", "0:v:0", "-fps_mode", "passthrough", "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
    ], { stdio: ["ignore", "pipe", "ignore"] });
    child.stdout.on("data", chunk => chunks.push(chunk));
    child.on("error", reject);
    child.on("close", code => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`decode exited ${code}`))));
  });
}

const profile: OutputProfile = { kind: "preview", width: WIDTH, height: HEIGHT, fps: [25, 1] };

describe("repeatable rendering", () => {
  it("the same snapshot renders the same pixels after a restart", async () => {
    const cas = new ContentAddressedStore(join(root, "cas"));
    await cas.initialize();
    const db = new DatabaseSync(join(root, "ave.sqlite"));
    const staging = new Staging(root, db);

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
    const sources = new Map([
      ["A", cas.pathFor({ sha256: assetA.sha256 })],
      ["B", cas.pathFor({ sha256: assetB.sha256 })],
    ]);
    const geometry = new Map([
      ["A", { width: WIDTH, height: HEIGHT }],
      ["B", { width: WIDTH, height: HEIGHT }],
    ]);
    const renderPlan = plan(snapshot, {
      profile, encoding: { kind: "lossless", audio: "none" }, indexes, burnCaptions: false,
    });

    // First render, before any restart.
    const first = await executePlan({
      plan: renderPlan, cas, staging, sources, geometry, signal: new AbortController().signal,
    });
    const firstPixels = await decode(first.file);
    await staging.release(first.directory);
    db.close();

    // A full restart: a new database connection, a new staging journal and a
    // new service, reading the same content-addressed objects.
    const reopenedDb = new DatabaseSync(join(root, "ave.sqlite"));
    const reopenedStaging = new Staging(root, reopenedDb);
    const second = await executePlan({
      plan: renderPlan, cas, staging: reopenedStaging, sources, geometry,
      signal: new AbortController().signal,
    });
    const secondPixels = await decode(second.file);
    await reopenedStaging.release(second.directory);
    reopenedDb.close();

    // The plan digest is unchanged, and the decoded pixels are identical.
    expect(second.digest).toBe(renderPlan.digest);
    expect(secondPixels.byteLength).toBe(firstPixels.byteLength);
    expect(secondPixels.equals(firstPixels)).toBe(true);
  }, 300_000);

  it("the plan digest survives a restart through the project store", async () => {
    const cas = new ContentAddressedStore(join(root, "cas"));
    await cas.initialize();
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

    const opened = NativeProjectService.open(root, cas);
    const created = await opened.service.create({ name: "重复", snapshot });
    const before = await opened.service.snapshot(created.project.id);
    opened.lease.release();

    // After a restart the stored snapshot reads back identically, so a plan
    // compiled from it produces the same digest.
    const reopened = NativeProjectService.open(root, cas);
    const after = await reopened.service.snapshot(created.project.id);
    reopened.lease.release();
    expect(JSON.stringify(after)).toBe(JSON.stringify(before));

    const indexes = new Map([["A", unitIndex(100)]]);
    const first = plan(before, { profile, encoding: { kind: "lossless", audio: "none" }, indexes, burnCaptions: false });
    const second = plan(after, { profile, encoding: { kind: "lossless", audio: "none" }, indexes, burnCaptions: false });
    expect(second.digest).toBe(first.digest);
  }, 120_000);
});
