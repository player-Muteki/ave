/**
 * P5 batch 5E: adopting a Pixelweave result into a candidate.
 *
 * The plan requires that a verified asset enters the content store, that it is
 * placed with ordinary native operations, that the submission never changes the
 * working timeline, and that an adopted layer still reopens, replays and
 * exports after the adapter is gone.
 */
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deflateSync, gzipSync } from "node:zlib";
import { ContentAddressedStore, sha256Bytes } from "@ave/cas";
import { editorFailure } from "@ave/contracts";
import { NativeProjectService } from "../src/native/service.js";
import { nativeDispatcher } from "../src/native-rpc.js";
import { registerNativeTools, type NativeToolContext } from "../src/pi/native-tools.js";
import { registerMedia } from "../src/native/media-entry.js";
import { probeCapabilities } from "../src/native/pixelweave.js";
import { runJob, verifyRegions } from "../src/native/pixelweave-job.js";
import { Staging } from "../src/native/staging.js";
import { binaries } from "../src/runtime.js";

const EXECUTABLE = process.env.AVE_PIXELWEAVE ?? binaries.pixelweave;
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
  opened = NativeProjectService.open(root, cas, "ave.sqlite", { pixelweaveExecutable: EXECUTABLE });
  capabilities = await probeCapabilities({ executable: EXECUTABLE });
});

afterEach(async () => {
  opened.lease.release();
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

/** Real jobs fail when the required private engine is not prepared. */
const itRuntime = (name: string, body: () => void | Promise<void>, timeout?: number) =>
  it(name, async () => {
    expect(capabilities, capabilities.reason).toMatchObject({ available: true });
    await body();
  }, timeout);

function projectSnapshot(assetSha256: string, width = WIDTH, height = HEIGHT) {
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
      size: [width, height],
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
  itRuntime("places a layer on a candidate and never touches the working timeline", async () => {
    const { source } = await fixtures();
    const asset = await registerMedia(cas, source, { id: "A", mediaType: "image/png" });
    const view = await opened.service.create({ name: "图层", snapshot: projectSnapshot(asset.sha256) });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "标注");

    const placed = await opened.service.pixelweaveEditCandidate({
      project: view.project.id,
      candidate: candidate.id,
      requestId: "job-1",
      expectedVersion: 1,
      revision: view.head.id,
      sourceSha256: asset.sha256,
      frame: 0,
      bounds: AUTHORIZED,
      protect: PROTECTED,
      frames: [0, 100],
      trackId: "graphics",
      intent: "画一个标记",
      changes: [{
        id: "c1", kind: "vector",
        guide: {
          svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">` +
            `<rect x="18" y="14" width="20" height="16" fill="#ff0000"/></svg>`,
          opacity: 1,
        },
      }],
      actor: { device: "owner-test", role: "owner" },
      signal: new AbortController().signal,
    });
    const blob = placed.asset;
    expect(placed.regions).toMatchObject({ passed: true, outsideChanged: 0, protectedChanged: 0 });
    expect(placed.verify).toMatchObject({ status: "verified" });
    expect(placed.audit).toMatchObject({ status: "verified" });
    expect(placed.isolated).toBe(process.platform === "linux");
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
    const assetId = layers[0]!.source!.assetId;
    expect(assetId).toMatch(/^pw-/);
    expect(candidateSnapshot.assets.find(asset => asset.id === assetId)?.sha256).toBe(blob.sha256);
    expect(blob.sha256).not.toBe(asset.sha256);
  }, 180_000);

  itRuntime("allocates a fresh explicit order for repeated approved edits", async () => {
    const { source } = await fixtures();
    const asset = await registerMedia(cas, source, { id: "A", mediaType: "image/png" });
    const view = await opened.service.create({ name: "连续精修", snapshot: projectSnapshot(asset.sha256) });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "连续候选");
    const submit = async (requestId: string, expectedVersion: number, revision: string, frames: [number, number]) => {
      const request = {
        project: view.project.id,
        candidate: candidate.id,
        requestId,
        expectedVersion,
        revision,
        sourceSha256: asset.sha256,
        frame: 0,
        bounds: AUTHORIZED,
        protect: PROTECTED,
        frames,
        trackId: "graphics",
        intent: "连续精修并分配独立图层顺序",
        changes: [{
          id: "c1", kind: "vector",
          guide: {
            svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">` +
              `<rect x="18" y="14" width="20" height="16" fill="#ff0000"/></svg>`,
            opacity: 1,
          },
        }],
        actor: { device: "owner-test", role: "owner" as const },
        signal: new AbortController().signal,
      };
      const prepared = await opened.service.pixelweaveEditCandidate({ ...request, stage: "prepare" });
      return opened.service.pixelweaveEditCandidate({
        ...request, stage: "commit", approvalDigest: prepared.approvalDigest,
      });
    };
    const first = await submit("job-order-1", 1, view.head.id, [0, 50]);
    expect(first.candidate.version).toBe(2);
    const second = await submit("job-order-2", 2, first.candidate.head, [50, 100]);
    expect(second.candidate.version).toBe(3);
    const snapshot = await opened.service.candidateSnapshot(view.project.id, candidate.id);
    const layers = snapshot.sequence.tracks.flatMap(track => track.kind === "graphic" ? track.layers : []);
    expect(layers.map(layer => layer.order).sort((a, b) => a - b)).toEqual([0, 1]);
    expect(layers.map(layer => layer.frames)).toEqual(expect.arrayContaining([[0, 50], [50, 100]]));
    expect((await opened.service.get(view.project.id)).project.version).toBe(1);
  }, 240_000);

  itRuntime("refuses a hard seam but prepares an explicitly feathered camera-matched retry", async () => {
    const source = join(root, "textured.png");
    execFileSync(binaries.ffmpeg, [
      "-nostdin", "-v", "error", "-xerror", "-f", "lavfi", "-i", "testsrc2=s=64x48:r=25:d=1",
      "-frames:v", "1", "-y", source,
    ], { timeout: 60_000 });
    const asset = await registerMedia(cas, source, { id: "A", mediaType: "image/png" });
    const view = await opened.service.create({ name: "硬诊断", snapshot: projectSnapshot(asset.sha256) });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "硬诊断候选");
    const request = {
      project: view.project.id,
      candidate: candidate.id,
      requestId: "job-hard-diagnostic",
      expectedVersion: 1,
      revision: view.head.id,
      sourceSha256: asset.sha256,
      frame: 0,
      bounds: { x: 0, y: 0, width: WIDTH, height: HEIGHT },
      protect: { x: 0, y: 0, width: 1, height: 1 },
      frames: [0, 100] as const,
      trackId: "graphics",
      intent: "验证硬失败不能取得审批摘要",
      changes: [{
        id: "c1", kind: "vector",
        guide: {
          svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">` +
            `<rect x="8" y="8" width="16" height="16" fill="#ff0000"/></svg>`,
          opacity: 1,
        },
      }],
      stage: "prepare" as const,
      actor: { device: "owner-test", role: "owner" as const },
      signal: new AbortController().signal,
    };
    await expect(opened.service.pixelweaveEditCandidate(request)).rejects.toMatchObject({
      code: "QA_FAILED",
      message: expect.stringContaining("vector_seam"),
    });
    await expect(opened.service.pixelweaveEditCandidate({
      ...request,
      requestId: "job-hard-diagnostic-unsupported",
      changes: [{ ...request.changes[0]!, guide: { ...request.changes[0]!.guide, lockAlpha: false } }],
    })).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    const prepared = await opened.service.pixelweaveEditCandidate({
      ...request,
      requestId: "job-hard-diagnostic-feathered",
      changes: [{
        ...request.changes[0]!,
        guide: { ...request.changes[0]!.guide, featherPx: 6, matchCamera: true },
      }],
    });
    expect(prepared.stage).toBe("prepare");
    expect(prepared.approvalDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(prepared.prepared.status).toBe("prepared");
    expect(opened.service.getCandidate(view.project.id, candidate.id).version).toBe(1);
  }, 240_000);

  itRuntime("prepares with Pi and commits only the same approval digest", async () => {
    const { source } = await fixtures();
    const asset = await registerMedia(cas, source, { id: "A", mediaType: "image/png" });
    const view = await opened.service.create({ name: "审批", snapshot: projectSnapshot(asset.sha256) });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "标注");
    const request = {
      project: view.project.id,
      candidate: candidate.id,
      requestId: "job-approval",
      expectedVersion: 1,
      revision: view.head.id,
      sourceSha256: asset.sha256,
      frame: 0,
      bounds: AUTHORIZED,
      protect: PROTECTED,
      frames: [0, 100] as const,
      trackId: "graphics",
      intent: "画一个标记",
      changes: [{
        id: "c1", kind: "vector",
        guide: {
          svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">` +
            `<rect x="18" y="14" width="20" height="16" fill="#ff0000"/></svg>`,
          opacity: 1,
        },
      }],
      observe: {
        crop: [16, 12, 32, 24], zoom: 2, sampleMetrics: true,
        includePixels: false, returnInlineImage: false,
      },
      actor: { device: "pi-test", role: "pi" as const },
      signal: new AbortController().signal,
    };
    const preparation = await opened.service.pixelweaveEditCandidate({
      ...request, stage: "prepare",
    });
    expect(preparation.stage).toBe("prepare");
    expect(preparation.approvalDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(preparation.prepared.status).toBe("prepared");
    expect(preparation.preview?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(preparation.observe)).toContain("metrics");
    expect(JSON.stringify(preparation.observe)).not.toContain("\"data\"");
    expect(JSON.stringify(preparation)).not.toContain(root);
    expect(JSON.stringify(preparation)).not.toContain("\"output\"");
    expect(JSON.stringify(preparation)).not.toContain("projectId");
    expect(JSON.stringify(preparation)).not.toContain("revisionHash");
    expect(JSON.stringify(preparation)).not.toContain("bindingDigest");
    expect(opened.service.getCandidate(view.project.id, candidate.id).version).toBe(1);

    const committed = await opened.service.pixelweaveEditCandidate({
      ...request,
      stage: "commit",
      approvalDigest: preparation.approvalDigest,
      actor: { device: "owner-test", role: "owner" },
    });
    expect(committed.stage).toBe("commit");
    expect(committed.approvalDigest).toBe(preparation.approvalDigest);
    expect(committed.candidate.version).toBe(2);
    expect(committed.verify).toMatchObject({ status: "verified" });
    expect(committed.audit).toMatchObject({ status: "verified" });
    expect(JSON.stringify(committed)).not.toContain(root);
    expect(JSON.stringify(committed)).not.toContain("\"output\"");

    const second = await opened.service.createCandidate(view.project.id, 1, "篡改检查");
    const tampered = await opened.service.pixelweaveEditCandidate({
      ...request,
      candidate: second.candidate.id,
      requestId: "job-approval-tamper",
      stage: "prepare",
    });
    await expect(opened.service.pixelweaveEditCandidate({
      ...request,
      candidate: second.candidate.id,
      requestId: "job-approval-tamper",
      stage: "commit",
      approvalDigest: tampered.approvalDigest,
      actor: { device: "owner-test", role: "owner" },
      changes: [{
        ...request.changes[0]!,
        guide: {
          ...request.changes[0]!.guide,
          svg: request.changes[0]!.guide.svg.replace("#ff0000", "#00ff00"),
        },
      }],
    })).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    expect(opened.service.getCandidate(view.project.id, second.candidate.id).version).toBe(1);
  }, 180_000);

  itRuntime("stops a revoked device before the final candidate publication", async () => {
    const { source } = await fixtures();
    const asset = await registerMedia(cas, source, { id: "A", mediaType: "image/png" });
    const view = await opened.service.create({ name: "发布前吊销", snapshot: projectSnapshot(asset.sha256) });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "吊销候选");
    const request = {
      project: view.project.id,
      candidate: candidate.id,
      requestId: "job-revoke-publication",
      expectedVersion: 1,
      revision: view.head.id,
      sourceSha256: asset.sha256,
      frame: 0,
      bounds: AUTHORIZED,
      protect: PROTECTED,
      frames: [0, 100] as const,
      trackId: "graphics",
      intent: "验证发布前重新鉴权",
      changes: [{
        id: "c1", kind: "vector",
        guide: {
          svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">` +
            `<rect x="18" y="14" width="20" height="16" fill="#ff0000"/></svg>`,
          opacity: 1,
        },
      }],
      actor: { device: "owner-test", role: "owner" as const },
      signal: new AbortController().signal,
    };
    const prepared = await opened.service.pixelweaveEditCandidate({ ...request, stage: "prepare" });
    let checks = 0;
    await expect(opened.service.pixelweaveEditCandidate({
      ...request,
      stage: "commit",
      approvalDigest: prepared.approvalDigest,
      authorize: () => {
        checks += 1;
        if (checks === 4) editorFailure("PERMISSION_DENIED", "设备已在发布前吊销");
      },
    })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(checks).toBe(4);
    expect(opened.service.getCandidate(view.project.id, candidate.id).version).toBe(1);
    expect((await opened.service.get(view.project.id)).head.id).toBe(view.head.id);
  }, 180_000);

  itRuntime("checks actor, candidate version and capability before starting work", async () => {
    const { source } = await fixtures();
    const asset = await registerMedia(cas, source, { id: "A", mediaType: "image/png" });
    const view = await opened.service.create({ name: "边界", snapshot: projectSnapshot(asset.sha256) });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "标注");
    const request = {
      project: view.project.id,
      candidate: candidate.id,
      requestId: "job-boundary",
      expectedVersion: 1,
      revision: view.head.id,
      sourceSha256: asset.sha256,
      frame: 0,
      bounds: AUTHORIZED,
      protect: PROTECTED,
      frames: [0, 100] as const,
      trackId: "graphics",
      intent: "画一个标记",
      changes: [{
        id: "c1", kind: "vector",
        guide: {
          svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}"></svg>`,
          opacity: 1,
        },
      }],
      actor: { device: "owner-test", role: "owner" as const },
      signal: new AbortController().signal,
    };
    await expect(opened.service.pixelweaveEditCandidate({
      ...request, actor: { device: "operator-test", role: "operator" },
    })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(opened.service.pixelweaveEditCandidate({
      ...request, expectedVersion: 2,
    })).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    await expect(opened.service.pixelweaveEditCandidate({
      ...request, frame: 1,
    })).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    await expect(opened.service.pixelweaveEditCandidate({
      ...request, changes: [{ id: "c1", kind: "mesh_warp", guide: {} }],
    })).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    expect(opened.service.getCandidate(view.project.id, candidate.id).version).toBe(1);
  });

  itRuntime("accepts a 1024 by 768 PNG within the measured limit", async () => {
    const width = 1024;
    const height = 768;
    const source = join(root, "large.png");
    await writeFile(source, png(width, height, (x, y) => [(x * 4) & 255, (y * 5) & 255, 128]));
    const asset = await registerMedia(cas, source, { id: "A", mediaType: "image/png" });
    const view = await opened.service.create({
      name: "大图", snapshot: projectSnapshot(asset.sha256, width, height),
    });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "大图标注");
    const placed = await opened.service.pixelweaveEditCandidate({
      project: view.project.id,
      candidate: candidate.id,
      requestId: "job-large",
      expectedVersion: 1,
      revision: view.head.id,
      sourceSha256: asset.sha256,
      frame: 0,
      bounds: AUTHORIZED,
      protect: PROTECTED,
      frames: [0, 100],
      trackId: "graphics",
      intent: "在大图上画一个标记",
      changes: [{
        id: "c1", kind: "vector",
        guide: {
          svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
            `<rect x="18" y="14" width="20" height="16" fill="#ff0000"/></svg>`,
          opacity: 1,
        },
      }],
      actor: { device: "owner-test", role: "owner" },
      signal: new AbortController().signal,
    });
    expect(placed.regions).toMatchObject({ passed: true, outsideChanged: 0, protectedChanged: 0 });
    expect(placed.regions.authorizedChanged).toBeGreaterThan(0);
    expect(placed.candidate.version).toBe(2);
  }, 180_000);

  itRuntime("observes through MCP without writing the candidate, working version or CAS", async () => {
    const { source } = await fixtures();
    const original = await registerMedia(cas, source, { id: "A", mediaType: "image/png" });
    const view = await opened.service.create({ name: "只读观察", snapshot: projectSnapshot(original.sha256) });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "观察候选");
    const casBefore = (await readdir(join(root, "cas"), { recursive: true })).sort();
    const observed = await opened.service.pixelweaveObserveCandidate({
      project: view.project.id,
      candidate: candidate.id,
      expectedVersion: 1,
      revision: view.head.id,
      sourceSha256: original.sha256,
      observe: {
        crop: [16, 12, 32, 24], zoom: 2, sampleMetrics: true,
        includePixels: false, returnInlineImage: false,
      },
      actor: { device: "viewer-test", role: "viewer" },
      signal: new AbortController().signal,
    });
    expect(JSON.stringify(observed.observe)).toContain("metrics");
    expect(JSON.stringify(observed.observe)).not.toContain("\"data\"");
    expect(JSON.stringify(observed.observe)).not.toContain("pixelValues");
    expect(JSON.stringify(observed)).not.toContain(root);
    expect(observed.candidate.version).toBe(1);
    expect(observed.isolated).toBe(process.platform === "linux");
    expect((await readdir(join(root, "cas"), { recursive: true })).sort()).toEqual(casBefore);
    expect((await opened.service.get(view.project.id)).head.id).toBe(view.head.id);

    const base = {
      project: view.project.id,
      candidate: candidate.id,
      expectedVersion: 1,
      revision: view.head.id,
      sourceSha256: original.sha256,
      actor: { device: "viewer-test", role: "viewer" as const },
      signal: new AbortController().signal,
    };
    await expect(opened.service.pixelweaveObserveCandidate({
      ...base, observe: { includePixels: true },
    })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(opened.service.pixelweaveObserveCandidate({
      ...base, observe: { crop: [0, 0, WIDTH + 1, HEIGHT] },
    })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(opened.service.pixelweaveObserveCandidate({
      ...base, expectedVersion: 2,
    })).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    expect((await readdir(join(root, "cas"), { recursive: true })).sort()).toEqual(casBefore);
  }, 180_000);

  itRuntime("converts and renders through MCP with an independent audit and candidate-only writes", async () => {
    const { source } = await fixtures();
    const original = await registerMedia(cas, source, { id: "A", mediaType: "image/png" });
    const view = await opened.service.create({ name: "矢量工具", snapshot: projectSnapshot(original.sha256) });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "矢量候选");
    const converted = await opened.service.pixelweaveMediaTool({
      project: view.project.id,
      candidate: candidate.id,
      requestId: "media-convert-1",
      expectedVersion: 1,
      revision: view.head.id,
      tool: "convert",
      sourceSha256: original.sha256,
      actor: { device: "pi-test", role: "pi" },
      signal: new AbortController().signal,
    });
    expect(converted.report).toMatchObject({ status: "ok", mode: "spans" });
    expect(converted.report).not.toHaveProperty("output");
    expect(JSON.stringify(converted)).not.toContain(root);
    expect(converted.asset.mediaType).toBe("image/svg+xml");
    expect(converted.candidate.version).toBe(2);
    expect(converted.isolated).toBe(process.platform === "linux");

    const rendered = await opened.service.pixelweaveMediaTool({
      project: view.project.id,
      candidate: candidate.id,
      requestId: "media-render-1",
      expectedVersion: 2,
      revision: converted.candidate.head,
      tool: "render",
      sourceSha256: converted.asset.sha256,
      referenceSha256: original.sha256,
      actor: { device: "pi-test", role: "pi" },
      signal: new AbortController().signal,
    });
    expect(rendered.report).toMatchObject({ status: "ok" });
    expect(rendered.report).not.toHaveProperty("output");
    expect(JSON.stringify(rendered)).not.toContain(root);
    expect(rendered.audit).toMatchObject({ status: "passed", publicReady: true });
    expect(rendered.size).toEqual([WIDTH, HEIGHT]);
    expect(rendered.asset.mediaType).toBe("image/png");
    expect(rendered.candidate.version).toBe(3);
    expect(decodeFirstFrame(cas.pathFor(rendered.asset)).equals(decodeFirstFrame(source))).toBe(true);

    // Both tools bind assets but never place a layer or advance the working version.
    const candidateSnapshot = await opened.service.candidateSnapshot(view.project.id, candidate.id);
    expect(candidateSnapshot.assets.some(asset => asset.sha256 === converted.asset.sha256)).toBe(true);
    expect(candidateSnapshot.assets.some(asset => asset.sha256 === rendered.asset.sha256)).toBe(true);
    expect(candidateSnapshot.sequence.tracks.flatMap(track =>
      track.kind === "graphic" ? track.layers : [])).toHaveLength(0);
    expect((await opened.service.get(view.project.id)).project.version).toBe(1);
    expect((await opened.service.get(view.project.id)).head.id).toBe(view.head.id);

    const current = rendered.candidate;
    const base = {
      project: view.project.id,
      candidate: candidate.id,
      expectedVersion: current.version,
      revision: current.head,
      tool: "convert" as const,
      sourceSha256: original.sha256,
      signal: new AbortController().signal,
    };
    await expect(opened.service.pixelweaveMediaTool({
      ...base, requestId: "media-operator", actor: { device: "operator-test", role: "operator" },
    })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(opened.service.pixelweaveMediaTool({
      ...base, requestId: "media-path", sourceSha256: "../../source.png",
      actor: { device: "owner-test", role: "owner" },
    })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(opened.service.pixelweaveMediaTool({
      ...base, requestId: "media-stale", expectedVersion: 2,
      actor: { device: "owner-test", role: "owner" },
    })).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    await expect(opened.service.pixelweaveMediaTool({
      ...base, requestId: "media-missing", sourceSha256: "0".repeat(64),
      actor: { device: "owner-test", role: "owner" },
    })).rejects.toMatchObject({ code: "ASSET_NOT_FOUND" });
    await expect(opened.service.pixelweaveMediaTool({
      ...base, requestId: "media-wrong-input", tool: "render",
      referenceSha256: original.sha256,
      actor: { device: "owner-test", role: "owner" },
    })).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    expect(opened.service.getCandidate(view.project.id, candidate.id).version).toBe(3);

    const compressed = join(root, "converted.svgz");
    await writeFile(compressed, gzipSync(await readFile(cas.pathFor(converted.asset))));
    const compressedBlob = await cas.importFile(compressed, "image/svg+xml");
    const bound = await opened.service.editCandidate({
      project: view.project.id,
      candidate: candidate.id,
      requestId: "bind-svgz-not-verified",
      expectedVersion: 3,
      operations: [{
        op: "asset.bind", assetId: "pw-svgz-not-verified",
        sha256: compressedBlob.sha256, videoTimeBase: [1, 25],
      }],
    });
    expect(bound.candidate.version).toBe(4);
    await expect(opened.service.pixelweaveMediaTool({
      project: view.project.id,
      candidate: candidate.id,
      requestId: "media-svgz-not-verified",
      expectedVersion: 4,
      revision: bound.candidate.head,
      tool: "render",
      sourceSha256: compressedBlob.sha256,
      referenceSha256: original.sha256,
      actor: { device: "owner-test", role: "owner" },
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    expect(opened.service.getCandidate(view.project.id, candidate.id).version).toBe(4);
  }, 240_000);

  itRuntime("rejects JPEG convert until AVE has end-to-end format evidence", async () => {
    const { source: pngSource } = await fixtures();
    const source = join(root, "source.jpg");
    execFileSync(binaries.ffmpeg, [
      "-nostdin", "-v", "error", "-xerror", "-i", pngSource, "-frames:v", "1", "-y", source,
    ], { timeout: 60_000 });
    const asset = await registerMedia(cas, source, { id: "A", mediaType: "image/jpeg" });
    const view = await opened.service.create({ name: "未验收格式", snapshot: projectSnapshot(asset.sha256) });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "JPEG 候选");
    await expect(opened.service.pixelweaveMediaTool({
      project: view.project.id,
      candidate: candidate.id,
      requestId: "media-jpeg-not-verified",
      expectedVersion: 1,
      revision: view.head.id,
      tool: "convert",
      sourceSha256: asset.sha256,
      actor: { device: "owner-test", role: "owner" },
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    expect(opened.service.getCandidate(view.project.id, candidate.id).version).toBe(1);
  }, 180_000);

  itRuntime("enforces the real v4 dispatcher through observe, approval, convert and render", async () => {
    const { source } = await fixtures();
    const original = await registerMedia(cas, source, { id: "A", mediaType: "image/png" });
    const view = await opened.service.create({ name: "RPC 矢量", snapshot: projectSnapshot(original.sha256) });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "RPC 候选");
    let current = true;
    const dispatch = nativeDispatcher(opened.service, () => current);
    const call = async (role: "owner" | "operator" | "viewer", name: string, params: unknown): Promise<any> =>
      (await dispatch({ device: `${role}-test`, role }, name, params)).value;

    const capabilities = await call("viewer", "native.pixelweave.capabilities", {});
    expect(capabilities.available).toBe(true);
    expect(capabilities.capabilities.operations).toEqual(expect.arrayContaining([
      "observe", "prepare", "commit", "verify", "convert", "render", "audit",
    ]));
    const base = {
      project: view.project.id,
      candidate: candidate.id,
      expectedVersion: 1,
      revision: view.head.id,
      sourceSha256: original.sha256,
    };
    const observed = await call("viewer", "native.pixelweave.observe", {
      ...base,
      observe: { crop: [16, 12, 32, 24], includePixels: false, returnInlineImage: false },
    });
    expect(JSON.stringify(observed.observe)).toContain("metrics");
    expect(JSON.stringify(observed)).not.toContain(root);

    const edit = {
      ...base,
      requestId: "rpc-edit-1",
      frame: 0,
      bounds: AUTHORIZED,
      protect: PROTECTED,
      frames: [0, 100],
      trackId: "graphics",
      intent: "通过 RPC 画一个标记",
      changes: [{
        id: "c1", kind: "vector",
        guide: {
          svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">` +
            `<rect x="18" y="14" width="20" height="16" fill="#ff0000"/></svg>`,
          opacity: 1,
        },
      }],
    };
    await expect(call("operator", "native.pixelweave.prepare", edit))
      .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(call("owner", "native.pixelweave.commit", edit))
      .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    const prepared = await call("owner", "native.pixelweave.prepare", edit);
    expect(prepared.stage).toBe("prepare");
    expect(prepared.approvalDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(prepared)).not.toContain(root);
    const committed = await call("owner", "native.pixelweave.commit", {
      ...edit, approvalDigest: prepared.approvalDigest,
    });
    expect(committed.stage).toBe("commit");
    expect(committed.verify.status).toBe("verified");
    expect(committed.audit.status).toBe("verified");
    expect(committed.candidate.version).toBe(2);

    const convertRequest = {
      project: view.project.id,
      candidate: candidate.id,
      requestId: "rpc-convert-1",
      expectedVersion: 2,
      revision: committed.candidate.head,
      sourceSha256: original.sha256,
    };
    await expect(call("viewer", "native.pixelweave.convert", convertRequest))
      .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    const converted = await call("owner", "native.pixelweave.convert", convertRequest);
    expect(converted.tool).toBe("convert");
    expect(converted.report.status).toBe("ok");
    expect(converted.candidate.version).toBe(3);
    const rendered = await call("owner", "native.pixelweave.render", {
      project: view.project.id,
      candidate: candidate.id,
      requestId: "rpc-render-1",
      expectedVersion: 3,
      revision: converted.candidate.head,
      sourceSha256: converted.asset.sha256,
      referenceSha256: original.sha256,
    });
    expect(rendered.tool).toBe("render");
    expect(rendered.audit.status).toBe("passed");
    expect(rendered.candidate.version).toBe(4);
    expect(JSON.stringify(rendered)).not.toContain(root);
    const candidateSnapshot = await call("viewer", "native.candidate.snapshot", {
      project: view.project.id, candidate: candidate.id,
    });
    const snapshotValue = JSON.parse(candidateSnapshot);
    const renderedAsset = snapshotValue.assets.find(asset => asset.sha256 === rendered.asset.sha256);
    expect(renderedAsset).toBeDefined();
    await expect(call("owner", "native.candidate.edit", {
      project: view.project.id,
      candidate: candidate.id,
      expectedVersion: 4,
      requestId: "rpc-overlap-1",
      label: "PixelWeave 图层",
      operations: [{
        op: "layer.place",
        layerId: "pw-ui-rpc-overlap-1",
        trackId: "graphics",
        frames: [0, 100],
        order: 1,
        assetId: renderedAsset.id,
        sourceRevision: rendered.candidate.head,
        sourceFrame: 0,
        sourceBounds: [0, 0, 64, 48],
      }],
    })).rejects.toMatchObject({
      name: "EditorError",
      code: "INVALID_ARGUMENT",
      message: expect.stringContaining("隐式重叠"),
    });
    expect(opened.service.getCandidate(view.project.id, candidate.id).version).toBe(4);
    const placed = await call("owner", "native.candidate.edit", {
      project: view.project.id,
      candidate: candidate.id,
      expectedVersion: 4,
      requestId: "rpc-place-1",
      label: "PixelWeave 图层",
      operations: [{
        op: "layer.place",
        layerId: "pw-ui-rpc-place-1",
        trackId: "graphics",
        frames: [100, 200],
        order: 1,
        assetId: renderedAsset.id,
        sourceRevision: rendered.candidate.head,
        sourceFrame: 0,
        sourceBounds: [0, 0, 64, 48],
      }],
    });
    expect(placed.created).toContain("pw-ui-rpc-place-1");
    expect(opened.service.getCandidate(view.project.id, candidate.id).version).toBe(5);

    current = false;
    await expect(call("viewer", "native.pixelweave.observe", {
      ...base,
      expectedVersion: 4,
      revision: rendered.candidate.head,
    })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  }, 240_000);

  itRuntime("drives the controlled Pi tool and advances its candidate context after media writes", async () => {
    const { source } = await fixtures();
    const original = await registerMedia(cas, source, { id: "A", mediaType: "image/png" });
    const view = await opened.service.create({ name: "Pi 矢量", snapshot: projectSnapshot(original.sha256) });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "Pi 候选");
    const tools = new Map<string, { execute: (id: string, input: any, signal?: AbortSignal) => Promise<any> }>();
    const hooks = new Map<string, (event: any) => any>();
    const pi = {
      registerTool(tool: { name: string; execute: (id: string, input: any, signal?: AbortSignal) => Promise<any> }) {
        tools.set(tool.name, tool);
      },
      on(event: string, handler: (payload: any) => any) { hooks.set(event, handler); },
    };
    const ctx: NativeToolContext = {
      service: opened.service,
      projectId: view.project.id,
      mode: "edit",
      candidateId: candidate.id,
      candidateVersion: 1,
      candidateHead: view.head.id,
      budget: { operations: 8, renderSeconds: 60, candidates: 1, evidenceFrames: 8 },
    };
    registerNativeTools(pi as never, ctx);
    const call = async (input: any) => {
      const blocked = hooks.get("tool_call")!({ toolName: "native_pixelweave", input });
      if (blocked?.block) throw new Error(blocked.reason);
      return tools.get("native_pixelweave")!.execute("pi-call", input);
    };
    const base = { candidate: candidate.id, sourceSha256: original.sha256 };
    const observed = await call({
      ...base, action: "observe",
      observe: { crop: [16, 12, 32, 24], includePixels: false, returnInlineImage: false },
    });
    expect(JSON.stringify(observed.details.observe)).toContain("metrics");
    expect(ctx.candidateVersion).toBe(1);
    expect(ctx.budget?.operations).toBe(8);

    const prepared = await call({
      ...base,
      action: "prepare",
      requestId: "pi-prepare-1",
      frame: 0,
      bounds: AUTHORIZED,
      protect: PROTECTED,
      frames: [0, 100],
      trackId: "graphics",
      intent: "Pi 准备一个标记",
      changes: [{
        id: "c1", kind: "vector",
        guide: {
          svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">` +
            `<rect x="18" y="14" width="20" height="16" fill="#ff0000"/></svg>`,
          opacity: 1,
          featherPx: 1,
          matchCamera: false,
        },
      }],
    });
    expect(prepared.details.stage).toBe("prepare");
    expect(prepared.details.approvalDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(ctx.candidateVersion).toBe(1);
    expect(ctx.budget?.operations).toBe(7);

    const converted = await call({
      ...base, action: "convert", requestId: "pi-convert-1",
    });
    expect(converted.details.tool).toBe("convert");
    expect(converted.details.candidate.version).toBe(2);
    expect(ctx.candidateVersion).toBe(2);
    expect(ctx.candidateHead).toBe(converted.details.candidate.head);
    const rendered = await call({
      candidate: candidate.id,
      action: "render",
      requestId: "pi-render-1",
      sourceSha256: converted.details.asset.sha256,
      referenceSha256: original.sha256,
    });
    expect(rendered.details.audit.status).toBe("passed");
    expect(rendered.details.candidate.version).toBe(3);
    expect(ctx.candidateVersion).toBe(3);
    expect(ctx.candidateHead).toBe(rendered.details.candidate.head);
    expect(ctx.budget?.operations).toBe(5);
    expect(JSON.stringify({ observed, prepared, converted, rendered })).not.toContain(root);

    await expect(call({
      ...base, action: "commit", requestId: "pi-commit-forbidden",
      approvalDigest: prepared.details.approvalDigest,
    })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(hooks.get("tool_call")!({
      toolName: "native_pixelweave",
      input: { ...base, action: "observe", candidate: "foreign" },
    })).toMatchObject({ block: true });
    expect(opened.service.getCandidate(view.project.id, candidate.id).version).toBe(3);
    expect((await opened.service.get(view.project.id)).head.id).toBe(view.head.id);
  }, 240_000);

  itRuntime("rejects an image above the measured 1024 pixel dimension before conversion", async () => {
    const width = 1025;
    const height = 768;
    const source = join(root, "too-large.png");
    await writeFile(source, png(width, height, (x, y) => [(x * 4) & 255, (y * 5) & 255, 128]));
    const asset = await registerMedia(cas, source, { id: "A", mediaType: "image/png" });
    const view = await opened.service.create({
      name: "超限图", snapshot: projectSnapshot(asset.sha256, width, height),
    });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "超限候选");
    await expect(opened.service.pixelweaveMediaTool({
      project: view.project.id,
      candidate: candidate.id,
      requestId: "media-too-large",
      expectedVersion: 1,
      revision: view.head.id,
      tool: "convert",
      sourceSha256: asset.sha256,
      actor: { device: "owner-test", role: "owner" },
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    expect(opened.service.getCandidate(view.project.id, candidate.id).version).toBe(1);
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

  itRuntime("an unreferenced result is collectable, not leaked", async () => {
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
