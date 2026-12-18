/**
 * P7: a migration runs with no FilmCraft installed.
 *
 * The plan allows a legacy importer that is isolated and does not require
 * FilmCraft. This runs the whole migration entry point while recording every
 * process it starts, and refuses any that names the legacy engine. The run goes
 * through the real dispatcher, the real content store and a real media file
 * registered by hash, so it is the entry point a client calls.
 *
 * Recording the processes is what makes the claim checkable: the engine paths
 * are resolved when a module loads, so pointing an environment variable at an
 * empty directory would not change what a later call opens.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContentAddressedStore, sha256Bytes } from "@ave/cas";
import { NativeProjectService } from "../src/native/service.js";
import { nativeDispatcher } from "../src/native-rpc.js";
import type { LegacyRevisionSource } from "../src/native/legacy-migration-service.js";

/**
 * Record every binary the migration asks to run. The real `run` is still used,
 * so the media probe really happens; the point is that a call naming the legacy
 * engine is visible and refused.
 */
const started: string[] = [];
vi.mock("../src/process.js", async original => {
  const actual = await original<typeof import("../src/process.js")>();
  return {
    ...actual,
    run: (file: string, args: string[], options?: unknown) => {
      started.push(file);
      if (/filmcraft/i.test(file)) {
        return Promise.reject(new Error(`the migration started the legacy engine: ${file}`));
      }
      return actual.run(file, args, options as never);
    },
  };
});

const WIDTH = 320;
const HEIGHT = 180;
const FRAMES = 48;
const SIZE = WIDTH * HEIGHT * 3;
const TICKS_PER_FRAME = 1001;

const directories: string[] = [];
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-migrate-isolated-"));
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

async function makeSource(): Promise<string> {
  const raw = join(root, "source.rgb");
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

describe("a migration needs no legacy engine", () => {
  it("reports and executes without starting the legacy binary", async () => {
    const cas = new ContentAddressedStore(join(root, "cas"));
    await cas.initialize();
    const { DatabaseSync } = await import("node:sqlite");
    const service = new NativeProjectService(new DatabaseSync(join(root, "ave.sqlite")), cas, root);
    const { registerMedia } = await import("../src/native/media-entry.js");
    const asset = await registerMedia(cas, await makeSource(), { id: "A", mediaType: "video/quicktime" });

    // The reader does what the daemon does: it reads the document and
    // registers the media by hash out of the content store. Going through it
    // is what makes this a test of the real path rather than of a shortcut.
    const { readLegacyAssets, documentOf } = await import("../src/native/legacy-migration-service.js");
    const file = join(root, "legacy.fcproj");
    await writeFile(file, await readFile(new URL("./fixtures/legacy-retimed.fcproj", import.meta.url)));
    const document = await documentOf(file);
    const source: LegacyRevisionSource = {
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
    };
    const dispatch = nativeDispatcher(service, async () => source, backup);
    const project = randomUUID();

    const report = await dispatch(
      { role: "viewer", device: randomUUID() },
      "native.migration.report", { project },
    );
    expect((report.value as { counts: { unsupported: number } }).counts.unsupported).toBe(0);

    const executed = await dispatch(
      { role: "owner", device: randomUUID() },
      "native.migration.execute", { project, name: "无旧引擎" },
    );
    const value = executed.value as {
      project: { id: string }; legacyFrames: number; nativeFrames: number;
      legacySamples: number; nativeSamples: number; resumed: boolean;
    };
    expect(value.resumed).toBe(false);
    expect(value.legacyFrames).toBe(40);
    expect(value.nativeFrames).toBe(40);
    expect(value.legacySamples).toBe(value.nativeSamples);
    // The project and its record were written.
    expect(service.migrationOf(value.project.id)).toBeDefined();

    // Registration really probed the media, and nothing named the legacy engine.
    expect(started.some(file => /ffprobe/.test(file))).toBe(true);
    expect(started.filter(file => /filmcraft/i.test(file))).toEqual([]);
    await service.drain();
  }, 300_000);
});
