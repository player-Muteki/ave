import { expect, it } from "vitest";
import { join } from "node:path";
import { binaries, run } from "../src/process.js";
import { AnalysisLog, AudioAnalysis } from "../src/observation-stream.js";
import { studio } from "./fixture.js";

it("preserves samples and log records when pipes split through a float or a line", () => {
  const pcm = Buffer.alloc(8000 * 4);
  for (let i = 0; i < 8000; i++) pcm.writeFloatLE(i % 1000 < 150 ? 0.4 : 0.01, i * 4);
  const reference = new AudioAnalysis(13, 0);
  reference.accept(pcm);
  const chunked = new AudioAnalysis(13, 0);
  for (let start = 0; start < pcm.length; start += 77) chunked.accept(pcm.subarray(start, start + 77));
  expect(chunked.finish()).toEqual(reference.finish());
  chunked.accept(Buffer.alloc(1));
  expect(() => chunked.finish()).toThrow(/采样不完整/);
  const invalid = Buffer.alloc(4);
  invalid.writeFloatLE(NaN);
  expect(() => reference.accept(invalid)).toThrow(/采样值无效/);
  const lines: string[] = [];
  const log = new AnalysisLog(line => lines.push(line));
  log.accept("silence_st");
  log.accept("art: 144\r");
  log.accept("\nsilence_end: 145.2");
  log.finish();
  expect(lines).toEqual(["silence_start: 144", "silence_end: 145.2"]);
});

it("measures beyond ten minutes, paging repeated onsets and silence without buffering the decoded stream", async () => {
  const s = await studio();
  const p = await s.createProject({ name: "整轨节拍" });
  const path = join(s.root, "pulse.wav");
  // The resulting float stream exceeds the subprocess capture limit.
  await run(binaries.ffmpeg, ["-v", "error", "-nostdin", "-f", "lavfi", "-i",
    "aevalsrc='if(lt(mod(t,0.5),0.06),0.4*sin(880*PI*t),0)':s=8000:d=1060", "-c:a", "pcm_s16le", path]);
  const a = await s.importFile(p.id, p.version, path, false);
  const query = { kind: "audio" as const, asset: a.assets[0].id };
  const { details } = await s.observe(p.id, a.revision, query);
  expect(details).toMatchObject({ start: 0, end: 1060, estimatedBpm: 120, next: 128, sampleRate: 8000 });
  expect(details.loudness).toMatchObject({ integratedLufs: expect.any(Number), truePeakDbtp: expect.any(Number) });
  expect(details.onsets).toHaveLength(128);
  expect(details.silence).toHaveLength(128);
  expect(details.onsetCount).toBe(2119);
  expect(details.silenceCount).toBe(2120);
  const { details: tail } = await s.observe(p.id, a.revision, { ...query, offset: 2118 });
  expect(tail.next).toBeNull();
  expect(tail.onsets).toEqual([1059.5]);
  expect(tail.silence).toHaveLength(2);
  expect(tail.loudness).toEqual(details.loudness);
  const { details: short } = await s.observe(p.id, a.revision, { ...query, start: 1059, end: 1060 });
  expect(short.onsets).toEqual([1059.5]);
  expect(short.silence).toHaveLength(2);
  expect(short.next).toBeNull();
}, 60000);

it("keeps cut observations ordered and complete over multiple pages", async () => {
  const s = await studio();
  const p = await s.createProject({ name: "密集切点" });
  const path = join(s.root, "cuts.mov");
  await run(binaries.ffmpeg, ["-v", "error", "-nostdin", "-f", "lavfi", "-i", "color=s=64x48:r=24",
    "-filter_threads", "1", "-vf", "geq=lum='if(lt(mod(N,4),2),16,235)':cb=128:cr=128", "-frames:v", "300",
    "-c:v", "libx264", "-threads", "1", path]);
  const a = await s.importFile(p.id, p.version, path, false);
  const query = { kind: "cuts" as const, asset: a.assets[0].id };
  const { details } = await s.observe(p.id, a.revision, query);
  expect(details).toMatchObject({ total: 149, next: 128, truncated: false });
  expect(details.cuts).toHaveLength(128);
  const { details: tail } = await s.observe(p.id, a.revision, { ...query, offset: 128 });
  expect(tail).toMatchObject({ total: 149, next: null });
  expect(tail.cuts).toHaveLength(21);
  const rows = [details.cuts, tail.cuts].flat() as { seconds: number }[];
  for (const [i, cut] of rows.entries()) expect(cut.seconds).toBeCloseTo((i + 1) / 12, 4);
});
