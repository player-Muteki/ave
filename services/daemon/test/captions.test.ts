import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { ContentAddressedStore, sha256Bytes } from "@ave/cas";
import type { Job } from "@ave/contracts";
import { studio } from "./fixture.js";
import { testClip } from "./media-fixture.js";
import { binaries, run } from "../src/process.js";

const width = 640, height = 360;

const srt = "1\n00:00:00,125 --> 00:00:00,500\n第一句\n\n2\n00:00:01,000 --> 00:00:01,750\n第二句\n";
const vtt = "WEBVTT\n\n00:00:00.250 --> 00:00:01.500\nA second language.\n";

it("imports an uploaded SRT into one undoable caption track and replays the exact receipt", async () => {
  const s = await studio();
  const project = await s.createProject({ name: "字幕上传" });
  const p = await s.importFile(project.id, project.version, await testClip(s.root));
  const src = join(s.root, "对白.SRT");
  await writeFile(src, "\ufeff" + srt);
  await expect(s.importFile(p.id, p.version, src, false)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  expect(s.project(p.id).version).toBe(p.version);
  const captioned = await s.importFile(p.id, p.version, src);
  expect(captioned.assets).toEqual(p.assets);
  expect(captioned.captionCount).toBe(2);
  expect(captioned.changes).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "第一句", start: 3, end: 12 }),
    expect.objectContaining({ name: "第二句", start: 24, end: 42 }),
  ]));
  expect(await readFile(src, "utf8")).toBe("\ufeff" + srt);
  const undone = await s.navigate(p.id, captioned.version, "undo");
  expect(undone.revision).toBe(p.revision);
  const data = Buffer.from(vtt);
  const { upload } = await s.transfers.begin("desk", { project: p.id, version: undone.version,
    place: true, name: "对白.vtt", bytes: data.length });
  const receipt = { upload, sha256: sha256Bytes(data) };
  await s.transfers.chunk("desk", { ...receipt, offset: 0 }, data);
  const after = await s.transfers.finish("desk", receipt);
  expect(after.captionCount).toBe(1);
  expect(after.version).toBe(undone.version + 1);
  expect(await s.transfers.finish("desk", receipt)).toEqual(after);
});

it("isolates subtitle input from host files and commits inline subtitles with the rest of the batch", async () => {
  const s = await studio();
  const project = await s.createProject({ name: "导入字幕" });
  const p = await s.importFile(project.id, project.version, await testClip(s.root));
  const script = { id: "script.importText", params: { name: "旁白", text: "第一句\n第二句" } };
  const command = { id: "captions.import", params: { format: "srt", name: "旁白", language: "zh", text: srt } };
  const commands = await s.commands();
  for (const id of ["file.exportMedia", "export.quick", "file.import"]) {
    const entry = commands.find(d => d.id === id);
    expect(entry?.params).toContain(id === "file.import" ? "job" : "captionSidecar");
    expect(entry?.params).not.toContain("path");
  }
  const descriptor = commands.find(d => d.id === command.id);
  expect(descriptor?.params).toContain("text");
  expect(descriptor?.params).not.toContain("path");
  await expect(s.edit(p.id, p.version, [script, { id: command.id, params: { path: "/tmp/other.srt" } }]))
    .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(s.edit(p.id, p.version, [script, { ...command, params: { format: "srt", text: "not a cue" } }])).rejects.toThrow();
  expect(s.project(p.id)).toEqual(p);
  const edited = await s.edit(p.id, p.version, [script, command], "导入旁白", "pi");
  expect(edited).toMatchObject({ captionCount: 2, selfReview: "watch", version: p.version + 1 });
  const [{ result }] = await s.inspect(p.id, edited.version, [{ id: "captions.list" }]);
  expect(result).toMatchObject({ tracks: [{ language: "zh", captions: [{ text: "第一句" }, { text: "第二句" }] }] });
  const cut = await s.enterCut(edited.id, edited.version, "web");
  const document = await readFile(s.cut.document(cut.id));
  expect(document.toString()).not.toContain(s.root);
  const saved = await s.saveCut({ project: p.id, version: edited.version, lease: cut.id, cursor: cut.cursor, leave: true }, document);
  expect(saved.revision).toBe(edited.revision);
  expect((await s.navigate(p.id, saved.version, "undo")).revision).toBe(p.revision);
});

it.each(["srt", "vtt"] as const)("delivers a separately verified %s with clipped and rebased cues after approval", async format => {
  const s = await studio();
  const cas = new ContentAddressedStore(join(s.root, "cas"));
  const empty = await s.createProject({ name: "双语交付" });
  const a = await s.importFile(empty.id, empty.version, await testClip(s.root));
  const options = { format: "h264" as const, range: { start: 6, end: 30 }, burnCaptions: false, captionSidecar: format };
  expect(() => s.exportFilm(a.id, a.version, options)).toThrow(/字幕/);
  const p = await s.edit(a.id, a.version, [{ id: "captions.import", params: { format: "srt", text: srt } }]);
  const job = s.exportFilm(p.id, p.version, options);
  expect(job.approval?.summary).toContain("不嵌入字幕");
  expect(job.approval?.summary).toContain(format.toUpperCase());
  const read = (role: "owner" | "viewer" | "operator") => s.transfers.read({ role, device: "phone" },
    { target: { kind: "job", id: job.id, part: "captions" }, offset: 0, length: 8192 });
  await expect(read("operator")).rejects.toMatchObject({ code: "WORKFLOW_STATE" });
  s.approve(job.id, job.approval!.digest, true);
  const done = await s.waitForJob(job.id);
  expect(done).toMatchObject({ status: "succeeded", result: { qa: { decodedFrames: 24 }, sidecar: { format, cues: 2 } } });
  const sidecar = done.result!.sidecar!;
  expect(sidecar.blob.mediaType).toBe(format === "vtt" ? "text/vtt" : "application/x-subrip");
  const data = await cas.readBytes(sidecar.blob);
  const text = data.toString().replace(/\r/g, "");
  expect(text).toMatch(/00:00:00[.,]000 --> 00:00:00[.,]25[01]\n第一句/);
  expect(text).toMatch(/00:00:00[.,]75[01] --> 00:00:01[.,]00[01]\n第二句/);
  expect((await read("owner")).body).toEqual(data);
  expect((await read("operator")).value.blob).toEqual(sidecar.blob);
  await expect(read("viewer")).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
});

it("withholds both artifacts if the chosen range has no cues in the first track", async () => {
  const s = await studio();
  const empty = await s.createProject({ name: "未命中字幕" });
  const a = await s.importFile(empty.id, empty.version, await testClip(s.root));
  const p = await s.edit(a.id, a.version, [{ id: "captions.import", params: { format: "srt", text: srt } }]);
  const job = s.exportFilm(p.id, p.version, { format: "h264", range: { start: 13, end: 20 }, captionSidecar: "vtt" });
  s.approve(job.id, job.approval!.digest, true);
  const done = await s.waitForJob(job.id);
  expect(done.status).toBe("failed");
  expect(done.error).toMatch(/字幕/);
  expect(done.result).toBeUndefined();
});

it("shows timed captions in review and approved delivery, and supports an explicitly approved clean master", async () => {
  const s = await studio();
  const file = join(s.root, "black.mp4");
  await run(binaries.ffmpeg, ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=black:s=640x360:r=24:d=2",
    "-c:v", "libx264", "-threads", "2", file]);
  const cas = new ContentAddressedStore(join(s.root, "cas"));
  const e = await s.createProject({ name: "字幕可见性", width, height, fps: 24 });
  const a = await s.importFile(e.id, e.version, file);
  const p = await s.edit(a.id, a.version, [
    { id: "captions.newTrack" },
    { id: "captions.add", params: { text: "CHECK 42", seconds: 0.5, durationSeconds: 1 } },
  ], "添加定时字幕", "pi");

  async function brightness(job: Job) {
    const done = await s.waitForJob(job.id);
    expect(done.status).toBe("succeeded");
    const { blob, qa } = done.result!;
    const pixels = await run(binaries.ffmpeg, ["-nostdin", "-v", "error", "-threads", "2", "-filter_threads", "1",
      "-i", cas.pathFor(blob), "-map", "0:v:0", "-pix_fmt", "gray", "-threads", "1", "-f", "rawvideo", "-"]);
    const size = width * height;
    expect(pixels.length).toBe(qa!.decodedFrames * size);
    return Array.from({ length: qa!.decodedFrames }, (_, i) => {
      for (const y of pixels.subarray(i * size, (i + 1) * size)) if (y > 96) return true;
      return false;
    });
  }

  const expected = Array.from({ length: 48 }, (_, i) => i >= 12 && i < 36);
  const local = await s.preview(p.id, p.version, { start: 8, end: 40 });
  expect(await brightness(local)).toEqual(expected.slice(8, 40));
  const still = join(s.root, "during.png");
  await writeFile(still, await s.renderFrame(p.id, p.revision, 24));
  const gray = await run(binaries.ffmpeg, ["-nostdin", "-v", "error", "-threads", "1", "-filter_threads", "1",
    "-i", still, "-pix_fmt", "gray", "-threads", "1", "-f", "rawvideo", "-"]);
  expect(gray.some(v => v > 96)).toBe(true);
  const film = s.exportFilm(p.id, p.version, { format: "h264" });
  expect(film.approval?.summary).toContain("嵌入字幕");
  s.approve(film.id, film.approval!.digest, true);
  expect(await brightness(film)).toEqual(expected);
  const clean = s.exportFilm(p.id, p.version, { format: "h264", burnCaptions: false });
  expect(clean.approval?.summary).toContain("不嵌入字幕");
  s.approve(clean.id, clean.approval!.digest, true);
  expect(await brightness(clean)).toEqual(expected.map(() => false));
});
