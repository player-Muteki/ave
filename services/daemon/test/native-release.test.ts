/**
 * P7 release gate: the native chain, end to end, with no legacy engine.
 *
 * The plan requires a clean-environment run that creates a project, edits it,
 * restarts, undoes, exports and independently decodes, with nothing
 * downloading, loading or starting FilmCraft. This is that run, against real
 * media and the real FFmpeg toolchain.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import { NativeProjectService } from "../src/native/service.js";
import { registerMedia } from "../src/native/media-entry.js";

/**
 * Every binary the native chain asks to run, recorded for the whole run.
 *
 * The plan requires checking the actual child processes, not only what the
 * source imports: a module can reach the legacy engine through a path that no
 * import scan sees. The real `run` is still used, so the render and the decode
 * really happen; recording is what makes the claim checkable.
 */
const started: string[] = [];
vi.mock("../src/process.js", async original => {
  const actual = await original<typeof import("../src/process.js")>();
  return {
    ...actual,
    run: (file: string, args: string[], options?: unknown) => {
      started.push(file);
      if (/filmcraft/i.test(file)) {
        return Promise.reject(new Error(`the native chain started the legacy engine: ${file}`));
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
  root = await mkdtemp(join(tmpdir(), "ave-release-"));
  directories.push(root);
});

afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

function frameBytes(ordinal: number, seed: number): Buffer {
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
        buffer[offset + 2] = (ordinal * (seed + 1)) % 256;
      }
    }
  }
  return buffer;
}

async function makeSource(name: string, frames: number, seed: number): Promise<string> {
  const raw = join(root, `${name}.rgb`);
  await writeFile(raw, Buffer.concat(Array.from({ length: frames }, (_, i) => frameBytes(i, seed))));
  const output = join(root, `${name}.mov`);
  await new Promise<void>((resolve, reject) => {
    const child = spawn("ffmpeg", [
      "-nostdin", "-v", "error", "-xerror",
      "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${WIDTH}x${HEIGHT}`, "-framerate", "25",
      "-i", raw, "-c:v", "ffv1", "-pix_fmt", "bgr0", "-video_track_timescale", "25", output,
    ], { stdio: "ignore" });
    child.on("error", reject);
    child.on("close", code => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
  });
  return output;
}

describe("the native chain, end to end, with no legacy engine", () => {
  it("creates, edits, restarts, undoes, exports and independently decodes", async () => {
    const cas = new ContentAddressedStore(join(root, "cas"));
    await cas.initialize();

    // 1. Create a project from real media.
    const file = await makeSource("A", 100, 0);
    const asset = await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
    const opened = NativeProjectService.open(root, cas);
    const created = await opened.service.create({
      name: "放行",
      snapshot: {
        format: "ave",
        schemaVersion: 1,
        // The source has no audio track, so the project must not claim one.
        // Declaring sound the media does not have is exactly what the
        // independent decode is there to catch.
        assets: [{ id: "A", sha256: asset.sha256, videoTimeBase: [1, 25] }],
        fonts: [],
        sequence: {
          id: "seq-1", size: [WIDTH, HEIGHT], fps: [25, 1], audioRate: 48000,
          tracks: [{
            id: "main", kind: "linked-av",
            clips: [{ id: "take-1", assetId: "A", sourcePts: [25, 75], frames: [0, 50] }],
          }],
        },
        constraints: [],
        annotations: [],
      },
    });
    expect(created.project.version).toBe(1);

    // 2. Edit it.
    const edited = await opened.service.edit({
      project: created.project.id,
      requestId: "r1",
      baseRevision: created.head.id,
      expectedVersion: 1,
      operations: [{ op: "clip.split", clipId: "take-1", atSourcePts: 40 }],
    });
    expect(edited.view.project.version).toBe(2);
    expect(edited.apply.diff.length).toBeGreaterThan(0);

    // 3. Restart, and find the same project.
    opened.lease.release();
    const restarted = NativeProjectService.open(root, cas);
    const afterRestart = await restarted.service.get(created.project.id);
    expect(afterRestart.head.id).toBe(edited.view.head.id);
    expect(afterRestart.project.version).toBe(2);

    // 4. Undo.
    const undone = await restarted.service.undo(created.project.id, afterRestart.project.version);
    expect(undone.head.id).toBe(created.head.id);

    // 5. Export, with an approval.
    const pending = await restarted.service.requestExport({
      project: created.project.id,
      revision: undone.head.id,
      format: "h264",
      quality: 80,
    });
    expect(pending.digest).toMatch(/^[a-f0-9]{64}$/);
    const delivered = await restarted.service.approveExport({
      project: created.project.id, digest: pending.digest, allow: true,
    });
    expect(delivered).not.toBeNull();
    expect(delivered!.blob.sha256).toMatch(/^[a-f0-9]{64}$/);

    // 6. The independent decode already ran as part of the delivery.
    expect(delivered!.qa.decodedFrames).toBe(50);
    expect(delivered!.qa.video).toBe(true);
    expect(delivered!.qa.duration).toBeGreaterThan(0);

    restarted.lease.release();

    // 7. The run really started FFmpeg, and never the legacy engine.
    expect(started.some(file => /ffmpeg|ffprobe/.test(file))).toBe(true);
    expect(started.filter(file => /filmcraft/i.test(file))).toEqual([]);
  }, 300_000);

  it("nothing in the native chain starts the legacy engine", async () => {
    // The native modules import nothing from the legacy path. A run that
    // started FilmCraft would need one of these.
    const { readdir, readFile } = await import("node:fs/promises");
    const nativeDir = new URL("../src/native/", import.meta.url);
    for (const file of await readdir(nativeDir)) {
      if (!file.endsWith(".ts")) continue;
      const text = await readFile(new URL(file, nativeDir), "utf8");
      // A reference in a comment is fine; an import or a call is not.
      const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      expect(code.includes("runFilmCraft"), `${file} calls the legacy CLI`).toBe(false);
      expect(/from\s+"\.\.\/filmcraft/.test(code), `${file} imports the legacy adapter`).toBe(false);
      expect(/from\s+"\.\.\/process\.js"/.test(code) && code.includes("binaries.filmcraft"),
        `${file} uses the legacy binary`).toBe(false);
    }
  });
});
