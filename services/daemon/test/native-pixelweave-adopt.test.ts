/**
 * P5 batch 5E: adopting a Pixelweave result into a candidate.
 *
 * The plan requires that a verified asset enters the content store, that it is
 * placed with ordinary native operations, that the submission never changes the
 * working timeline, and that an adopted layer still reopens, replays and
 * exports after the adapter is gone.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deflateSync } from "node:zlib";
import { ContentAddressedStore, sha256Bytes } from "@ave/cas";
import { NativeProjectService } from "../src/native/service.js";
import { registerMedia } from "../src/native/media-entry.js";
import { probeCapabilities } from "../src/native/pixelweave.js";
import { runJob, verifyRegions } from "../src/native/pixelweave-job.js";
import { Staging } from "../src/native/staging.js";
import { binaries } from "../src/runtime.js";

const EXECUTABLE = process.env.AVE_PIXELWEAVE ??
  fileURLToPath(new URL("../../../../pixelweave/build/pixelweave", import.meta.url));
const WIDTH = 64;
const HEIGHT = 48;
const AUTHORIZED = { x: 16, y: 12, width: 32, height: 24 };
const PROTECTED = { x: 20, y: 16, width: 8, height: 8 };

const directories: string[] = [];
let root: string;
let cas: ContentAddressedStore;
let opened: { service: NativeProjectService; lease: { release(): void } };
let capabilities: Awaited<ReturnType<typeof probeCapabilities>>;

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function png(width: number, height: number, pixel: (x: number, y: number) => [number, number, number] | number): Buffer {
  const channels = typeof pixel(0, 0) === "number" ? 1 : 3;
  const raw = Buffer.alloc((width * channels + 1) * height);
  let offset = 0;
  for (let y = 0; y < height; y++) {
    raw[offset++] = 0;
    for (let x = 0; x < width; x++) {
      const value = pixel(x, y);
      if (typeof value === "number") raw[offset++] = value;
      else { raw[offset++] = value[0]; raw[offset++] = value[1]; raw[offset++] = value[2]; }
    }
  }
  const chunk = (type: string, body: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(body.length);
    const typed = Buffer.concat([Buffer.from(type, "ascii"), body]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typed) >>> 0);
    return Buffer.concat([length, typed, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = channels === 1 ? 0 : 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-pw-adopt-"));
  directories.push(root);
  cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
  opened = NativeProjectService.open(root, cas);
  capabilities = await probeCapabilities({ executable: EXECUTABLE });
});

afterEach(async () => {
  opened.lease.release();
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

/** Real jobs are reported as blocked when the optional sibling is unavailable. */
const itIf = (name: string, body: () => void | Promise<void>, timeout?: number) =>
  it(name, async ({ skip }) => {
    if (process.env.AVE_PIXELWEAVE) expect(capabilities, capabilities.reason).toMatchObject({ available: true });
    if (!capabilities.available) skip(capabilities.reason ?? "没有可用的 Pixelweave");
    await body();
  }, timeout);

function projectSnapshot(assetSha256: string) {
  return {
    format: "ave",
    schemaVersion: 1,
    assets: [
      { id: "A", sha256: assetSha256, videoTimeBase: [1, 25], audioRate: 48000 },
      { id: "overlay", sha256: assetSha256, videoTimeBase: [1, 25] },
    ],
    fonts: [],
    sequence: {
      id: "seq-1",
      size: [WIDTH, HEIGHT],
      fps: [25, 1],
      audioRate: 48000,
      tracks: [
        {
          id: "main-av",
          kind: "linked-av",
          clips: [{ id: "take-1", assetId: "A", sourcePts: [0, 100], frames: [0, 100] }],
        },
        { id: "graphics", kind: "graphic", layers: [] },
      ],
    },
    constraints: [],
    annotations: [],
  };
}

async function fixtures() {
  const source = join(root, "source.png");
  const mask = join(root, "mask.png");
  const protect = join(root, "protect.png");
  await writeFile(source, png(WIDTH, HEIGHT, (x, y) => [(x * 4) & 255, (y * 5) & 255, 128] as [number, number, number]));
  await writeFile(mask, png(WIDTH, HEIGHT, (x, y) =>
    x >= AUTHORIZED.x && x < AUTHORIZED.x + AUTHORIZED.width &&
    y >= AUTHORIZED.y && y < AUTHORIZED.y + AUTHORIZED.height ? 255 : 0));
  await writeFile(protect, png(WIDTH, HEIGHT, (x, y) =>
    x >= PROTECTED.x && x < PROTECTED.x + PROTECTED.width &&
    y >= PROTECTED.y && y < PROTECTED.y + PROTECTED.height ? 255 : 0));
  return { source, mask, protect };
}

function decodeFirstFrame(file: string): Buffer {
  return execFileSync(binaries.ffmpeg, [
    "-nostdin", "-v", "error", "-i", file, "-frames:v", "1",
    "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
  ], { maxBuffer: 16 * 1024 * 1024, timeout: 120_000 });
}

async function renderFirstFrame(project: string, revision: string): Promise<Buffer> {
  const pending = await opened.service.requestExport({ project, revision, format: "lossless", range: [0, 1] });
  const output = await opened.service.approveExport({ project, digest: pending.digest, allow: true });
  if (!output) throw new Error("expected an approved delivery");
  return decodeFirstFrame(cas.pathFor(output.blob));
}

const inRegion = (x: number, y: number, region: typeof AUTHORIZED) =>
  x >= region.x && x < region.x + region.width && y >= region.y && y < region.y + region.height;

describe("adopting a verified result", () => {
  itIf("places a layer on a candidate and never touches the working timeline", async () => {
    const { source, mask, protect } = await fixtures();
    const asset = await registerMedia(cas, source, { id: "A", mediaType: "image/png" });
    const view = await opened.service.create({ name: "图层", snapshot: projectSnapshot(asset.sha256) });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "标注");

    const job = await runJob({
      executable: EXECUTABLE, staging: new Staging(root, new DatabaseSync(join(root, "job.sqlite"))),
      capabilities, signal: new AbortController().signal,
      request: { sourceSha256: asset.sha256, revision: view.head.id, frame: 0, bounds: AUTHORIZED, intent: "画一个标记" },
      source, mask, protect,
      changes: [{
        id: "c1", kind: "vector",
        guide: {
          svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">` +
            `<rect x="18" y="14" width="20" height="16" fill="#ff0000"/></svg>`,
          opacity: 1,
        },
      }],
      requestId: "job-1", decisionRef: "dec-1", authorized: true,
    });
    const regions = await verifyRegions(job, AUTHORIZED, PROTECTED);
    expect(regions.passed).toBe(true);

    // The verified result enters the content store.
    const edited = job.edited!;
    const { readFile } = await import("node:fs/promises");
    const bytes = await readFile(edited);
    const blob = await cas.putBytes(bytes, "image/png");

    // The verified bytes and the layer placement are one atomic candidate batch.
    const placed = await opened.service.editCandidate({
      project: view.project.id,
      candidate: candidate.id,
      requestId: "place-1",
      expectedVersion: 1,
      operations: [{
        op: "asset.bind",
        assetId: "overlay-edited",
        sha256: blob.sha256,
        videoTimeBase: [1, 25],
        geometry: { codedSize: [WIDTH, HEIGHT], rotation: 0, pixelAspect: [1, 1] },
      }, {
        op: "layer.place",
        layerId: "mark-1",
        trackId: "graphics",
        frames: [0, 100],
        assetId: "overlay-edited",
        sourceRevision: view.head.id,
        sourceFrame: 0,
        sourceBounds: [0, 0, WIDTH, HEIGHT],
      }],
    });
    expect(placed.candidate.version).toBe(2);

    // The working timeline did not change.
    const working = await opened.service.get(view.project.id);
    expect(working.project.version).toBe(1);
    expect(working.head.id).toBe(view.head.id);
    const workingSnapshot = await opened.service.snapshot(view.project.id);
    const workingLayers = workingSnapshot.sequence.tracks.flatMap(t => (t.kind === "graphic" ? t.layers : []));
    expect(workingLayers).toHaveLength(0);

    // The candidate carries the layer.
    const candidateSnapshot = await opened.service.candidateSnapshot(view.project.id, candidate.id);
    const layers = candidateSnapshot.sequence.tracks.flatMap(t => (t.kind === "graphic" ? t.layers : []));
    expect(layers).toHaveLength(1);
    expect(layers[0]!.source!.assetId).toBe("overlay-edited");
    expect(candidateSnapshot.assets.find(asset => asset.id === "overlay-edited")?.sha256).toBe(blob.sha256);
    expect(blob.sha256).not.toBe(asset.sha256);
  }, 180_000);

  it("an adopted layer survives after the adapter is gone", async () => {
    const { source, mask, protect } = await fixtures();
    const asset = await registerMedia(cas, source, { id: "A", mediaType: "image/png" });
    const view = await opened.service.create({ name: "图层", snapshot: projectSnapshot(asset.sha256) });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "标注");
    await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "place-1", expectedVersion: 1,
      operations: [{
        op: "layer.place", layerId: "mark-1", trackId: "graphics", frames: [0, 100],
        assetId: "overlay", sourceRevision: view.head.id,
      }],
    });
    const adopted = await opened.service.adoptCandidate(view.project.id, candidate.id, 1, "adopt-1");
    expect(adopted.view.project.version).toBe(2);

    // The adapter is gone: its executable no longer exists and nothing in the
    // project refers to it.
    const gone = await probeCapabilities({ executable: "/nonexistent/pixelweave" });
    expect(gone.available).toBe(false);

    // The layer still reopens from the project itself.
    opened.lease.release();
    const reopened = NativeProjectService.open(root, cas);
    const snapshot = await reopened.service.snapshot(view.project.id);
    const layers = snapshot.sequence.tracks.flatMap(t => (t.kind === "graphic" ? t.layers : []));
    expect(layers).toHaveLength(1);
    expect(layers[0]!.id).toBe("mark-1");
    // Nothing in the layer points back at the tool that made it.
    const text = JSON.stringify(layers[0]);
    expect(text).not.toContain("pixelweave");
    reopened.lease.release();
  }, 180_000);

  it("P5-03 binds the edited asset and renders its pixels after adoption and restart", async () => {
    const { source } = await fixtures();
    const original = await registerMedia(cas, source, { id: "A", mediaType: "image/png" });
    const view = await opened.service.create({ name: "精修成片", snapshot: projectSnapshot(original.sha256) });
    const before = await renderFirstFrame(view.project.id, view.head.id);
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "精修");

    const editedFile = join(root, "edited.png");
    await writeFile(editedFile, png(WIDTH, HEIGHT, (x, y) => {
      if (x >= 18 && x < 38 && y >= 14 && y < 30 && !inRegion(x, y, PROTECTED)) {
        return [255, 0, 0] as [number, number, number];
      }
      return [(x * 4) & 255, (y * 5) & 255, 128] as [number, number, number];
    }));
    const edited = await registerMedia(cas, editedFile, { id: "overlay-edited", mediaType: "image/png" });
    const placed = await opened.service.editCandidate({
      project: view.project.id,
      candidate: candidate.id,
      requestId: "bind-and-place-1",
      expectedVersion: 1,
      operations: [{
        op: "asset.bind",
        assetId: edited.id,
        sha256: edited.sha256,
        videoTimeBase: [1, 25],
        geometry: { codedSize: [WIDTH, HEIGHT], rotation: 0, pixelAspect: [1, 1] },
      }, {
        op: "layer.place",
        layerId: "mark-edited",
        trackId: "graphics",
        frames: [0, 100],
        assetId: edited.id,
        sourceRevision: view.head.id,
        sourceFrame: 0,
        sourceBounds: [0, 0, WIDTH, HEIGHT],
      }],
    });
    expect(placed.candidate.version).toBe(2);
    expect((await opened.service.get(view.project.id)).project.version).toBe(1);

    const adopted = await opened.service.adoptCandidate(view.project.id, candidate.id, 1, "adopt-p5-03");
    expect(adopted.view.project.version).toBe(2);
    opened.lease.release();
    opened = NativeProjectService.open(root, cas);
    const snapshot = await opened.service.snapshot(view.project.id, adopted.view.head.id);
    expect(snapshot.assets.find(asset => asset.id === edited.id)?.sha256).toBe(edited.sha256);
    expect(snapshot.assets.find(asset => asset.id === edited.id)?.sha256).not.toBe(original.sha256);
    const layer = snapshot.sequence.tracks.flatMap(track => track.kind === "graphic" ? track.layers : [])
      .find(layer => layer.id === "mark-edited");
    expect(layer?.source?.assetId).toBe(edited.id);

    const after = await renderFirstFrame(view.project.id, adopted.view.head.id);
    const expected = decodeFirstFrame(editedFile);
    let authorizedChanged = false;
    let outsideChanged = false;
    let protectedChanged = false;
    let differentFromEdited = 0;
    let maxDelta = 0;
    let firstDifference = "none";
    for (let y = 0; y < HEIGHT; y++) {
      for (let x = 0; x < WIDTH; x++) {
        const offset = (y * WIDTH + x) * 3;
        const changed = !before.subarray(offset, offset + 3).equals(after.subarray(offset, offset + 3));
        if (changed) {
          if (inRegion(x, y, PROTECTED)) protectedChanged = true;
          else if (!inRegion(x, y, AUTHORIZED)) outsideChanged = true;
          else authorizedChanged = true;
        }
        if (!after.subarray(offset, offset + 3).equals(expected.subarray(offset, offset + 3))) {
          differentFromEdited += 1;
          for (let channel = 0; channel < 3; channel++) {
            maxDelta = Math.max(maxDelta, Math.abs(after[offset + channel]! - expected[offset + channel]!));
          }
          if (firstDifference === "none") {
            firstDifference = `${x},${y}: after=${[...after.subarray(offset, offset + 3)]} expected=${[...expected.subarray(offset, offset + 3)]}`;
          }
        }
      }
    }
    expect({ authorizedChanged, outsideChanged, protectedChanged, differentFromEdited, maxDelta, firstDifference }).toEqual({
      authorizedChanged: true, outsideChanged: false, protectedChanged: false,
      differentFromEdited: 0, maxDelta: 0, firstDifference: "none",
    });
  }, 180_000);

  it("refuses a layer whose asset is not in the project", async () => {
    const { source } = await fixtures();
    const asset = await registerMedia(cas, source, { id: "A", mediaType: "image/png" });
    const view = await opened.service.create({ name: "图层", snapshot: projectSnapshot(asset.sha256) });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "标注");
    await expect(opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "place-1", expectedVersion: 1,
      operations: [{
        op: "layer.place", layerId: "mark-1", trackId: "graphics", frames: [0, 100],
        assetId: "not-in-project",
      }],
    })).rejects.toMatchObject({ code: "ASSET_NOT_FOUND" });
  }, 120_000);

  it("refuses a layer with an empty interval", async () => {
    const { source } = await fixtures();
    const asset = await registerMedia(cas, source, { id: "A", mediaType: "image/png" });
    const view = await opened.service.create({ name: "图层", snapshot: projectSnapshot(asset.sha256) });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "标注");
    await expect(opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "place-1", expectedVersion: 1,
      operations: [{
        op: "layer.place", layerId: "mark-1", trackId: "graphics", frames: [10, 10],
        assetId: "overlay",
      }],
    })).rejects.toThrow();
  }, 120_000);

  itIf("an unreferenced result is collectable, not leaked", async () => {
    const { source, mask, protect } = await fixtures();
    const asset = await registerMedia(cas, source, { id: "A", mediaType: "image/png" });
    const view = await opened.service.create({ name: "图层", snapshot: projectSnapshot(asset.sha256) });
    const job = await runJob({
      executable: EXECUTABLE, staging: new Staging(root, new DatabaseSync(join(root, "job.sqlite"))),
      capabilities, signal: new AbortController().signal,
      request: { sourceSha256: asset.sha256, revision: view.head.id, frame: 0, bounds: AUTHORIZED, intent: "画一个标记" },
      source, mask, protect,
      changes: [{
        id: "c1", kind: "vector",
        guide: {
          svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">` +
            `<rect x="18" y="14" width="20" height="16" fill="#ff0000"/></svg>`,
          opacity: 1,
        },
      }],
      requestId: "job-2", decisionRef: "dec-2", authorized: true,
    });
    const { readFile } = await import("node:fs/promises");
    const bytes = await readFile(job.edited!);
    const blob = await cas.putBytes(bytes, "image/png");
    // The result was never placed, so nothing references it. Collection must
    // be able to reclaim it rather than leave it forever. The caller names it
    // as a candidate: a collector that removed whatever it did not recognise
    // would delete a project's original media, which is referenced by a
    // document rather than by a snapshot.
    const before = await cas.garbageCollect(new Set(), { dryRun: true, candidates: [blob.sha256] });
    expect(before.removedBlobs).toBeGreaterThan(0);
    expect(sha256Bytes(bytes)).toBe(blob.sha256);
  }, 180_000);
});
