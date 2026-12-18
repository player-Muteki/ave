/**
 * P7: the migration through the real Studio wiring.
 *
 * `studio.legacyRevision` and `studio.backupLegacy` are what the network layer
 * calls. Every other migration test supplies its own reader and backup, so this
 * one runs the real ones: a legacy project the daemon actually holds is read by
 * the daemon, backed up by the daemon, and the backup is opened by the real
 * legacy engine.
 */
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { studio } from "./fixture.js";
import { binaries } from "../src/process.js";
import { sha256Bytes } from "@ave/cas";

const WIDTH = 320;
const HEIGHT = 180;
const FRAMES = 48;
const FIXTURE = new URL("./fixtures/legacy-retimed.fcproj", import.meta.url).pathname;

const directories: string[] = [];
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-migration-studio-"));
  directories.push(root);
});

afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

/** Media the legacy document names, produced here rather than read from disk. */
async function makeMedia(file: string): Promise<void> {
  const raw = join(file, "..", "source.rgb");
  await writeFile(raw, Buffer.concat(Array.from({ length: FRAMES }, (_, ordinal) => {
    const buffer = Buffer.alloc(WIDTH * HEIGHT * 3);
    for (let y = 0; y < HEIGHT; y++) {
      for (let x = 0; x < WIDTH; x++) {
        const offset = (y * WIDTH + x) * 3;
        const noise = (x * 73856093) ^ (y * 19349663) ^ (ordinal * 83492791);
        buffer[offset] = noise & 255;
        buffer[offset + 1] = (noise >> 8) & 255;
        buffer[offset + 2] = (noise >> 16) & 255;
      }
    }
    return buffer;
  })));
  await new Promise<void>((resolve, reject) => {
    const child = spawn(binaries.ffmpeg, [
      "-nostdin", "-v", "error", "-xerror",
      "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${WIDTH}x${HEIGHT}`,
      "-framerate", "24000/1001", "-i", raw,
      "-c:v", "ffv1", "-pix_fmt", "bgr0", "-video_track_timescale", "24000", "-y", file,
    ], { stdio: "ignore" });
    child.on("error", reject);
    child.on("close", code => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
  });
}

describe("the migration through the real studio", () => {
  it("reads a legacy project the daemon holds and backs it up", async () => {
    const service = await studio({ root });
    try {
      // A legacy project as the daemon holds it: the document on disk, a
      // revision that records its hash, and media in the content store.
      const document = new Uint8Array(await readFile(FIXTURE));
      const projectId = randomUUID();
      const revisionId = randomUUID();
      const branchId = randomUUID();
      const media = join(root, "synth.mp4");
      await makeMedia(media);
      const bytes = new Uint8Array(await readFile(media));
      const blob = await service.cas.importFile(media, "video/mp4");
      const versionDir = join(root, "projects", projectId, "versions", revisionId);
      await mkdir(versionDir, { recursive: true });
      await writeFile(join(versionDir, "project.fcproj"), document);

      const asset = {
        id: randomUUID(), item: 8, name: "synth.mp4", source: blob,
        info: {
          format: "mov", duration: 0, frames: FRAMES, width: WIDTH, height: HEIGHT,
          fps: null, timeBase: { num: 1, den: 24000 },
          video: true, audio: false, sampleRate: 0, streams: [],
        },
      };
      service.store.db.prepare("INSERT INTO projects VALUES(?,?,?)").run(
        projectId, Date.now(), JSON.stringify({
          id: projectId, name: "旧工程", updatedAt: Date.now(), version: 1, notify: false,
          activeBranch: branchId, branches: [{ id: branchId, name: "主线", head: revisionId, fork: null }],
          redo: {}, cursor: { frame: 0, selection: [] },
        }),
      );
      service.store.db.prepare("INSERT INTO revisions VALUES(?,?,?,?)").run(
        revisionId, projectId, Date.now(), JSON.stringify({
          id: revisionId, parent: null, createdAt: Date.now(), label: "旧工程",
          hash: sha256Bytes(document), assets: [asset], annotations: [],
          timeline: { sequence: 7, width: WIDTH, height: HEIGHT, fps: { num: 24000, den: 1001 }, frames: 40, tracks: [] },
          changes: [],
        }),
      );

      // The daemon reads what it holds.
      const source = await service.legacyRevision(projectId, revisionId);
      expect(source.hash).toBe(sha256Bytes(document));
      expect(source.legacyAssets).toHaveLength(1);
      // The media is registered by hash with the time base the probe found.
      expect(source.assets).toHaveLength(1);
      expect(source.assets[0]!.legacyItem).toBe(8);
      expect(source.assets[0]!.sha256).toBe(blob.sha256);

      // The daemon takes the backup.
      const taken = await service.backupLegacy(source, projectId, revisionId);
      expect(taken.media).toBe(1);
      // The backup holds the media where the document says it is.
      const linked = await stat(join(taken.directory, "synth.mp4"));
      expect(linked.size).toBe(bytes.byteLength);
      // The engine opens that backup and renders from it.
      const frame = join(root, "from-backup.png");
      execFileSync(binaries.filmcraft, [
        "--compact", "--data-dir", join(root, "data"),
        "--project", join(taken.directory, "project.fcproj"),
        "exec", "file.exportFrame",
        JSON.stringify({ format: "png", target: "program", depth: 8, path: frame, time: 0 }),
      ], { encoding: "utf8", timeout: 180_000 });
      expect((await stat(frame)).size).toBeGreaterThan(0);
    } finally {
      await service.close();
    }
  }, 300_000);
});
