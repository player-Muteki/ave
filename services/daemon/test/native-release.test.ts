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
import { ContentAddressedStore, sha256Bytes } from "@ave/cas";
import { NativeProjectService } from "../src/native/service.js";
import { registerMedia } from "../src/native/media-entry.js";
import { binaries } from "../src/runtime.js";

/**
 * Every binary the native chain asks to run, recorded for the whole run.
 *
 * The plan requires checking the actual child processes, not only what the
 * source imports: a module can reach the legacy engine through a path that no
 * import scan sees. The real `run` is still used, so the render and the decode
 * really happen; recording is what makes the claim checkable.
 */
const started: string[] = [];
vi.mock("../src/runtime.js", async original => {
  const actual = await original<typeof import("../src/runtime.js")>();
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

async function makeSource(name: string, frames: number, seed: number, audio = false): Promise<string> {
  const raw = join(root, `${name}.rgb`);
  await writeFile(raw, Buffer.concat(Array.from({ length: frames }, (_, i) => frameBytes(i, seed))));
  const pcm = join(root, `${name}.s16`);
  if (audio) {
    const samples = Buffer.alloc(frames * 1920 * 2);
    for (let frame = 0; frame < frames; frame++) samples.writeInt16LE(seed ? -20000 : 20000, frame * 1920 * 2);
    await writeFile(pcm, samples);
  }
  const output = join(root, `${name}.mov`);
  await new Promise<void>((resolve, reject) => {
    const child = spawn("ffmpeg", [
      "-nostdin", "-v", "error", "-xerror",
      "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${WIDTH}x${HEIGHT}`, "-framerate", "25",
      "-i", raw,
      ...(audio ? ["-f", "s16le", "-ar", "48000", "-ac", "1", "-i", pcm, "-c:a", "pcm_s16le"] : []),
      "-c:v", "ffv1", "-pix_fmt", "bgr0", "-video_track_timescale", "25", output,
    ], { stdio: "ignore" });
    child.on("error", reject);
    child.on("close", code => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
  });
  return output;
}

async function decodedVideo(path: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(binaries.ffmpeg, [
      "-nostdin", "-v", "error", "-xerror", "-i", path,
      "-map", "0:v:0", "-threads", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
    ], { stdio: ["ignore", "pipe", "inherit"] });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", reject);
    child.on("close", code => code === 0
      ? resolve(Buffer.concat(chunks)) : reject(new Error(`ffmpeg exited ${code}`)));
  });
}

async function captionFixture(fontFile: string, text: string) {
  const cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
  const asset = await registerMedia(cas, await makeSource("caption", 2, 0), { id: "A", mediaType: "video/quicktime" });
  const font = await cas.importFile(fontFile, "font/ttf");
  const opened = NativeProjectService.open(root, cas);
  const created = await opened.service.create({
    name: "字幕字体", snapshot: {
      format: "ave", schemaVersion: 1,
      assets: [{ id: "A", sha256: asset.sha256, videoTimeBase: [1, 25] }],
      fonts: [{ id: "font", sha256: font.sha256 }],
      sequence: {
        id: "seq", size: [WIDTH, HEIGHT], fps: [25, 1], audioRate: 48000,
        tracks: [
          { id: "main", kind: "linked-av", clips: [{ id: "take", assetId: "A", sourcePts: [0, 2], frames: [0, 2] }] },
          { id: "captions", kind: "caption", cues: [{ id: "line", fontId: "font", frames: [0, 2], text }] },
        ],
      },
      constraints: [], annotations: [],
    },
  });
  return { cas, opened, created };
}

describe("the native chain, end to end, with no legacy engine", () => {
  it("P2-01 isolates concurrent final deliveries with the same asset and clip IDs", async () => {
    const cas = new ContentAddressedStore(join(root, "cas"));
    await cas.initialize();
    const opened = NativeProjectService.open(root, cas);
    try {
      const projects = [];
      for (const seed of [0, 3]) {
        const file = await makeSource(`source-${seed}`, 12, seed);
        const asset = await registerMedia(cas, file, { id: "A", mediaType: "video/quicktime" });
        projects.push(await opened.service.create({
          name: `P2-01 ${seed}`,
          snapshot: {
            format: "ave", schemaVersion: 1, fonts: [],
            assets: [{ id: asset.id, sha256: asset.sha256, videoTimeBase: asset.videoTimeBase, geometry: asset.geometry }],
            sequence: {
              id: "seq", size: [80, 46], fps: [25, 1], audioRate: 48000,
              tracks: [{
                id: "main", kind: "linked-av",
                clips: [{ id: "take", assetId: "A", sourcePts: [2, 10], frames: [0, 8] }],
              }],
            },
            constraints: [], annotations: [],
          },
        }));
      }
      const prepare = async (project: typeof projects[number]) => {
        const { digest } = await opened.service.requestExport({
          project: project.project.id, revision: project.head.id, format: "lossless",
        });
        return () => opened.service.approveExport({ project: project.project.id, digest, allow: true });
      };
      const sequential = [];
      for (const project of projects) sequential.push(await (await prepare(project))());
      const frameHash = async (path: string) => sha256Bytes(await decodedVideo(path));
      const reference = await Promise.all(sequential.map(file => frameHash(cas.pathFor(file!.blob))));
      expect(reference[0]).not.toBe(reference[1]);
      const approvals = await Promise.all(projects.map(prepare));
      const parallel = await Promise.all(approvals.map(approve => approve()));
      expect(await Promise.all(parallel.map(file => frameHash(cas.pathFor(file!.blob))))).toEqual(reference);
      expect(parallel.map(file => file?.qa.decodedFrames)).toEqual([8, 8]);
    } finally {
      opened.lease.release();
    }
  }, 300_000);

  it("P2-08 delivers the 125-frame baseline with sound and exact Latin subtitle boundaries", async () => {
    const cas = new ContentAddressedStore(join(root, "cas"));
    await cas.initialize();
    const assets = [];
    for (const [seed, id] of ["A", "B"].entries()) {
      const media = await registerMedia(cas, await makeSource(id, 100, seed, true), { id, mediaType: "video/quicktime" });
      assets.push({ id, sha256: media.sha256, videoTimeBase: [1, 25], audioRate: 48000, audioChannels: 1 });
    }
    const fontFile = new URL("../../../apps/web/assets/fonts/Inter-Regular.ttf", import.meta.url).pathname;
    const font = await cas.importFile(fontFile, "font/ttf");
    let opened = NativeProjectService.open(root, cas);
    try {
      const created = await opened.service.create({
        name: "基准 A",
        snapshot: {
          format: "ave", schemaVersion: 1, assets, fonts: [{ id: "font", sha256: font.sha256 }],
          sequence: {
            id: "seq", size: [WIDTH, HEIGHT], fps: [25, 1], audioRate: 48000,
            tracks: [{
              id: "main", kind: "linked-av", clips: [
                { id: "a", assetId: "A", sourcePts: [25, 75], frames: [0, 50] },
                { id: "b", assetId: "B", sourcePts: [10, 85], frames: [50, 125] },
              ],
            }, {
              id: "caption", kind: "caption", cues: [{
                id: "line", fontId: "font", frames: [45, 60], text: "Across the bridge",
              }],
            }],
          }, constraints: [], annotations: [],
        },
      });
      const edited = await opened.service.edit({
        project: created.project.id, baseRevision: created.head.id, expectedVersion: 1, requestId: "edit",
        operations: [{ op: "caption.move", cueId: "line", frames: [44, 61] }],
      });
      const undone = await opened.service.undo(created.project.id, edited.view.project.version);
      opened.lease.release();
      opened = NativeProjectService.open(root, cas);
      const deliver = async (format: "h264" | "lossless", burnCaptions: boolean, range?: [number, number]) => {
        const pending = await opened.service.requestExport({
          project: created.project.id, revision: undone.head.id, format, burnCaptions, ...(range ? { range } : {}),
        });
        const output = await opened.service.approveExport({ project: created.project.id, digest: pending.digest, allow: true });
        if (!output) throw new Error("expected an approved delivery");
        return output;
      };
      const plain = await decodedVideo(cas.pathFor((await deliver("lossless", false)).blob));
      const captioned = await decodedVideo(cas.pathFor((await deliver("lossless", true)).blob));
      const partial = await decodedVideo(cas.pathFor((await deliver("lossless", true, [47, 53])).blob));
      expect(plain).toHaveLength(125 * SIZE);
      expect(captioned).toHaveLength(125 * SIZE);
      for (let frame = 0; frame < 125; frame++) {
        const offset = frame * SIZE;
        expect(captioned[offset + 2]).toBe(frame < 50 ? frame + 25 : frame - 40);
        const differs = !plain.subarray(offset, offset + SIZE).equals(captioned.subarray(offset, offset + SIZE));
        expect(differs, `subtitle visibility at frame ${frame}`).toBe(frame >= 45 && frame < 60);
      }
      expect(partial.equals(captioned.subarray(47 * SIZE, 53 * SIZE))).toBe(true);
      const final = await deliver("h264", true);
      expect(final.qa).toMatchObject({ decodedFrames: 125, audio: true, video: true, duration: 5 });
    } finally {
      opened.lease.release();
    }
  }, 300_000);

  it("P2-05 refuses a real missing glyph instead of substituting another font", async () => {
    const fontFile = new URL("../../../apps/web/assets/fonts/Inter-Regular.ttf", import.meta.url).pathname;
    const { opened, created } = await captionFixture(fontFile, "过了桥就到了");
    try {
      const pending = await opened.service.requestExport({
        project: created.project.id, revision: created.head.id, format: "lossless", burnCaptions: true,
      });
      await expect(opened.service.approveExport({
        project: created.project.id, digest: pending.digest, allow: true,
      })).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    } finally {
      opened.lease.release();
    }
  }, 180_000);

  it.skipIf(!process.env.AVE_TEST_CJK_FONT)("P2-05 renders real CJK glyphs with the configured font", async () => {
    const { cas, opened, created } = await captionFixture(process.env.AVE_TEST_CJK_FONT!, "过了桥就到了");
    try {
      const deliver = async (burnCaptions: boolean) => {
        const pending = await opened.service.requestExport({
          project: created.project.id, revision: created.head.id, format: "lossless", burnCaptions,
        });
        const output = await opened.service.approveExport({
          project: created.project.id, digest: pending.digest, allow: true,
        });
        return decodedVideo(cas.pathFor(output!.blob));
      };
      const plain = await deliver(false);
      const captioned = await deliver(true);
      expect(plain).toHaveLength(2 * SIZE);
      expect(captioned).toHaveLength(2 * SIZE);
      expect(plain.equals(captioned)).toBe(false);
    } finally {
      opened.lease.release();
    }
  }, 180_000);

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
    restarted.lease.release();
    const reopened = NativeProjectService.open(root, cas);
    const decisions = await Promise.allSettled([true, true].map(allow => reopened.service.approveExport({
      project: created.project.id, digest: pending.digest, allow,
    })));
    const [success, replay] = decisions;
    expect(replay).toMatchObject({ status: "rejected", reason: { code: "APPROVAL_CONSUMED" } });
    if (success?.status !== "fulfilled") throw success?.reason;
    const delivered = success.value;
    expect(delivered).not.toBeNull();
    expect(delivered!.blob.sha256).toMatch(/^[a-f0-9]{64}$/);

    // 6. The independent decode already ran as part of the delivery.
    expect(delivered!.qa.decodedFrames).toBe(50);
    expect(delivered!.qa.video).toBe(true);
    expect(delivered!.qa.duration).toBeGreaterThan(0);

    reopened.lease.release();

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
