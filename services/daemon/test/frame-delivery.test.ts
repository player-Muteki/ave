import { join } from "node:path";
import { expect, it } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import { ExportOptionsSchema, approvedDelivery } from "@ave/contracts";
import { qualityDetails } from "@ave/client-sdk";
import { binaries, run } from "../src/process.js";
import { studio } from "./fixture.js";

it("requires a single explicit program frame, without unrelated media settings or host file paths", () => {
  const png = { format: "png", frame: 3, depth: 8 };
  expect(ExportOptionsSchema.parse(png)).toEqual(png);
  for (const wrong of [
    { format: "png" }, { ...png, frame: -1 }, { ...png, depth: 12 }, { ...png, format: "h264" },
    { ...png, path: "/tmp/shot.png" }, { ...png, range: { start: 0, end: 1 } }, { ...png, burnCaptions: false },
    { ...png, captionSidecar: "srt" }, { ...png, loudnessLufs: -16 }, { ...png, quality: 0 },
  ]) expect(ExportOptionsSchema.safeParse(wrong).success).toBe(false);
});

it("exports the exact adjacent program frames across a fractional-rate cut after approval", async () => {
  const s = await studio();
  const cas = new ContentAddressedStore(join(s.root, "cas"));
  const p = await s.createProject({ name: "定格帧" });
  const source = join(s.root, "cut.mp4");
  await run(binaries.ffmpeg, ["-v", "error", "-nostdin", "-f", "lavfi", "-i", "color=black:s=320x180:r=24000/1001",
    "-filter_threads", "1", "-vf", "drawbox=w=iw:h=ih:color=white:t=fill:enable='gte(n,24)'",
    "-frames:v", "48", "-c:v", "libx264", "-threads", "1", source]);
  const project = await s.importFile(p.id, p.version, source);
  const { id, version } = project;
  expect(project.timeline.fps).toEqual({ num: 24000, den: 1001 });
  expect(() => s.exportFilm(id, version, { format: "png", frame: 48 })).toThrow(/帧/);
  for (const [frame, depth] of [[23, 8], [24, 16]] as const) {
    const job = s.exportFilm(id, version, { format: "png", frame, depth: depth === 16 ? undefined : depth });
    expect(job.status).toBe("waiting");
    expect(job.approval?.summary).toContain("第 " + frame + " 帧");
    expect(job.approval?.summary).toContain(depth + " 位");
    expect(() => approvedDelivery(job)).toThrow();
    s.approve(job.id, job.approval!.digest, true);
    const done = await s.waitForJob(job.id);
    expect(done.status, done.error).toBe("succeeded");
    const blob = approvedDelivery(done);
    expect(blob.mediaType).toBe("image/png");
    const qa = done.result!.qa!;
    expect(qa).toMatchObject({ width: 320, height: 180, decodedFrames: 1, audio: false, duration: 0, still: { frame, depth } });
    expect(qualityDetails(qa).summary).toContain("第 " + frame + " 帧");
    expect(qualityDetails(qa).summary).not.toContain("秒");
    expect((await cas.readBytes(blob))[24]).toBe(depth);
    const gray = await run(binaries.ffmpeg, ["-v", "error", "-threads", "1", "-i", cas.pathFor(blob),
      "-filter_threads", "1", "-pix_fmt", "gray", "-threads", "1", "-f", "rawvideo", "-"]);
    expect(gray.length).toBe(320 * 180);
    expect(gray.every(pixel => frame === 23 ? pixel < 5 : pixel > 250)).toBe(true);
  }
  expect(s.project(id).revision).toBe(project.revision);
});
