/**
 * P7: migrating a real legacy project end to end.
 *
 * The plan requires using legacy samples to exercise a migration. The document
 * here is one the legacy engine itself wrote, kept beside what that engine
 * reported for it, so the run is a real migration rather than a migration of a
 * hand-written fixture.
 *
 * The media is produced by this test rather than read from the working tree:
 * a test that needs a file the repository does not carry passes on one machine
 * and fails on a clean one, which is exactly what a clean install would catch.
 *
 * The document is registered by content hash, migrated without the legacy
 * engine, rendered by the native chain and decoded back, and every output frame
 * is compared with the source frame the plan says it shows.
 */
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContentAddressedStore, sha256Bytes } from "@ave/cas";
import { PresentationIndex, Ratio, resolveFrame, sequenceFrames } from "@ave/project-model";
import { plan } from "@ave/ave-engine";
import { NativeProjectService } from "../src/native/service.js";
import { registerMedia } from "../src/native/media-entry.js";
import { Staging } from "../src/native/staging.js";
import { executePlan } from "../src/native/execute.js";
import { verifyOutput } from "../src/native/deliver.js";
import { migrateLegacy } from "../src/native/legacy-execute.js";

const WIDTH = 320;
const HEIGHT = 180;
const SIZE = WIDTH * HEIGHT * 3;
const TICKS_PER_FRAME = 1001;
const FRAMES = 48;

/** The committed document the legacy engine wrote, and what it reported. */
const DOCUMENT = new URL("./fixtures/legacy-retimed.fcproj", import.meta.url);
const TRUTH = new URL("./fixtures/legacy-retimed.engine.json", import.meta.url);

const directories: string[] = [];
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-real-migration-"));
  directories.push(root);
});

afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

/** Media at the fixture's own rate and size: 320x180 at 24000/1001, 48 frames. */
async function makeSource(): Promise<string> {
  const raw = join(root, "source.rgb");
  const frames = Array.from({ length: FRAMES }, (_, ordinal) => {
    const buffer = Buffer.alloc(SIZE);
    for (let y = 0; y < HEIGHT; y++) {
      for (let x = 0; x < WIDTH; x++) {
        const offset = (y * WIDTH + x) * 3;
        if (y < 16 && x < 16) {
          buffer[offset] = (ordinal >> 16) & 255;
          buffer[offset + 1] = (ordinal >> 8) & 255;
          buffer[offset + 2] = ordinal & 255;
        } else {
          buffer[offset] = Math.floor((x * 255) / WIDTH);
          buffer[offset + 1] = Math.floor((y * 255) / HEIGHT);
          buffer[offset + 2] = ordinal % 256;
        }
      }
    }
    return buffer;
  });
  await writeFile(raw, Buffer.concat(frames));
  const output = join(root, "source.mov");
  await new Promise<void>((resolve, reject) => {
    const child = spawn("ffmpeg", [
      "-nostdin", "-v", "error", "-xerror",
      "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${WIDTH}x${HEIGHT}`,
      "-framerate", "24000/1001", "-i", raw,
      "-c:v", "ffv1", "-pix_fmt", "bgr0", "-video_track_timescale", "24000",
      output,
    ], { stdio: "ignore" });
    child.on("error", reject);
    child.on("close", code => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
  });
  return output;
}

/** The media items a document references, and the item each is bound to. */
function mediaItems(document: unknown): { item: number; path: string }[] {
  const items = (document as { project: { items: Record<string, any> } }).project.items;
  return Object.values(items)
    .filter(item => item?.kind?.Media?.media?.File)
    .map(item => ({ item: item.id, path: item.kind.Media.media.File.path as string }));
}

/**
 * A backup stand-in for suites that check the dispatcher's own rules. The real
 * backup writes and re-reads the document against a content store, which
 * `native-backup.test.ts` covers.
 */
const backup = async (read: { document: Uint8Array; legacyAssets: readonly unknown[] }) => ({
  directory: join(root, "backups", "stand-in"),
  document: read.document,
  media: read.legacyAssets.length,
});

describe("migrating a real legacy project", () => {
  it("migrates it, renders it and reads the frames back", async () => {
      const document = new Uint8Array(await readFile(DOCUMENT));
      const cas = new ContentAddressedStore(join(root, "cas"));
      await cas.initialize();
      const asset = await registerMedia(cas, await makeSource(), { id: "A", mediaType: "video/quicktime" });

      // Every media item the document names must have a registered asset, or
      // the migration stops rather than dropping it.
      const bound = mediaItems(JSON.parse(new TextDecoder().decode(document)));
      expect(bound.length).toBeGreaterThan(0);
      const assets = bound.map(entry => ({
        id: "A", sha256: asset.sha256, legacyItem: entry.item,
        videoTimeBase: asset.videoTimeBase ?? ([1, 24000] as const),
        ...(asset.audioRate ? { audioRate: asset.audioRate } : {}),
      }));

      const migrated = migrateLegacy({ document, sourceSha256: sha256Bytes(document), assets });
      const snapshot = migrated.snapshot;
      const frames = Number(sequenceFrames(snapshot));
      expect(frames).toBe(migrated.nativeFrames);
      expect(migrated.legacyFrames).toBe(migrated.nativeFrames);
      // The audio length follows the frames at the sequence's own rate.
      expect(migrated.legacySamples).toBe(migrated.nativeSamples);

      const spans = Array.from({ length: FRAMES }, (_, i) => ({
        pts: BigInt(TICKS_PER_FRAME * i), duration: BigInt(TICKS_PER_FRAME),
      }));
      const indexes = new Map([["A", PresentationIndex.of(spans, Ratio.reduced(1, 24000))]]);
      const renderPlan = plan(snapshot, {
        profile: { kind: "preview", width: WIDTH, height: HEIGHT, fps: [24000, 1001] },
        encoding: { kind: "lossless", audio: "none" },
        indexes,
      });

      await mkdir(join(root, "staging"), { recursive: true });
      const { DatabaseSync } = await import("node:sqlite");
      const staging = new Staging(join(root, "staging"), new DatabaseSync(join(root, "staging.sqlite")));
      const rendered = await executePlan({
        plan: renderPlan,
        cas,
        staging,
        sources: new Map([["A", cas.pathFor({ sha256: asset.sha256 })]]),
        geometry: new Map([["A", { width: WIDTH, height: HEIGHT }]]),
        signal: new AbortController().signal,
      });
      // The independent decode is the plan's own check.
      const qa = await verifyOutput(rendered.file, renderPlan, new AbortController().signal);
      expect(qa.decodedFrames).toBe(frames);

      // Decode the produced file and compare each output frame with the source
      // frame the plan says it shows. The render picks frames by ordinal, so a
      // pixel comparison proves the picture came from where the plan said.
      const decoded = await new Promise<Buffer>((resolve, reject) => {
        const child = spawn("ffmpeg", [
          "-nostdin", "-v", "error", "-i", rendered.file,
          "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
        ], { stdio: ["ignore", "pipe", "ignore"] });
        const chunks: Buffer[] = [];
        child.stdout.on("data", chunk => chunks.push(chunk as Buffer));
        child.on("error", reject);
        child.on("close", code => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`decode exited ${code}`))));
      });
      expect(decoded.length).toBe(frames * SIZE);

      const source = await new Promise<Buffer>((resolve, reject) => {
        const child = spawn("ffmpeg", [
          "-nostdin", "-v", "error", "-i", cas.pathFor({ sha256: asset.sha256 }),
          "-map", "0:v:0", "-fps_mode", "passthrough", "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
        ], { stdio: ["ignore", "pipe", "ignore"] });
        const chunks: Buffer[] = [];
        child.stdout.on("data", chunk => chunks.push(chunk as Buffer));
        child.on("error", reject);
        child.on("close", code => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`source decode exited ${code}`))));
      });

      for (let frame = 0n; frame < BigInt(frames); frame++) {
        const resolved = resolveFrame(snapshot, frame, indexes);
        expect(resolved.kind, `帧 ${frame}`).toBe("frame");
        if (resolved.kind !== "frame") continue;
        const produced = decoded.subarray(Number(frame) * SIZE, (Number(frame) + 1) * SIZE);
        const expected = source.subarray(resolved.sourceFrame * SIZE, (resolved.sourceFrame + 1) * SIZE);
        expect(produced.equals(expected), `输出帧 ${frame} 应等于源帧 ${resolved.sourceFrame}`).toBe(true);
      }
      await staging.release(rendered.directory);
  }, 300_000);

  it("agrees with what the legacy engine reported for the same document", async () => {
    const document = new Uint8Array(await readFile(DOCUMENT));
    const inspection = JSON.parse(await readFile(TRUTH, "utf8")).sequence;
    const { compareWithEngine } = await import("../src/native/legacy-execute.js");
    const result = compareWithEngine(document, inspection);
    // The migration reads the document itself, so the engine's own report for
    // that document is the check on it.
    expect(result.differences).toEqual([]);
    expect(result.clips).toBe(4);
  });

  it("registers through the service entry point as well", async () => {
    // The same run through the real dispatcher, with the daemon reading the
    // document and registering the media itself.
    const { nativeDispatcher } = await import("../src/native-rpc.js");
    const { readLegacyAssets, documentOf } = await import("../src/native/legacy-migration-service.js");
    const { randomUUID } = await import("node:crypto");
    const cas = new ContentAddressedStore(join(root, "cas"));
    await cas.initialize();
    const asset = await registerMedia(cas, await makeSource(), { id: "A", mediaType: "video/quicktime" });
    const { DatabaseSync } = await import("node:sqlite");
    const service = new NativeProjectService(new DatabaseSync(join(root, "ave.sqlite")), cas, root);
    const document = await documentOf(DOCUMENT.pathname);
    const dispatch = nativeDispatcher(service, async () => ({
      document,
      hash: sha256Bytes(document),
      legacyAssets: [] as never[],
      assets: await readLegacyAssets(cas, [{
        id: "A", item: 8, name: "source.mov",
        source: { sha256: asset.sha256, bytes: asset.bytes, mediaType: asset.mediaType },
        info: {
          format: "", duration: 0, frames: FRAMES, width: WIDTH, height: HEIGHT,
          fps: null, video: true, audio: !!asset.audioRate, sampleRate: asset.audioRate ?? 0, streams: [],
        },
      } as never]),
    }), backup);
    const result = await dispatch(
      { role: "owner", device: randomUUID() },
      "native.migration.execute", { project: randomUUID(), name: "真实样例" },
    );
    const value = result.value as { nativeFrames: number; resumed: boolean };
    expect(value.resumed).toBe(false);
    expect(value.nativeFrames).toBe(40);
    await service.drain();
  }, 300_000);
});
