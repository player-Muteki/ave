/**
 * P7: a migrated project renders and survives an independent decode.
 *
 * A migration is only proven when the native chain takes the migrated snapshot,
 * renders it with the real FFmpeg toolchain and an independent full decode
 * accepts the result. That is what this test runs: the committed legacy
 * document, migrated without the legacy engine, through the native render
 * path, and then decoded back to check the frames it produced.
 */
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContentAddressedStore, sha256Bytes } from "@ave/cas";
import { PresentationIndex, Ratio } from "@ave/project-model";
import { plan } from "@ave/ave-engine";
import { registerMedia } from "../src/native/media-entry.js";
import { Staging } from "../src/native/staging.js";
import { executePlan } from "../src/native/execute.js";
import { verifyOutput } from "../src/native/deliver.js";
import { migrateLegacy } from "../src/native/legacy-execute.js";

const WIDTH = 320;
const HEIGHT = 180;
const FRAMES = 48;
const SIZE = WIDTH * HEIGHT * 3;
/** One frame of a 1/24000 time base: 24000/1001 fps, as the fixture uses. */
const TICKS_PER_FRAME = 1001;

const directories: string[] = [];
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-migrated-"));
  directories.push(root);
});

afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

/** A frame whose corner patch encodes its own ordinal, so it can be read back. */
function frameBytes(ordinal: number): Buffer {
  const buffer = Buffer.alloc(SIZE);
  const r = (ordinal >> 16) & 255;
  const g = (ordinal >> 8) & 255;
  const b = ordinal & 255;
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const offset = (y * WIDTH + x) * 3;
      if (y < 16 && x < 16) {
        buffer[offset] = r; buffer[offset + 1] = g; buffer[offset + 2] = b;
      } else {
        buffer[offset] = Math.floor((x * 255) / WIDTH);
        buffer[offset + 1] = Math.floor((y * 255) / HEIGHT);
        buffer[offset + 2] = ordinal % 256;
      }
    }
  }
  return buffer;
}

/** Media whose frames sit at exactly `TICKS_PER_FRAME * i`, as the fixture expects. */
async function makeSource(): Promise<string> {
  const raw = join(root, "source.rgb");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(raw, Buffer.concat(Array.from({ length: FRAMES }, (_, i) => frameBytes(i))));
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

/** Read the source-frame ordinal out of one output frame's corner patch. */
function readOrdinal(frame: Buffer): number {
  return (frame[0] << 16) | (frame[1] << 8) | frame[2];
}

describe("a migrated project renders and decodes back", () => {
  it("shows the frames the legacy project showed, after a real render", async () => {
    const document = new Uint8Array(await readFile(new URL("./fixtures/legacy-retimed.fcproj", import.meta.url)));
    const cas = new ContentAddressedStore(join(root, "cas"));
    await cas.initialize();
    const asset = await registerMedia(cas, await makeSource(), { id: "A", mediaType: "video/quicktime" });

    const migrated = migrateLegacy({
      document, sourceSha256: sha256Bytes(document),
      assets: [{
        id: "A", sha256: asset.sha256, legacyItem: 8,
        videoTimeBase: asset.videoTimeBase ?? [1, 24000], audioRate: asset.audioRate,
      }],
    });

    const spans = Array.from({ length: FRAMES }, (_, i) => ({
      pts: BigInt(TICKS_PER_FRAME * i), duration: BigInt(TICKS_PER_FRAME),
    }));
    const indexes = new Map([["A", PresentationIndex.of(spans, Ratio.reduced(1, 24000))]]);
    const renderPlan = plan(migrated.snapshot, {
      profile: { kind: "preview", width: WIDTH, height: HEIGHT, fps: [24000, 1001] },
      encoding: { kind: "lossless", audio: "none" },
      indexes,
    });
    expect(renderPlan.frames).toEqual([0, 40]);

    await mkdir(join(root, "staging"), { recursive: true });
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
    expect(qa.decodedFrames).toBe(40);

    // Decode the produced file and read back which source frame each output
    // frame shows. The legacy project plays source frames 29..10 in reverse,
    // then source frames 0..39 at 200 %.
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
    expect(decoded.length).toBe(40 * SIZE);
    const seen = Array.from({ length: 40 }, (_, i) => readOrdinal(decoded.subarray(i * SIZE, (i + 1) * SIZE)));
    const expected = [
      ...Array.from({ length: 20 }, (_, i) => 29 - i),
      ...Array.from({ length: 20 }, (_, i) => i * 2),
    ];
    expect(seen).toEqual(expected);

    await staging.release(rendered.directory);
  }, 300_000);
});
