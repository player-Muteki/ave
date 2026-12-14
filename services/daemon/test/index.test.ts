import { join } from "node:path";
import { readFile, writeFile, unlink } from "node:fs/promises";
import { it, expect } from "vitest";
import { studio } from "./fixture.js";
import { testClip } from "./media-fixture.js";
import { binaries, run } from "../src/process.js";
import { decodeCheck } from "../src/delivery.js";
import { ContentAddressedStore } from "@ave/cas";

const ffmpeg = (...args: string[]) => run(binaries.ffmpeg, ["-nostdin", "-v", "error", ...args]);

it("pairs each tile with the exact source time without writing on the source pixels", async () => {
  const s = await studio();
  const file = join(s.root, "colors.mkv");
  await ffmpeg("-f", "lavfi", "-i", "color=red:s=64x48:r=4:d=1.25",
    "-vf", "drawbox=color=blue:t=fill:enable='eq(n,4)'", "-threads", "1", "-c:v", "ffv1", file);
  const empty = await s.createProject({ name: "拼图时间" });
  const p = await s.importFile(empty.id, empty.version, file, false);
  const sheet = await s.observe(p.id, p.revision, { kind: "frames", asset: p.assets[0].id, frames: [4, 3, 3] });
  expect(sheet.details).toMatchObject({ columns: 2, rows: 1, padding: 2, width: 64, height: 48,
    frames: [3, 4], timestamps: [0.75, 1], next: null });
  const image = join(s.root, "sheet.jpg");
  await writeFile(image, sheet.image!);
  const rgb = await ffmpeg("-i", image, "-pix_fmt", "rgb24", "-f", "rawvideo", "-");
  expect(rgb).toHaveLength(130 * 48 * 3);
  const channel = (x: number, component: number) => rgb[(12 * 130 + x) * 3 + component];
  expect(channel(32, 0)).toBeGreaterThan(240);
  expect(channel(32, 2)).toBeLessThan(15);
  expect(channel(98, 2)).toBeGreaterThan(240);
  expect(channel(98, 0)).toBeLessThan(15);
});

it("indexes a WebM with no frame count by decoded PTS, including a variable frame duration", async () => {
  const s = await studio();
  const file = join(s.root, "节拍.webm");
  await ffmpeg("-f", "lavfi", "-i", "testsrc2=s=160x90:r=25:d=0.4",
    "-vf", "setpts='PTS+if(gte(N,5),3,0)'", "-fps_mode", "passthrough", "-c:v", "libvpx",
    "-threads", "2", "-g", "5", file);
  const empty = await s.createProject({ name: "不等间隔" });
  const p = await s.importFile(empty.id, empty.version, file, false);
  await unlink(file);
  const asset = p.assets[0].id;
  expect(p.assets[0].info).toMatchObject({ frames: 10, timeBase: { num: 1, den: 1000 } });
  const sheet = await s.observe(p.id, p.revision, { kind: "frames", asset });
  expect(sheet.details.frames).toEqual([...Array(10).keys()]);
  expect(sheet.details.timestamps).toEqual([0, .04, .08, .12, .16, .32, .36, .4, .44, .48]);
  const request = { kind: "timing" as const, asset, range: { start: 4, end: 7 } };
  const first = await s.observe(p.id, p.revision, request);
  expect(first.details).toMatchObject({
    timeBase: { num: 1, den: 1000 }, frames: 10, next: null,
    entries: [
      { frame: 4, pts: 160, seconds: .16, keyframe: false },
      { frame: 5, pts: 320, seconds: .32, keyframe: true },
      { frame: 6, pts: 360, seconds: .36, keyframe: false },
    ],
  });
  await expect(s.observe(p.id, p.revision, { ...request, offset: 3 })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  await s.close();
  const again = await studio({ root: s.root });
  expect(await again.observe(p.id, p.revision, request)).toEqual(first);
});

it("keeps exact ticks for fractional rates and pages across the stored index boundary", async () => {
  const s = await studio();
  const empty = await s.createProject({ name: "长片" });
  const file = join(s.root, "long.mp4");
  await ffmpeg("-f", "lavfi", "-i", "testsrc2=s=64x48:r=24000/1001", "-frames:v", "1089",
    "-c:v", "libx264", "-threads", "2", "-preset", "ultrafast", file);
  const p = await s.importFile(empty.id, empty.version, file, false);
  const asset = p.assets[0].id;
  const sheet = await s.observe(p.id, p.revision, { kind: "frames", asset, frames: [4, 1088] });
  expect(sheet.details.timestamps).toEqual([4004 / 24000, 1088 * 1001 / 24000]);
  const query = { kind: "timing" as const, asset, range: { start: 1000, end: 1089 } };
  const page = await s.observe(p.id, p.revision, query);
  const entries = page.details.entries as { frame: number; pts: number }[];
  expect(entries[24]).toMatchObject({ frame: 1024, pts: 1024 * 1001 });
  expect(page.details.next).toBe(64);
  const last = await s.observe(p.id, p.revision, { ...query, offset: 64 });
  expect((last.details.entries as typeof entries).at(-1)).toMatchObject({ frame: 1088, pts: 1088 * 1001 });
  expect(last.details.next).toBeNull();
});

it("uses displayed portrait coordinates consistently for FilmCraft, observation and model input", async () => {
  let raster: Buffer | undefined;
  const s = await studio({ workers: [{
    id: "fixture", label: "旋转验证", scope: "local", revision: "1", tasks: ["segment"],
    async execute({ dir, width, height }) {
      raster = await readFile(join(dir, "source.rgb"));
      await writeFile(join(dir, "mask.gray"), Buffer.alloc(width * height, 255));
    },
  }] });
  const empty = await s.createProject({ name: "手机竖片" });
  const file = join(s.root, "portrait.mp4");
  await ffmpeg("-display_rotation:v:0", "90", "-i", await testClip(s.root), "-c", "copy", file);
  const p = await s.importFile(empty.id, empty.version, file);
  const asset = p.assets[0].id;
  expect(p.timeline).toMatchObject({ width: 180, height: 320 });
  expect(p.assets[0].info).toMatchObject({ width: 180, height: 320, rotation: 90 });
  const observed = await s.observe(p.id, p.revision, { kind: "frames", asset, frames: [0] });
  expect(observed.details).toMatchObject({ width: 180, height: 320 });
  const job = await s.processMedia(p.id, p.version, { task: "segment", asset, range: { start: 0, end: 1 },
    anchors: [{ frame: 0, points: [{ x: 120, y: 310, foreground: true }] }] });
  expect((await s.waitForJob(job.id)).status).toBe("succeeded");
  const overlay = await s.workers.inspect(p, { job: job.id });
  expect(overlay.details).toMatchObject({ frames: [0], width: 180, height: 320,
    mask: [{ pixels: 180 * 320, box: { x: 0, y: 0, width: 180, height: 320 } }] });
  const expected = await ffmpeg("-i", file, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-");
  expect(raster?.equals(expected)).toBe(true);
});

it("treats a still as one actual frame, independent of its duration on the timeline", async () => {
  const s = await studio();
  const file = join(s.root, "still.png");
  await ffmpeg("-f", "lavfi", "-i", "color=red:s=120x120", "-frames:v", "1", "-threads", "1", file);
  const p = await s.createProject({ name: "照片", fps: 24 });
  const a = await s.importFile(p.id, p.version, file);
  expect(a.assets[0].info.frames).toBe(1);
  expect(a.timeline.frames).toBeGreaterThan(1);
  const asset = a.assets[0].id;
  const image = await s.waitForJob((await s.proxy(a.id, a.version, asset)).id);
  expect(image).toMatchObject({ status: "succeeded", result: { blob: { mediaType: "image/jpeg" } } });
  const raw = await new ContentAddressedStore(join(s.root, "cas")).readBytes(image.result!.blob);
  expect(raw.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
  await expect(s.observe(p.id, a.revision, { kind: "frames", asset, frames: [1] }))
    .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
});

it("keeps sub-frame holds at their decoded source timestamps when compressing a phone proxy", async () => {
  const s = await studio();
  const file = join(s.root, "irregular.webm");
  await ffmpeg("-f", "lavfi", "-i", "testsrc2=s=160x90:r=25:d=0.4",
    "-vf", "settb=1/1000,setpts='PTS+if(gte(N,5),13,0)'", "-fps_mode", "passthrough",
    "-enc_time_base", "filter", "-c:v", "libvpx", "-threads", "1", file);
  const e = await s.createProject({ name: "手机对比" });
  const p = await s.importFile(e.id, e.version, file, false);
  const result = await s.waitForJob((await s.proxy(p.id, p.version, p.assets[0].id)).id);
  expect(result.status, result.error).toBe("succeeded");
  const proxy = new ContentAddressedStore(join(s.root, "cas")).pathFor(result.result!.blob);
  const pts = async (path: string) => JSON.parse((await run(binaries.ffprobe, ["-v", "error", "-show_frames",
    "-select_streams", "v:0", "-show_entries", "frame=pts_time", "-of", "json", path])).toString())
    .frames.map((f: { pts_time: string }) => Number(f.pts_time));
  const clock = await pts(file);
  expect(clock[5]).toBe(.213);
  expect(await pts(proxy)).toEqual(clock);
});

it.each([
  [3, 7, [0, 40, 200, 240, 280]],
  [2, 5, [0, 40, 80, 240]],
  [4, 5, [0, 160]],
  [7, 10, [0, 40, 80, 120]],
] as const)("retains variable presentation timing of frames [%i, %i), including the last hold", async (start, end, ticks) => {
  const s = await studio({ workers: [{
    id: "clock", label: "时间码", scope: "local", revision: "1", tasks: ["segment", "generate"],
    async execute({ dir, request, frames, width, height }) {
      if (request.task === "segment") {
        await writeFile(join(dir, "mask.gray"), Buffer.alloc(width * height * frames, 255));
      } else {
        await writeFile(join(dir, "candidate.rgb"), Buffer.alloc(width * height * frames * 3, 100));
      }
    },
  }] });
  const file = join(s.root, "vfr.webm");
  await ffmpeg("-f", "lavfi", "-i", "testsrc2=s=160x90:r=25:d=0.4",
    "-vf", "setpts='PTS+if(gte(N,5),3,0)'", "-fps_mode", "passthrough", "-c:v", "libvpx",
    "-threads", "2", file);
  const empty = await s.createProject({ name: "停帧校对" });
  const p = await s.importFile(empty.id, empty.version, file, false);
  const asset = p.assets[0].id, range = { start, end };
  const mask = await s.processMedia(p.id, p.version, { task: "segment", asset, range, subject: "全图" });
  expect((await s.waitForJob(mask.id)).status).toBe("succeeded");
  const gen = await s.processMedia(p.id, p.version, { task: "generate", asset, range, maskJob: mask.id, prompt: "灰卡" });
  const done = await s.waitForJob(gen.id);
  const duration = ticks.at(-1)! / 1000;
  expect(done, done.error).toMatchObject({ status: "succeeded", result: { qa: {
    decodedFrames: end - start, duration, timing: [{ start: 0, end: duration, maxDrift: 0 }],
  } } });
  const selected = Array.from({ length: end - start }, (_, i) => i + start);
  const originalPts = selected.map(frame => (frame + (frame >= 5 ? 3 : 0)) * 40);
  for (const job of [mask.id, gen.id]) {
    const evidence = await s.workers.inspect(p, { job });
    expect(evidence.details).toMatchObject({ frames: selected, pts: originalPts, timeBase: { num: 1, den: 1000 } });
  }
  const patch = await s.attachResult(p.id, p.version, gen.id);
  const added = patch.assets.at(-1)!;
  const timing = await s.observe(p.id, patch.revision, { kind: "timing", asset: added.id });
  expect(timing.details).toMatchObject({ timeBase: { num: 1, den: 1000 },
    entries: ticks.slice(0, -1).map((pts, i) => ({ pts, durationTicks: ticks[i + 1] - pts })),
  });
  const path = new ContentAddressedStore(join(s.root, "cas")).pathFor(added.source);
  const wrong = Array.from(ticks);
  wrong[1] += 1;
  await expect(decodeCheck(path, undefined, { frames: end - start, duration, audio: false,
    clock: { timescale: 1000, ticks: wrong },
  })).rejects.toMatchObject({ code: "QA_FAILED" });
});
