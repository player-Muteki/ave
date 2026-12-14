import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { studio } from "./fixture.js";
import { checkPatch, testClip } from "./media-fixture.js";
import type { WorkerPlugin } from "../src/workers.js";

it("requires a turn-specific grant for external media, validates word timings and never starts a rejected worker", async () => {
  const execute = vi.fn<WorkerPlugin["execute"]>(async ({ dir }) => {
    const wav = await readFile(join(dir, "audio.wav"));
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    await writeFile(join(dir, "transcript.json"), JSON.stringify({
      language: "zh", words: [{ text: "开场", start: 0, end: 0.5, confidence: 0.8 }],
    }));
  });
  const asr: WorkerPlugin = {
    id: "studio.asr", label: "测试转写", scope: "cloud", destination: "test.invalid", revision: "a", tasks: ["transcribe"], execute,
  };
  const s = await studio({ workers: [asr] });
  const empty = await s.createProject({ name: "雨声" });
  const p = await s.importFile(empty.id, 1, await testClip(s.root));
  const request = { task: "transcribe" as const, asset: p.assets[0].id };
  expect(s.workers.catalog()[0]).toMatchObject({ id: asr.id, verified: false });
  const first = await s.processMedia(p.id, p.version, request);
  expect(first.status).toBe("waiting");
  expect(first.approval?.summary).toContain("test.invalid");
  expect(s.approve(first.id, first.approval!.digest, false).status).toBe("rejected");
  expect(execute).not.toHaveBeenCalled();
  const second = await s.processMedia(p.id, p.version, request);
  expect(() => s.approve(second.id, first.approval!.digest, true)).toThrow();
  s.approve(second.id, second.approval!.digest, true);
  expect(await s.waitForJob(second.id)).toMatchObject({ status: "succeeded" });
  expect(execute).toHaveBeenCalledOnce();
  expect((await s.workers.transcript(second.id)).words[0]).toMatchObject({ text: "开场", end: 0.5 });
  expect(s.workers.catalog()[0].verified).toBe(true);
  expect(() => s.processMedia(p.id, p.version, { ...request, task: "separate" })).toThrow(/配置/);
});

it("rejects impossible timestamps and prevents project publication on malformed output", async () => {
  const s = await studio({ workers: [{
    id: "invalid", label: "转写", scope: "local", revision: "b", tasks: ["transcribe"],
    async execute({ dir }) {
      await writeFile(join(dir, "transcript.json"), JSON.stringify({
        language: "en", words: [{ text: "bad", start: 3, end: 10, confidence: 0.9 }],
      }));
    },
  }] });
  const empty = await s.createProject({ name: "测试" });
  const p = await s.importFile(empty.id, 1, await testClip(s.root));
  const job = await s.processMedia(p.id, p.version, { task: "transcribe", asset: p.assets[0].id });
  const done = await s.waitForJob(job.id);
  expect(done.status).toBe("failed");
  expect(done.result).toBeUndefined();
  expect(s.project(p.id)).toEqual(p);
  expect(s.workers.catalog()[0].verified).toBe(false);
});

it("binds masks to the exact input interval and protects each unmasked pixel after lossless decode", async () => {
  let source: Buffer = Buffer.alloc(0);
  const s = await studio({ workers: [{
    id: "synthetic", label: "合成边界测试", scope: "local", revision: "1", tasks: ["segment", "generate"],
    async execute({ dir, frames, request, width, height }) {
      if (request.task === "segment") {
        const mask = Buffer.alloc(width * height * frames);
        for (let pixel = 0; pixel < mask.length; pixel += width) mask[pixel] = 255;
        await writeFile(join(dir, "mask.gray"), mask);
      } else {
        source = await readFile(join(dir, "source.rgb"));
        const inverted = source.map(v => 255 - v);
        await writeFile(join(dir, "candidate.rgb"), inverted);
        expect((await readFile(join(dir, "reference-0.rgb"))).length).toBe(width * height * 3);
      }
    },
  }] });
  const e = await s.createProject({ name: "边界" });
  const p = await s.importFile(e.id, 1, await testClip(s.root));
  const asset = p.assets[0].id;
  const range = { start: 11, end: 22 };
  const mask = await s.processMedia(p.id, p.version, { task: "segment", asset, range, subject: "最左列" });
  expect((await s.waitForJob(mask.id)).status).toBe("succeeded");
  const input = { task: "generate" as const, asset, range, maskJob: mask.id, prompt: "只修改选中部分",
    references: [{ frame: 14, asset }] };
  expect(() => s.processMedia(p.id, p.version, { ...input, range: { start: 3, end: 14 } })).toThrow(/掩码/);
  await expect(async () => s.processMedia(p.id, p.version, { ...input, references: [...input.references, ...input.references] }))
    .rejects.toThrow(/参考帧/);
  const gen = await s.processMedia(p.id, p.version, input);
  const done = await s.waitForJob(gen.id);
  expect(done, done.error).toMatchObject({ status: "succeeded", result: { qa: { decodedFrames: 11 },
    worker: { frames: 11, changedPixels: 11 * 180, protectedPixels: 11 * 180 * 319 } } });
  const decoded = await checkPatch(s, p, gen.id, range);
  const expected = Buffer.from(source);
  for (let i = 0; i < expected.length; i += 3 * 320)
    for (let k = 0; k < 3; k++) expected[i + k] = 255 - source[i + k];
  expect(decoded.equals(expected)).toBe(true);
});
