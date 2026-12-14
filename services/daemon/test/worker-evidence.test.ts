import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import { studio } from "./fixture.js";
import { localModel } from "./pi-fixture.js";
import { binaries, run } from "../src/process.js";

async function tracked(portrait = false) {
  const ask = { tool: "vision_gen", input: { task: "inspect", job: "", frames: [7, 9, 14] } };
  const write = { tool: "vision_gen", input: { task: "segment", asset: "", range: { start: 4, end: 6 }, subject: "物体" } };
  const { options, requests } = await localModel([ask, write, "第九帧被遮挡。"]);
  let runs = 0;
  const s = await studio({ models: options, workers: [{
    id: "motion", label: "移动方块", scope: "local", revision: "1", tasks: ["segment", "generate"],
    async execute({ dir, request, frames, width, height }) {
      runs++;
      const bytes = width * height * frames;
      if (request.task === "segment") {
        const mask = Buffer.alloc(bytes);
        for (let n = 0; n < frames; n++) {
          if (n === 2) continue;
          for (let y = 24; y < 64; y++) {
            const start = (n * height + y) * width + 16 * n;
            mask.fill(255, start, start + 24);
          }
        }
        await writeFile(join(dir, "mask.gray"), mask);
      } else await writeFile(join(dir, "candidate.rgb"), Buffer.alloc(bytes * 3, 210));
    },
  }] });
  const file = join(s.root, "moving.mp4");
  await run(binaries.ffmpeg, ["-v", "error", "-f", "lavfi", "-i", `color=black:s=${portrait ? "320x1280" : "160x96"}:r=12:d=2`,
    "-c:v", "libx264", "-threads", "1", file]);
  const empty = await s.createProject({ name: "遮挡" });
  const p = await s.importFile(empty.id, empty.version, file);
  const asset = p.assets[0].id, range = { start: 7, end: 15 };
  const anchors = portrait ? [{ frame: 14, points: [{ x: 124, y: 40, foreground: true }] }] : undefined;
  const mask = await s.waitForJob((await s.processMedia(p.id, p.version, { task: "segment", asset, range, subject: "方块", anchors })).id);
  expect(mask, mask.error).toMatchObject({ status: "succeeded" });
  ask.input.job = mask.id;
  write.input.asset = asset;
  return { s, p, asset, range, mask, ask, requests, runs: () => runs };
}

async function decode(root: string, name: string, image: Buffer) {
  const file = join(root, name + ".jpg");
  await writeFile(file, image);
  return run(binaries.ffmpeg, ["-v", "error", "-i", file, "-threads", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
}

it("fits a portrait tracking thumbnail inside 960 pixels and reads the requested nonzero anchor", async () => {
  const { s, mask, runs } = await tracked(true);
  const image = await s.workers.thumbnail(mask);
  const rgb = await decode(s.root, "portrait", image!);
  expect(rgb.length).toBe(240 * 960 * 3);
  const green = (x: number) => rgb[(30 * 240 + x) * 3 + 1];
  expect(green(93)).toBeGreaterThan(80);
  expect(green(9)).toBeLessThan(10);
  expect(runs()).toBe(1);
});

it("overlays the tracked mask at selected absolute frames and flags occlusions without rerunning inference", async () => {
  const { s, p, mask, ask, requests, runs } = await tracked();
  const sheet = await s.workers.inspect(p, { job: ask.input.job, frames: ask.input.frames });
  expect(sheet.details).toMatchObject({ frames: [7, 9, 14], columns: 2, rows: 2, width: 160, height: 96,
    mask: [
      { frame: 7, pixels: 960, box: { x: 0, y: 24, width: 24, height: 40 } },
      { frame: 9, pixels: 0, box: null },
      { frame: 14, pixels: 960, box: { x: 112, y: 24, width: 24, height: 40 } },
    ] });
  const rgb = await decode(s.root, "overlay", sheet.images[0]);
  const green = (x: number, y: number) => rgb[(y * 322 + x) * 3 + 1];
  expect(green(12, 40)).toBeGreaterThan(80);
  expect(green(162 + 44, 40)).toBeLessThan(10);
  expect(green(12, 98 + 40)).toBeLessThan(10);
  expect(green(124, 98 + 40)).toBeGreaterThan(80);
  const turn = s.ask(p.id, p.version, { mode: "plan", text: "查看之前的跟踪结果" });
  expect((await s.waitForTurn(turn.id)).status).toBe("succeeded");
  expect(JSON.stringify(requests[1].messages)).toContain("image_url");
  expect(JSON.stringify(requests[2].messages)).toContain("只出方案");
  expect(s.conversation(p.id, p.activeBranch).messages).toContainEqual(expect.objectContaining({
    kind: "tool", tool: "vision_gen", frames: [7, 9, 14], status: "succeeded",
  }));
  const next = await s.workers.inspect(p, { job: mask.id, offset: 3, width: 2048 });
  expect(next.details).toMatchObject({ frames: [10], next: 4 });
  expect(runs()).toBe(1);
  expect(s.project(p.id).version).toBe(p.version);
});

it("compares the protected lossless patch with original frames before attaching any result", async () => {
  const { s, p, mask, asset, range, runs } = await tracked();
  const work = await s.processMedia(p.id, p.version, { task: "generate", asset, range, maskJob: mask.id, prompt: "方块增亮" });
  expect(await s.waitForJob(work.id)).toMatchObject({ status: "succeeded" });
  const sheets = await s.workers.inspect(p, { job: work.id, range: { start: 8, end: 15 }, stride: 3 });
  expect(sheets.details).toMatchObject({ frames: [8, 11, 14], timestamps: [expect.closeTo(8/12, 5), expect.closeTo(11/12, 5), expect.closeTo(14/12, 5)] });
  expect(sheets.images).toHaveLength(2);
  const [source, changed] = sheets.images;
  const i = (40 * 322 + 24) * 3;
  expect((await decode(s.root, "before", source))[i]).toBeLessThan(10);
  expect((await decode(s.root, "after", changed))[i]).toBeGreaterThan(190);
  expect(s.project(p.id).assets).toHaveLength(1);
  expect(runs()).toBe(2);
});

it("rejects requests beyond a worker's interval, unrelated projects and corrupted masks", async () => {
  const { s, p, mask } = await tracked();
  await expect(s.workers.inspect(p, { job: mask.id, frames: [6] })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  await expect(s.workers.inspect(p, { job: mask.id, range: { start: 7, end: 16 } })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  const other = await s.createProject({ name: "其他" });
  await expect(s.workers.inspect(other, { job: mask.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
  const file = new ContentAddressedStore(join(s.root, "cas")).pathFor(mask.result!.blob);
  await chmod(file, 0o600);
  await writeFile(file, "damaged");
  await chmod(file, 0o400);
  await expect(s.workers.inspect(p, { job: mask.id })).rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
});
