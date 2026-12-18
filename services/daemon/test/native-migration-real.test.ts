/**
 * P7: migrating the real legacy samples this repository holds.
 *
 * The plan requires using legacy samples to exercise a migration and its
 * recovery. These are projects the legacy engine itself wrote, with their real
 * media files beside them, so the run is a real migration rather than a
 * migration of a hand-written fixture.
 *
 * Each sample is registered by content hash out of the real file, migrated
 * without the legacy engine, rendered by the native chain and decoded back, and
 * the frames it produced are compared with what the legacy engine reports for
 * the same document.
 */
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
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

/**
 * A real sample and the legacy item its media is bound to. `media` is the file
 * beside the document, which the migration registers by hash.
 */
const SAMPLES = [
  { document: ".tools/refactor/cut.fcproj", media: ".tools/refactor/synth.mp4" },
  { document: ".tools/refactor/synth.fcproj", media: ".tools/refactor/synth.mp4" },
  { document: ".tools/refactor/bridge/result.fcproj", media: ".tools/refactor/synth.mp4" },
] as const;

const directories: string[] = [];
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-real-migration-"));
  directories.push(root);
});

afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

/** The media items a document references, and the item each is bound to. */
function mediaItems(document: unknown): { item: number; path: string }[] {
  const items = (document as { project: { items: Record<string, any> } }).project.items;
  return Object.values(items)
    .filter(item => item?.kind?.Media?.media?.File)
    .map(item => ({ item: item.id, path: item.kind.Media.media.File.path as string }));
}

describe("migrating the real legacy samples", () => {
  for (const sample of SAMPLES) {
    it(`migrates ${sample.document}, renders it and reads the frames back`, async () => {
      const document = new Uint8Array(await readFile(sample.document));
      const cas = new ContentAddressedStore(join(root, "cas"));
      await cas.initialize();
      const asset = await registerMedia(cas, sample.media, { id: "A", mediaType: "video/mp4" });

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
  }

  it("registers through the service entry point as well", async () => {
    // The same run through the real dispatcher, with the daemon reading the
    // document and registering the media itself.
    const { nativeDispatcher } = await import("../src/native-rpc.js");
    const { readLegacyAssets, documentOf } = await import("../src/native/legacy-migration-service.js");
    const { randomUUID } = await import("node:crypto");
    const sample = SAMPLES[0]!;
    const cas = new ContentAddressedStore(join(root, "cas"));
    await cas.initialize();
    const asset = await registerMedia(cas, sample.media, { id: "A", mediaType: "video/mp4" });
    const { DatabaseSync } = await import("node:sqlite");
    const service = new NativeProjectService(new DatabaseSync(join(root, "ave.sqlite")), cas, root);
    const document = await documentOf(sample.document);
    const dispatch = nativeDispatcher(service, async () => ({
      document,
      hash: sha256Bytes(document),
      assets: await readLegacyAssets(cas, [{
        id: "A", item: 1, name: "synth.mp4",
        source: { sha256: asset.sha256, bytes: asset.bytes, mediaType: asset.mediaType },
        info: {
          format: "", duration: 0, frames: FRAMES, width: WIDTH, height: HEIGHT,
          fps: null, video: true, audio: !!asset.audioRate, sampleRate: asset.audioRate ?? 0, streams: [],
        },
      } as never]),
    }));
    const result = await dispatch(
      { role: "owner", device: randomUUID() },
      "native.migration.execute", { project: randomUUID(), name: "真实样例" },
    );
    const value = result.value as { nativeFrames: number; resumed: boolean };
    expect(value.resumed).toBe(false);
    expect(value.nativeFrames).toBe(48);
    await service.drain();
  }, 300_000);
});
