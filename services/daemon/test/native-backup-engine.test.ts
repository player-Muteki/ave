/**
 * P7: the legacy engine really opens a backup.
 *
 * The plan requires an older application to be able to open the legacy project
 * from a backup taken before the migration. A backup that only parses is not
 * that: an offline clip renders the offline slate, so this renders a frame from
 * the backup with the real legacy engine and checks it is a real picture rather
 * than a placeholder.
 */
import { mkdtemp, cp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContentAddressedStore, sha256Bytes } from "@ave/cas";
import { backupLegacyProject } from "../src/native/legacy-backup.js";

const FIXTURE = new URL("./fixtures/legacy-retimed.fcproj", import.meta.url).pathname;
const MEDIA = ".tools/refactor/synth.mp4";
const ENGINE = ".tools/filmcraft-0.21.1-linux-x86_64/bin/filmcraft-cli";

const directories: string[] = [];
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-backup-engine-"));
  directories.push(root);
});

afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

/** Render one program frame with the real legacy engine. */
function renderFrame(project: string, dataDir: string, out: string): Uint8Array {
  execFileSync(ENGINE, [
    "--compact", "--data-dir", dataDir, "--project", project,
    "exec", "file.exportFrame",
    JSON.stringify({ format: "png", target: "program", depth: 8, path: out, time: 0 }),
  ], { encoding: "utf8", timeout: 180_000 });
  return decode(out);
}

/** The frame's pixels, so a comparison is about the picture and not the file. */
function decode(file: string): Uint8Array {
  return execFileSync(".tools/ffmpeg-9.1/bin/ffmpeg", [
    "-nostdin", "-v", "error", "-i", file, "-frames:v", "1",
    "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
  ], { maxBuffer: 64 * 1024 * 1024 });
}

function distinctColours(pixels: Uint8Array): number {
  const seen = new Set<string>();
  for (let i = 0; i + 2 < pixels.length; i += 3) {
    seen.add(`${pixels[i]},${pixels[i + 1]},${pixels[i + 2]}`);
  }
  return seen.size;
}

describe("the legacy engine opens a backup", () => {
  it("renders the real picture from the backup, not an offline slate", async () => {
    const cas = new ContentAddressedStore(join(root, "cas"));
    await cas.initialize();
    const document = new Uint8Array(await readFile(FIXTURE));
    const source = join(root, "synth.mp4");
    await cp(MEDIA, source);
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
    const inspected = execFileSync(ENGINE, [
      "--compact", "--data-dir", join(root, "data"),
      "--project", join(taken.directory, "project.fcproj"), "run", "-",
    ], { input: JSON.stringify({ id: "sequence.inspect" }) + "\n", encoding: "utf8", timeout: 180_000 });
    const reply = JSON.parse(inspected.trim().split("\n").at(-1)!);
    expect(reply.ok).toBe(true);
    const clips = reply.result.video.flatMap((track: { items: Record<string, number>[] }) => track.items)
      .map((clip: Record<string, number>) => [clip.clip, clip.item, clip.startFrame, clip.endFrame]);
    expect(clips).toEqual([[10, 8, 0, 20], [13, 8, 20, 40]]);

    // The frame it renders is the source picture. The same project without its
    // media beside it renders the offline slate, which is flat: so a backup that
    // lost its media would show far fewer colours than the real frame does.
    const fromBackup = renderFrame(join(taken.directory, "project.fcproj"), join(root, "data"), join(root, "backup.png"));
    const offline = renderFrame(FIXTURE, join(root, "data2"), join(root, "offline.png"));
    expect(fromBackup.length).toBe(offline.length);
    expect(distinctColours(fromBackup)).toBeGreaterThan(distinctColours(offline) * 4);
  }, 300_000);
});
