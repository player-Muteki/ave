/**
 * P7: what still works when FilmCraft is not installed.
 *
 * The plan's final gate asks for a run that confirms nothing downloaded,
 * loaded or started FilmCraft, and allows the fallback of keeping a version
 * that reads legacy projects in parallel. This runs the daemon against an
 * engine directory that holds FFmpeg and no FilmCraft at all, and records every
 * process it starts, so the claim rests on what was actually executed.
 *
 * What it shows: the daemon starts, reads legacy projects, and serves the
 * native chain and the migration. What it also shows, honestly: a legacy edit
 * is refused rather than served, because that is the one thing the legacy
 * engine is still needed for.
 */
import { mkdtemp, mkdir, cp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Every process anything in this file asks to run, recorded by its whole
 * command line.
 *
 * Recording the file alone is not enough: on Linux the legacy engine is not
 * started directly, it is the argument of the isolation wrapper. Replacing
 * `run` is not enough either, because the legacy adapter calls it from inside
 * the module it lives in. So a call that reaches the engine is refused here,
 * the way it would be on a machine that never installed it.
 *
 * What counts as reaching the engine is the program the isolation wrapper is
 * told to execute, not any argument that happens to name it: the native chain
 * runs FFmpeg through the same wrapper, and the wrapper's own path is not a
 * legacy start. Getting this wrong would refuse the native chain and call that
 * a passing run.
 */
const started: string[] = [];
vi.mock("../src/process.js", async original => {
  const actual = await original<typeof import("../src/process.js")>();
  return {
    ...actual,
    run: (file: string, args: string[], options?: unknown) => {
      const line = [file, ...args].join(" ");
      started.push(line);
      // The isolation wrapper separates its own arguments from the program it
      // runs with `--`; the program is the first argument after it.
      const separator = args.indexOf("--");
      const program = separator >= 0 ? args[separator + 1] : file;
      if (/filmcraft/i.test(program ?? "")) {
        return Promise.reject(new Error("legacy engine is not installed"));
      }
      return actual.run(file, args, options as never);
    },
  };
});

const WIDTH = 160;
const HEIGHT = 90;
const SIZE = WIDTH * HEIGHT * 3;

const directories: string[] = [];
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-no-legacy-"));
  directories.push(root);
  started.length = 0;
});

afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

function frameBytes(ordinal: number): Buffer {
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
}

async function makeSource(): Promise<string> {
  const raw = join(root, "source.rgb");
  await writeFile(raw, Buffer.concat(Array.from({ length: 100 }, (_, i) => frameBytes(i))));
  const output = join(root, "source.mov");
  await new Promise<void>((resolve, reject) => {
    const child = spawn("ffmpeg", [
      "-nostdin", "-v", "error", "-xerror",
      "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${WIDTH}x${HEIGHT}`,
      "-framerate", "25", "-i", raw,
      "-c:v", "ffv1", "-pix_fmt", "bgr0", "-video_track_timescale", "25",
      output,
    ], { stdio: "ignore" });
    child.on("error", reject);
    child.on("close", code => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
  });
  return output;
}

/** Media at the fixture's own rate and size: 320x180 at 24000/1001, 48 frames. */
async function makeLegacySource(): Promise<string> {
  const W = 320, H = 180;
  const raw = join(root, "legacy.rgb");
  const frames = Array.from({ length: 48 }, (_, ordinal) => {
    const buffer = Buffer.alloc(W * H * 3);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const offset = (y * W + x) * 3;
        if (y < 16 && x < 16) {
          buffer[offset] = (ordinal >> 16) & 255;
          buffer[offset + 1] = (ordinal >> 8) & 255;
          buffer[offset + 2] = ordinal & 255;
        } else {
          buffer[offset] = Math.floor((x * 255) / W);
          buffer[offset + 1] = Math.floor((y * 255) / H);
          buffer[offset + 2] = ordinal % 256;
        }
      }
    }
    return buffer;
  });
  await writeFile(raw, Buffer.concat(frames));
  const output = join(root, "legacy.mov");
  await new Promise<void>((resolve, reject) => {
    const child = spawn("ffmpeg", [
      "-nostdin", "-v", "error", "-xerror",
      "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${W}x${H}`,
      "-framerate", "24000/1001", "-i", raw,
      "-c:v", "ffv1", "-pix_fmt", "bgr0", "-video_track_timescale", "24000",
      output,
    ], { stdio: "ignore" });
    child.on("error", reject);
    child.on("close", code => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
  });
  return output;
}

/** An engine directory with FFmpeg and no FilmCraft at all. */
async function enginesWithoutFilmCraft(): Promise<string> {
  const engines = join(root, "engines");
  await mkdir(join(engines, "ffmpeg-9.1", "bin"), { recursive: true });
  for (const tool of ["ffmpeg", "ffprobe"]) {
    await cp(
      join(process.cwd(), ".tools", "ffmpeg-9.1", "bin", tool),
      join(engines, "ffmpeg-9.1", "bin", tool),
    );
  }
  // The isolation program is not FilmCraft: the native chain needs it to bound
  // the media processes it runs, so a machine without FilmCraft still has it.
  await cp(join(process.cwd(), ".tools", "ave-guard"), join(engines, "ave-guard"));
  return engines;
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

describe("a daemon with no FilmCraft installed", () => {
  it("starts, reads legacy projects and serves the native chain", async () => {
    const engines = await enginesWithoutFilmCraft();
    const previous = process.env.AVE_ENGINE_DIR;
    process.env.AVE_ENGINE_DIR = engines;
    const { Studio } = await import("../src/studio.js");
    const studio = await Studio.open({ root: join(root, "home") });
    try {
      // The daemon starts with no legacy engine present.
      expect(studio.listProjects()).toEqual([]);

      // The native chain works end to end: create, edit, undo, export.
      const { registerMedia } = await import("../src/native/media-entry.js");
      const asset = await registerMedia(
        studio.cas, await makeSource(), { id: "A", mediaType: "video/quicktime" },
      );
      const created = await studio.native.create({
        name: "无旧引擎",
        snapshot: {
          format: "ave", schemaVersion: 1,
          assets: [{ id: "A", sha256: asset.sha256, videoTimeBase: asset.videoTimeBase ?? [1, 25] }],
          fonts: [],
          sequence: {
            id: "seq-1", size: [WIDTH, HEIGHT], fps: [25, 1], audioRate: 48000,
            tracks: [{
              id: "main", kind: "linked-av",
              clips: [{ id: "take-1", assetId: "A", sourcePts: [25, 75], frames: [0, 50] }],
            }],
          },
          constraints: [], annotations: [],
        },
      });
      const edited = await studio.native.edit({
        project: created.project.id, requestId: "r1",
        baseRevision: created.head.id, expectedVersion: 1,
        operations: [{ op: "clip.split", clipId: "take-1", atSourcePts: 40 }],
      });
      expect(edited.view.project.version).toBe(2);
      // Undo the split, so the exported revision is the one this test media
      // covers end to end.
      const undone = await studio.native.undo(created.project.id, edited.view.project.version);
      const pending = await studio.native.requestExport({
        project: created.project.id, revision: undone.head.id, format: "h264", quality: 80,
      });
      const delivered = await studio.native.approveExport({
        project: created.project.id, digest: pending.digest, allow: true,
      });
      expect(delivered!.qa.decodedFrames).toBe(50);

      // The migration serves too: it reads the document and registers media.
      const { nativeDispatcher } = await import("../src/native-rpc.js");
      const { readLegacyAssets, documentOf } = await import("../src/native/legacy-migration-service.js");
      const { randomUUID } = await import("node:crypto");
      // The fixture's source positions land on whole ticks of a 1/24000 time
      // base, so the media it is migrated with must have that time base.
      const legacy = await registerMedia(
        studio.cas, await makeLegacySource(), { id: "L", mediaType: "video/quicktime" },
      );
      const document = await documentOf(new URL("./fixtures/legacy-retimed.fcproj", import.meta.url).pathname);
      const dispatch = nativeDispatcher(studio.native, async () => ({
        document,
        hash: (await import("@ave/cas")).sha256Bytes(document),
        legacyAssets: [] as never[],
      assets: await readLegacyAssets(studio.cas, [{
          id: "L", item: 8, name: "legacy.mov",
          source: { sha256: legacy.sha256, bytes: legacy.bytes, mediaType: legacy.mediaType },
          info: {
            format: "", duration: 0, frames: 48, width: 320, height: 180,
            fps: null, video: true, audio: !!legacy.audioRate, sampleRate: legacy.audioRate ?? 0, streams: [],
          },
        } as never]),
      }), backup);
      const migrated = await dispatch(
        { role: "owner", device: randomUUID() },
        "native.migration.execute", { project: randomUUID(), name: "无旧引擎迁移" },
      );
      expect((migrated.value as { nativeFrames: number }).nativeFrames).toBe(40);
    } finally {
      await studio.close();
      if (previous === undefined) delete process.env.AVE_ENGINE_DIR;
      else process.env.AVE_ENGINE_DIR = previous;
    }

    // Nothing named the legacy engine was ever started.
    expect(started.filter(line => /filmcraft/i.test(line))).toEqual([]);
    // The run really used the FFmpeg toolchain.
    expect(started.some(line => /ffmpeg|ffprobe/.test(line))).toBe(true);
  }, 300_000);

  it("refuses a legacy edit rather than serving it, and says why", async () => {
    const engines = await enginesWithoutFilmCraft();
    const previous = process.env.AVE_ENGINE_DIR;
    process.env.AVE_ENGINE_DIR = engines;
    const { Studio } = await import("../src/studio.js");
    const studio = await Studio.open({ root: join(root, "home") });
    try {
      // Reading a legacy project is a database read: it names no engine.
      expect(studio.listProjects()).toEqual([]);

      // An edit is the one thing the legacy engine is still needed for. With
      // the engine absent the attempt fails and says the engine is unavailable,
      // rather than producing a project nothing can open.
      const failure = await studio
        .createProject({ name: "无旧引擎", width: 320, height: 180, fps: 25 })
        .then(() => null, error => error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as { code?: string }).code).toBe("CAPABILITY_UNAVAILABLE");
      // Nothing was published: a project that cannot be created is not listed.
      expect(studio.listProjects()).toEqual([]);
    } finally {
      await studio.close();
      if (previous === undefined) delete process.env.AVE_ENGINE_DIR;
      else process.env.AVE_ENGINE_DIR = previous;
    }
    // The refusal came from the engine being absent, not from a hidden start.
    expect(started.filter(line => /filmcraft/i.test(line))).toEqual([]);
  }, 300_000);
});
