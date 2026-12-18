/**
 * P7: the legacy engine really opens a backup.
 *
 * The plan requires an older application to be able to open the legacy project
 * from a backup taken before the migration. A backup that only parses is not
 * that: an offline clip renders the offline slate, so this renders a frame from
 * the backup with the real legacy engine and checks it is a real picture rather
 * than a placeholder.
 */
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContentAddressedStore, sha256Bytes } from "@ave/cas";
import { backupLegacyProject } from "../src/native/legacy-backup.js";
import { binaries } from "../src/process.js";

const FIXTURE = new URL("./fixtures/legacy-retimed.fcproj", import.meta.url).pathname;
const WIDTH = 320;
const HEIGHT = 180;
const FRAMES = 48;

const directories: string[] = [];
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-backup-engine-"));
  directories.push(root);
});

afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

/**
 * Media the fixture's document names, produced here rather than read from the
 * working tree: a test that needs a file the repository does not carry passes
 * on one machine and fails on a clean one.
 */
async function makeMedia(file: string): Promise<void> {
  const raw = join(file, "..", "source.rgb");
  const frames = Array.from({ length: FRAMES }, (_, ordinal) => {
    const buffer = Buffer.alloc(WIDTH * HEIGHT * 3);
    for (let y = 0; y < HEIGHT; y++) {
      for (let x = 0; x < WIDTH; x++) {
        const offset = (y * WIDTH + x) * 3;
        // A per-pixel varied picture, so a real frame is distinguishable from
        // the flat offline slate the engine renders when media is missing.
        // A smooth gradient would survive scaling as only a few hundred
        // colours and look like the slate.
        const noise = (x * 73856093) ^ (y * 19349663) ^ (ordinal * 83492791);
        buffer[offset] = noise & 255;
        buffer[offset + 1] = (noise >> 8) & 255;
        buffer[offset + 2] = (noise >> 16) & 255;
      }
    }
    return buffer;
  });
  await writeFile(raw, Buffer.concat(frames));
  await new Promise<void>((resolve, reject) => {
    const child = spawn(binaries.ffmpeg, [
      "-nostdin", "-v", "error", "-xerror",
      "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${WIDTH}x${HEIGHT}`,
      "-framerate", "24000/1001", "-i", raw,
      "-c:v", "ffv1", "-pix_fmt", "bgr0", "-video_track_timescale", "24000",
      "-y", file,
    ], { stdio: "ignore" });
    child.on("error", reject);
    child.on("close", code => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
  });
}

/** Render one program frame with the real legacy engine. */
function renderFrame(project: string, dataDir: string, out: string): Uint8Array {
  execFileSync(binaries.filmcraft, [
    "--compact", "--data-dir", dataDir, "--project", project,
    "exec", "file.exportFrame",
    JSON.stringify({ format: "png", target: "program", depth: 8, path: out, time: 0 }),
  ], { encoding: "utf8", timeout: 180_000 });
  return decode(out);
}

/** The frame's pixels, so a comparison is about the picture and not the file. */
function decode(file: string): Uint8Array {
  return execFileSync(binaries.ffmpeg, [
    "-nostdin", "-v", "error", "-i", file, "-frames:v", "1",
    "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
  ], { maxBuffer: 64 * 1024 * 1024 });
}

describe("the legacy engine opens a backup", () => {
  it("renders the real picture from the backup, not an offline slate", async () => {
    const cas = new ContentAddressedStore(join(root, "cas"));
    await cas.initialize();
    const document = new Uint8Array(await readFile(FIXTURE));
    const source = join(root, "synth.mp4");
    await makeMedia(source);
    const blob = await cas.importFile(source, "video/mp4");

    const taken = await backupLegacyProject({
      root, project: "p", revision: "r",
      document, hash: sha256Bytes(document),
      assets: [{
        id: "A", item: 8, name: "synth.mp4", source: blob,
        info: {
          format: "mov", duration: 0, frames: 48, width: 320, height: 180,
          fps: null, video: true, audio: false, sampleRate: 0, streams: [],
        },
      } as never],
      cas,
    });
    expect(taken.media).toBe(1);

    // The engine reads the backup and reports the same clips the document has.
    const inspected = execFileSync(binaries.filmcraft, [
      "--compact", "--data-dir", join(root, "data"),
      "--project", join(taken.directory, "project.fcproj"), "run", "-",
    ], { input: JSON.stringify({ id: "sequence.inspect" }) + "\n", encoding: "utf8", timeout: 180_000 });
    const reply = JSON.parse(inspected.trim().split("\n").at(-1)!);
    expect(reply.ok).toBe(true);
    const clips = reply.result.video.flatMap((track: { items: Record<string, number>[] }) => track.items)
      .map((clip: Record<string, number>) => [clip.clip, clip.item, clip.startFrame, clip.endFrame]);
    expect(clips).toEqual([[10, 8, 0, 20], [13, 8, 20, 40]]);

    // The frame the backup renders is the frame the same project renders when
    // the media sits beside it. That is the real test: a backup that lost its
    // media renders the offline slate instead, which differs pixel for pixel.
    const fromBackup = renderFrame(
      join(taken.directory, "project.fcproj"), join(root, "data"), join(root, "backup.png"),
    );
    // The same document with the same media beside it, which is what the
    // original project looked like before any migration.
    const beside = join(root, "beside");
    await mkdir(beside, { recursive: true });
    await writeFile(join(beside, "project.fcproj"), document);
    await link(source, join(beside, "synth.mp4"));
    const fromOriginal = renderFrame(
      join(beside, "project.fcproj"), join(root, "data2"), join(root, "original.png"),
    );
    expect(fromBackup.length).toBe(fromOriginal.length);
    expect(Buffer.compare(Buffer.from(fromBackup), Buffer.from(fromOriginal))).toBe(0);
    // And it is a real picture, not the flat offline slate the engine renders
    // for a clip whose media is missing.
    const offline = renderFrame(FIXTURE, join(root, "data3"), join(root, "offline.png"));
    expect(Buffer.compare(Buffer.from(fromBackup), Buffer.from(offline))).not.toBe(0);
  }, 300_000);
});
