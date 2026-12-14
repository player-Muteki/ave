import { join } from "node:path";
import { expect, it } from "vitest";
import { decodeCheck } from "../src/delivery.js";
import { binaries, run } from "../src/process.js";
import { studio } from "./fixture.js";
import { testClip } from "./media-fixture.js";

it("checks every decoded audio stream even when the container and the video have the right length", async () => {
  const { root } = await studio();
  const source = await testClip(root);
  const expected = { frames: 48, duration: 2.002, audio: true };
  const good = join(root, "two.mov");
  await run(binaries.ffmpeg, ["-nostdin", "-v", "error", "-i", source, "-map", "0:v:0",
    "-map", "0:a:0", "-map", "0:a:0", "-c:v", "copy", "-c:a", "pcm_s16le", good]);
  for (let n = 0; n < 5; n++) {
    expect((await decodeCheck(good, undefined, expected)).timing).toMatchObject([
      { type: "video", frames: 48 }, { type: "audio", samples: 96000 }, { type: "audio", samples: 96000 },
    ]);
  }
  for (const [name, filter] of [
    ["short", "atrim=duration=0.5"],
    ["late", "atrim=start=0.25"],
    ["gap", "aselect='not(between(t,0.5,0.8))'"],
  ]) {
    const result = join(root, name + ".mov");
    await run(binaries.ffmpeg, ["-nostdin", "-v", "error", "-i", source, "-filter_complex",
      "[0:a]" + filter + "[filtered]", "-map", "0:v:0", "-map", "0:a:0", "-map", "[filtered]",
      "-c:v", "copy", "-c:a", "pcm_s16le", result]);
    await expect(decodeCheck(result, undefined, expected), name).rejects.toMatchObject({ code: "QA_FAILED" });
  }
});

it("measures real frame timestamps and sample counts and rejects drift at constant total frame count", async () => {
  const { root } = await studio();
  const source = await testClip(root);
  const expected = { frames: 48, duration: 2.002, audio: true };
  const checked = await decodeCheck(source, undefined, expected);
  expect(checked.timing).toMatchObject([
    { type: "video", frames: 48, start: 0, end: expect.closeTo(2.002, 5) },
    { type: "audio", samples: 96000, start: 0, end: 2 },
  ]);
  await expect(decodeCheck(source, undefined, { ...expected, format: "hevc" }))
    .rejects.toMatchObject({ code: "QA_FAILED" });
  await expect(decodeCheck(source, undefined, { ...expected, width: 640, height: 360 }))
    .rejects.toMatchObject({ code: "QA_FAILED" });
  const result = join(root, "drift.mp4");
  await run(binaries.ffmpeg, ["-nostdin", "-v", "error", "-i", source, "-vf",
    "settb=1/24000,setpts='PTS+if(between(N,12,24),490,0)'", "-enc_time_base:v", "filter",
    "-fps_mode", "passthrough", "-c:v", "libx264", "-threads", "2", "-c:a", "copy", result]);
  await expect(decodeCheck(result, undefined, expected)).rejects.toMatchObject({ code: "QA_FAILED" });
});

it("rejects missing video even when audio is clean, and accepts approved audio-only output", async () => {
  const { root } = await studio();
  const path = join(root, "mix.flac");
  await run(binaries.ffmpeg, ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=r=44100:d=1", path]);
  const report = await decodeCheck(path, undefined, { frames: 0, duration: 1, audio: true });
  expect(report.timing).toMatchObject([{ type: "audio", samples: 44100, start: 0, end: 1 }]);
  await expect(decodeCheck(path, undefined, { frames: 24, duration: 1, audio: true }))
    .rejects.toMatchObject({ code: "QA_FAILED" });
});

it("does not substitute a meter floor for loudness measurements of silence or very short audio", async () => {
  const { root } = await studio();
  for (const [name, signal] of [["silent", "anullsrc=r=48000:cl=mono:d=1"], ["short", "sine=r=48000:d=0.1"]]) {
    const file = join(root, name + ".wav");
    await run(binaries.ffmpeg, ["-nostdin", "-v", "error", "-f", "lavfi", "-i", signal, file]);
    const qa = await decodeCheck(file, undefined, { frames: 0, duration: name === "silent" ? 1 : .1, audio: true });
    expect(qa.loudness).toEqual({ integratedLufs: null, truePeakDbtp: name === "silent" ? null : expect.closeTo(-18.1, 1) });
  }
});

it("only delivers approved range exports after checking every supported film and audio format", async () => {
  const s = await studio();
  const input = await s.createProject({ name: "交付" });
  const p = await s.importFile(input.id, input.version, await testClip(s.root));
  for (const format of ["h264", "prores", "hevc", "wav", "flac"] as const) {
    const job = s.exportFilm(p.id, p.version, { format, loudnessLufs: -16, range: { start: 7, end: 36 } });
    expect(job.approval?.summary).toContain("7–35");
    expect(job.approval?.summary).toContain("-16 LUFS");
    s.approve(job.id, job.approval!.digest, true);
    const finished = await s.waitForJob(job.id);
    expect(finished.status, format + " " + (finished.error ?? "")).toBe("succeeded");
    expect(finished.result!.qa!.decodedFrames).toBe(["wav", "flac"].includes(format) ? 0 : 29);
    const timing = finished.result!.qa!.timing!;
    const target = format === "wav" ? "pcm_s16le" : format;
    expect(timing.map(t => t.codec)).toContain(target);
    if (format !== "flac" && format !== "wav") expect(finished.result!.qa).toMatchObject({ width: 320, height: 180 });
    expect(finished.result!.qa!.loudness).toMatchObject({
      targetLufs: -16, integratedLufs: expect.closeTo(-16, 0), truePeakDbtp: expect.closeTo(-15, 0),
    });
    const track = timing.find(t => t.type === "audio")!;
    expect(track.samples).toBeGreaterThan(56_000);
    expect(Math.abs(track.end - 29 * 1001 / 24000)).toBeLessThan(.025);
  }
}, 180_000);
