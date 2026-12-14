import { expect, it } from "vitest";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { binaries, run } from "../src/process.js";
import { sha256Bytes } from "@ave/cas";
import { studio } from "./fixture.js";
import { testClip } from "./media-fixture.js";

it("pins original bytes in CAS and places video + audio at the exact FilmCraft timebase", async () => {
  const s = await studio();
  const p = await s.createProject({ name: "样片" });
  const file = await testClip(s.root);
  const hash = sha256Bytes(await readFile(file));
  const a = await s.importFile(p.id, p.version, file);
  expect(sha256Bytes(await readFile(file))).toBe(hash);
  expect(a.assets[0]).toMatchObject({ name: "场景 A.mp4", source: { sha256: hash },
    info: { width: 320, height: 180, audio: true, frames: 48 } });
  expect(a.timeline).toMatchObject({ fps: { num: 24000, den: 1001 }, frames: 48 });
  expect(a.timeline.tracks.filter(t => t.clips.length)).toHaveLength(2);
  expect(JSON.stringify(a)).not.toContain(s.root);
  await unlink(file);
  const frame = await s.renderFrame(a.id, a.revision, 47);
  expect(frame.subarray(1, 4).toString()).toBe("PNG");
  await expect(s.renderFrame(a.id, a.revision, 48)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  const undo = await s.navigate(p.id, a.version, "undo");
  expect(undo.timeline.frames).toBe(0);
  expect(undo.assets).toHaveLength(0);
});

it("observes chosen source frames with decoded timestamps, audio and shot measurements", async () => {
  const s = await studio();
  const empty = await s.createProject({ name: "观察" });
  const p = await s.importFile(empty.id, empty.version, await testClip(s.root));
  const asset = p.assets[0].id;
  const frames = await s.observe(p.id, p.revision, { kind: "frames", asset, frames: [0, 7, 47] });
  expect(frames.image?.subarray(0, 2)).toEqual(Buffer.from([255, 216]));
  expect(frames.details).toMatchObject({ frames: [0, 7, 47], timestamps: [0, expect.closeTo(7007 / 24000, 5), expect.closeTo(47047 / 24000, 5)] });
  // JPEG color conversion tolerates a few levels. Every unused cell must
  // remain neutral instead of exposing uninitialized YUV image memory.
  const path = join(s.root, "frames.jpg");
  await writeFile(path, frames.image!);
  const blank = await run(binaries.ffmpeg, ["-nostdin", "-v", "error", "-i", path,
    "-vf", "crop=40:40:450:250", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
  expect(blank.length).toBe(40 * 40 * 3);
  expect(Math.max(...blank)).toBeLessThan(8);
  const sheet = await s.observe(p.id, p.revision, { kind: "frames", asset, range: { start: 10, end: 16 }, stride: 2 });
  expect(sheet.details.frames).toEqual([10, 12, 14]);
  const sound = await s.observe(p.id, p.revision, { kind: "audio", asset, start: 0, end: 1.5 });
  expect(sound.details).toMatchObject({ silence: [], sampleRate: 8000 });
  expect(sound.details.rmsDb).toBeCloseTo(-21, 0);
  expect(sound.details.loudness).toMatchObject({
    integratedLufs: expect.closeTo(-21.8, 0), truePeakDbtp: expect.closeTo(-18, 0),
  });
  expect((await s.observe(p.id, p.revision, { kind: "cuts", asset })).details.cuts).toEqual([]);
});
