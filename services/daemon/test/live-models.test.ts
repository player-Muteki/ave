import { randomBytes } from "node:crypto";
import { basename, join } from "node:path";
import { readFile } from "node:fs/promises";
import { WebSocket } from "ws";
import { it, expect, onTestFinished } from "vitest";
import { pair, stageUpload, type Socket } from "@ave/client-sdk";
import { localWorkers } from "../src/local-workers.js";
import { listen } from "../src/network.js";
import { binaries, run } from "../src/process.js";
import { studio } from "./fixture.js";
import { checkPatch, testClip } from "./media-fixture.js";

const spoken = process.env.AVE_TEST_VOICE;
it.runIf(spoken && process.env.AVE_ASR_MODEL)("transcribes real words from both a project asset and an ephemeral mobile dictation", async () => {
  const s = await studio({ workers: localWorkers() });
  const original = await s.createProject({ name: "语音批注" });
  const p = await s.importFile(original.id, 1, spoken!, false);
  const queued = await s.processMedia(p.id, p.version, { task: "transcribe", asset: p.assets[0].id });
  const job = await s.waitForJob(queued.id);
  expect(job, job.error).toMatchObject({ status: "succeeded" });
  const data = await s.workers.transcript(job.id);
  expect(data.words.map(w => w.text).join("").trim()).toMatch(/first two seconds/i);
  const server = await listen(s);
  onTestFinished(() => server.close());
  const client = await pair(server.invite("operator"), "录音", {
    random: n => randomBytes(n), socket: url => new WebSocket(url) as unknown as Socket,
  });
  const bytes = await readFile(spoken!);
  const receipt = await stageUpload(client, { project: p.id, version: p.version }, {
    name: basename(spoken!), bytes: bytes.length, read: async (start, n) => bytes.subarray(start, start + n),
  });
  const words = await client.call("voice.transcribe", receipt);
  expect(words.words).toEqual(data.words);
  expect(s.project(p.id)).toEqual(p);
  await expect(client.call("voice.transcribe", receipt)).rejects.toMatchObject({ code: "NOT_FOUND" });
}, 240_000);

it.runIf(spoken && process.env.AVE_ASR_MODEL)("transcribes real words across silence and a processing boundary", async () => {
  const s = await studio({ workers: localWorkers() });
  const path = join(s.root, "timecode.wav");
  await run(binaries.ffmpeg, ["-nostdin", "-v", "error", "-i", spoken!, "-filter_complex",
    "[0:a]aresample=16000,asplit=3[a][b][c];[b]adelay=60000:all=1[b1];[c]adelay=118000:all=1[c1];" +
    "[a][b1][c1]amix=inputs=3:normalize=0[out]", "-map", "[out]", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", path]);
  const first = await s.createProject({ name: "长语音" });
  const p = await s.importFile(first.id, 1, path, false);
  const queued = await s.processMedia(p.id, p.version, { task: "transcribe", asset: p.assets[0].id, language: "en" });
  const job = await s.waitForJob(queued.id);
  expect(job, job.error).toMatchObject({ status: "succeeded" });
  const { words } = await s.workers.transcript(job.id);
  for (const at of [0, 60, 118]) {
    const sentence = words.filter(w => w.start >= at - 0.5 && w.start < at + 5);
    expect(sentence.map(w => w.text).join("").match(/first two seconds/gi)).toHaveLength(1);
  }
  expect(words.some(w => (w.start > 5 && w.start < 59.5) || (w.start > 65 && w.start < 117.5))).toBe(false);
  expect(words.at(-1)?.end).toBeGreaterThan(121);
}, 240_000);

it.runIf(spoken && process.env.AVE_DEMUCS_MODEL)("separates a vocal stem with real HDemucs and independently decodes it", async () => {
  const s = await studio({ workers: localWorkers() });
  const original = await s.createProject({ name: "人声" });
  const p = await s.importFile(original.id, 1, spoken!, false);
  const queued = await s.processMedia(p.id, p.version, { task: "separate", stem: "vocals", asset: p.assets[0].id });
  const job = await s.waitForJob(queued.id);
  expect(job, job.error).toMatchObject({ status: "succeeded", result: {
    qa: { audio: true, video: false }, blob: { mediaType: "audio/wav" },
  } });
  expect(job.result?.blob.sha256).not.toBe(p.assets[0].source.sha256);
}, 300_000);

it.runIf(process.env.AVE_SAM2_WEIGHTS)("tracks a nonzero frame interval on CUDA with a real SAM 2.1 checkpoint", async () => {
  const s = await studio({ workers: localWorkers() });
  const original = await s.createProject({ name: "分割" });
  const p = await s.importFile(original.id, 1, await testClip(s.root));
  const job = await s.processMedia(p.id, p.version, {
    task: "segment", asset: p.assets[0].id, range: { start: 5, end: 12 },
    anchors: [{ frame: 7, points: [{ x: 55, y: 105, foreground: true }, { x: 203, y: 116, foreground: false }] }],
  });
  const done = await s.waitForJob(job.id);
  expect(done, done.error).toMatchObject({ status: "succeeded", result: { worker: { frames: 7 }, blob: { bytes: "403200" } } });
  expect(done.result?.worker?.thumbnail?.mediaType).toBe("image/jpeg");
  expect(s.workers.catalog().find(w => w.id === "sam2")?.verified).toBe(true);
}, 300_000);

it.runIf(process.env.AVE_VACE_MODEL && process.env.AVE_SAM2_WEIGHTS)(
  "passes an actual tracked mask into VACE and checks the decoded lossless protected pixels", async () => {
    const s = await studio({ workers: localWorkers() });
    const empty = await s.createProject({ name: "真实掩码与生成" });
    const source = await s.importFile(empty.id, empty.version, await testClip(s.root));
    const frames = process.env.AVE_TEST_LONG_SHOT === "1" ? 23 : 7;
    const asset = source.assets[0].id, range = { start: 5, end: 5 + frames };
    const segmentation = await s.processMedia(source.id, source.version, {
      task: "segment", asset, range,
      anchors: [{ frame: 7, points: [{ x: 55, y: 105, foreground: true }, { x: 203, y: 116, foreground: false }] }],
    });
    const mask = await s.waitForJob(segmentation.id);
    expect(mask, mask.error).toMatchObject({ status: "succeeded", result: { worker: { frames } } });
    const seen: string[] = [];
    const off = s.subscribe(event => { if (event.kind === "job") seen.push(event.summary); });
    const generated = await s.processMedia(source.id, source.version, {
      task: "generate", worker: "vace", asset, range, maskJob: mask.id, seed: 410,
      prompt: "A bright orange patch with a smooth surface on a colorful test chart. Stable static lighting.",
    });
    const done = await s.waitForJob(generated.id);
    off();
    expect(done, done.error).toMatchObject({ status: "succeeded", result: {
      qa: { video: true, decodedFrames: frames }, worker: { frames, inferredFrames: frames }, blob: { mediaType: "video/quicktime" },
    } });
    const windows = seen.filter(line => line.includes("扩散 20/20"));
    expect(windows.length).toBeGreaterThan(0);
    expect(seen.filter(line => line.includes("扩散 "))).toHaveLength(windows.length * 20);
    console.info("VACE completed windows", windows);
    const { protectedPixels, changedPixels } = done.result!.worker!;
    expect(protectedPixels).toBeGreaterThan(0);
    expect(changedPixels).toBeGreaterThan(0);
    expect(changedPixels! + protectedPixels!).toBeLessThanOrEqual(320 * 180 * frames);
    expect(s.workers.catalog().find(w => w.id === "vace")?.verified).toBe(true);
    expect(s.project(source.id)).toEqual(source);
    await checkPatch(s, source, generated.id, range);
    console.info("VACE protected pixels", protectedPixels, "changed pixels", changedPixels);
  }, 1800_000,
);
