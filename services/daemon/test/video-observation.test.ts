import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ContentAddressedStore } from "@ave/cas";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { SourceAsset, VideoObservationRequest } from "@ave/contracts";
import { FfmpegBackend } from "../src/backends/ffmpeg-backend.js";
import { observeVideo } from "../src/video-observation.js";

const exec = promisify(execFile);
const ffmpeg = process.env.AVE_FFMPEG ?? "ffmpeg";
const ffprobe = process.env.AVE_FFPROBE ?? "ffprobe";
let directory: string;
let asset: SourceAsset;
let cas: ContentAddressedStore;
let streamUid: string;
const time = (num: number, den = 1) => ({ num: String(num), den: String(den) });

beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "ave-observation-test-"));
  cas = new ContentAddressedStore(path.join(directory, "cas"));
  await cas.initialize();
  const source = path.join(directory, "two-streams.mkv");
  // The first stream is green throughout. The requested second stream has a missing
  // frame at 0.5 s, changes from red to blue at 1 s, and starts at container PTS 3 s.
  await exec(ffmpeg, [
    "-v", "error", "-f", "lavfi", "-i", "color=green:s=64x48:r=4:d=2",
    "-f", "lavfi", "-i", "color=red:s=64x48:r=4:d=1",
    "-f", "lavfi", "-i", "color=blue:s=64x48:r=4:d=1",
    "-filter_complex", "[1:v][2:v]concat=n=2:v=1:a=0,select='not(eq(n,2))'[target]",
    "-map", "0:v", "-map", "[target]", "-c:v", "ffv1", "-vsync", "vfr", "-output_ts_offset", "3", source,
  ]);
  const originalBlob = await cas.importFile(source, "video/x-matroska");
  ({ asset } = await new FfmpegBackend({ ffmpeg, ffprobe }).probeAndIndex({
    assetId: "observation-source", displayName: "test.mkv", originalBlob, cas,
  }));
  streamUid = asset.streams.find(s => s.streamIndex === 1)!.streamUid;
});
afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

function observe(observation: VideoObservationRequest, binding = "run-a") {
  return observeVideo({ cas, ffmpeg, asset, observation, binding });
}

it("maps a real overview and local page of pixels to the selected stream's display times", async () => {
  const overview = await observe({ mode: "overview", streamUid, maxFrames: 4 });
  expect(overview.manifest.frames.map(f => f.sourceTime)).toEqual([time(1, 4), time(3, 4), time(5, 4), time(7, 4)]);
  expect(overview.manifest.frames.map(f => f.frame)).toEqual([1, 2, 4, 6]);
  expect(overview.manifest.frames.map(f => f.tile)).toEqual([1, 2, 3, 4]);
  expect(overview.manifest.emptyBins).toEqual([]);
  const sourceRange = { start: time(3, 4), duration: time(1) };
  const request = { mode: "inspect" as const, streamUid, sourceRange, maxFrames: 2 };
  const first = await observe(request);
  expect(first.manifest.frames.map(f => f.sourceTime)).toEqual([time(3, 4), time(1)]);
  expect(first.manifest.frames.map(f => f.pts)).toEqual(["3750", "4000"]);
  expect(first.manifest.columns).toBe(2);
  expect(first.image!.length).toBeLessThan(1024 * 1024);
  const file = path.join(directory, "captured.jpg");
  await writeFile(file, first.image!);
  const { stdout } = await exec(ffmpeg, ["-v", "error", "-i", file, "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], { encoding: "buffer" });
  // First row, well inside each tile (away from JPEG boundaries).
  expect(stdout[32 * 3]).toBeGreaterThan(230);
  expect(stdout[32 * 3 + 2]).toBeLessThan(20);
  expect(stdout[98 * 3]).toBeLessThan(20);
  expect(stdout[98 * 3 + 2]).toBeGreaterThan(230);

  const cursor = first.manifest.nextCursor;
  expect(cursor).toBeTruthy();
  const second = await observe({ ...request, cursor });
  expect(second.manifest.frames.map(f => f.sourceTime)).toEqual([time(5, 4), time(3, 2)]);
  expect(second.manifest.nextCursor).toBeUndefined();
  await expect(observe({ ...request, cursor }, "another-run")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  await expect(observe({ ...request, cursor, sourceRange: { start: time(0), duration: time(1) } }))
    .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
});

it("distinguishes empty VFR bins and rejects frames outside the permitted range before decode", async () => {
  const sourceRange = { start: time(1, 2), duration: time(1, 4) };
  const request = { streamUid, mode: "overview" as const, sourceRange, maxFrames: 3 };
  const empty = await observe(request);
  expect(empty.manifest.frames).toEqual([]);
  expect(empty.manifest.emptyBins).toEqual([1, 2, 3]);
  expect(empty.image).toBeUndefined();
  await expect(observeVideo({
    cas, ffmpeg, asset, observation: request, binding: "run",
    allowedRange: { start: time(5, 8), duration: time(1) },
  })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
});

it("retains an indexed FFmpeg sheet when the optional Python runtime is absent", async () => {
  vi.stubEnv("AVE_MEDIA_DIR", path.join(directory, "missing-runtime"));
  try {
    const sheet = await observe({ mode: "overview", streamUid, maxFrames: 2 });
    expect(sheet.manifest).toMatchObject({ labelsPrinted: false, columns: 2, rows: 1 });
    expect(sheet.manifest.frames.map(f => f.tile)).toEqual([1, 2]);
    expect(sheet.image?.readUInt16BE(0)).toBe(0xffd8);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("preserves display aspect for anamorphic source frames within the preview size limit", async () => {
  const source = path.join(directory, "anamorphic.mkv");
  await exec(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=480x360:r=2:d=1",
    "-vf", "setsar=2/1", "-c:v", "ffv1", source]);
  const { asset: anamorphic } = await new FfmpegBackend({ ffmpeg, ffprobe }).probeAndIndex({
    assetId: "anamorphic", displayName: "anamorphic.mkv",
    originalBlob: await cas.importFile(source, "video/x-matroska"), cas,
  });
  const stream = anamorphic.streams.find(s => s.kind === "video")!;
  expect(stream.sampleAspectRatio).toBe("2:1");
  const sheet = await observeVideo({ cas, ffmpeg, asset: anamorphic, binding: "run",
    observation: { mode: "overview", streamUid: stream.streamUid, maxFrames: 1 } });
  const imageFile = path.join(directory, "anamorphic.jpg");
  await writeFile(imageFile, sheet.image!);
  const { stdout } = await exec(ffprobe, ["-v", "error", "-select_streams", "v:0",
    "-show_entries", "stream=width,height,sample_aspect_ratio", "-of", "json", imageFile]);
  // 480x360 at 2:1 SAR displays at 8:3. The single-frame cap is 640 px.
  expect(JSON.parse(stdout).streams[0]).toMatchObject({ width: 640, height: 240, sample_aspect_ratio: "1:1" });
});
