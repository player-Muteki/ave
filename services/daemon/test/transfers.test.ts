import { randomBytes, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ContentAddressedStore } from "@ave/cas";
import { WebSocket } from "ws";
import { it, expect, onTestFinished, vi } from "vitest";
import { connect, pair, upload, download, type Socket } from "@ave/client-sdk";
import { listen } from "../src/network.js";
import { studio } from "./fixture.js";
import { testClip } from "./media-fixture.js";

it("evicts unfinished uploads when a device is revoked, or after 24h without another chunk", async () => {
  const s = await studio();
  const p = await s.createProject({ name: "临时文件" });
  const spec = { project: p.id, version: p.version, name: "voice.m4a", bytes: 9, place: false };
  const cas = new ContentAddressedStore(join(s.root, "cas"));
  const partial = async () => {
    const { ticket } = s.devices.invite("operator");
    const actor = s.devices.authenticate({ type: "auth", token: randomBytes(32).toString("hex"), afterSeq: 0,
      pair: { ticket, name: "录音手机" } });
    const { upload } = await s.transfers.begin(actor.device, spec);
    const body = Buffer.from("abc");
    await s.transfers.chunk(actor.device, { upload, offset: 0, sha256: hash(body) }, body);
    const path = cas.temporaryUploadPath(upload);
    expect(await readFile(path)).toEqual(body);
    return { device: actor.device, path, upload, body };
  };

  const one = await partial();
  s.devices.revoke(one.device);
  await expect(s.transfers.begin(one.device, { ...spec, resume: one.upload })).rejects.toMatchObject({ code: "NOT_FOUND" });
  await s.transfers.drain();
  await expect(readFile(one.path)).rejects.toMatchObject({ code: "ENOENT" });
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const a = await partial();
    const b = await partial();
    await vi.advanceTimersByTimeAsync(1000);
    await s.transfers.chunk(a.device, { upload: a.upload, offset: 3, sha256: hash(a.body) }, a.body);
    await vi.advanceTimersByTimeAsync(24 * 3600_000 - 1000);
    await s.transfers.drain();
    await expect(readFile(b.path)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await s.transfers.begin(a.device, { ...spec, resume: a.upload })).offset).toBe(6);
    await vi.advanceTimersByTimeAsync(1000);
    await s.transfers.drain();
    await expect(readFile(a.path)).rejects.toMatchObject({ code: "ENOENT" });
  } finally { vi.useRealTimers(); }
});

const transport = {
  random: (n: number) => randomBytes(n),
  socket: (url: string) => new WebSocket(url) as unknown as Socket,
};
const hash = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

it("resumes after an in-flight chunk becomes durable even when its reply was lost", async () => {
  const s = await studio();
  const p = await s.createProject({ name: "正在写入" });
  const spec = { project: p.id, version: p.version, name: "phone.mp4", bytes: 8, place: true };
  const { upload } = await s.transfers.begin("phone", spec);
  const body = Buffer.from("abc");
  const pending = s.transfers.chunk("phone", { upload, offset: 0, sha256: hash(body) }, body);
  const resumed = s.transfers.begin("phone", { ...spec, resume: upload });
  await pending;
  expect(await resumed).toEqual({ upload, offset: body.length });
});

it("acknowledges a committed mobile upload exactly once even after a lost reply and a daemon restart", async () => {
  const first = await studio();
  const p = await first.createProject({ name: "上传回执" });
  const data = await readFile(await testClip(first.root));
  const spec = { project: p.id, version: p.version, bytes: data.length, name: "手机补传.mp4", place: true };
  const { upload } = await first.transfers.begin("phone", spec);
  const receipt = { upload, sha256: hash(data) };
  await first.transfers.chunk("phone", { ...receipt, offset: 0 }, data);
  const committed = await first.transfers.finish("phone", receipt);
  await first.close();
  const next = await studio({ root: first.root });
  await expect(next.transfers.finish("phone", receipt)).resolves.toEqual(committed);
  await expect(next.transfers.finish("other", receipt)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(next.transfers.finish("phone", { ...receipt, sha256: "0".repeat(64) }))
    .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  expect(next.project(p.id).version).toBe(p.version + 1);
  expect(next.project(p.id).assets).toHaveLength(1);
  next.transfers.revoke("phone");
  await expect(next.transfers.finish("phone", receipt)).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("resumes verified, device-bound transfers and limits read-only review to permitted renditions", async () => {
  const service = await studio();
  const server = await listen(service);
  const view = await pair(server.invite("viewer"), "查看", transport);
  const first = await pair(server.invite("operator"), "拍摄", transport);
  const owner = await connect(server.owner, transport);
  onTestFinished(() => server.close());
  const project = await service.createProject({ name: "弱网" });
  const bytes = await readFile(await testClip(service.root));
  const media = { name: "海边.mp4", bytes: bytes.length, read: async (at: number, n: number) => bytes.subarray(at, at + n) };
  const ref = { project: project.id, version: 1 };
  const begin = { ...ref, name: media.name, bytes: bytes.length, place: true };
  await expect(view.call("upload.begin", begin)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(first.call("upload.begin", { ...begin, name: "../bad.fcproj" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  const { upload: id } = await first.call("upload.begin", begin);
  const chunk = bytes.subarray(0, 4567);
  const params = { upload: id, offset: 0, sha256: hash(chunk) };
  await expect(first.exchange("upload.chunk", params, chunk.subarray(0, -1))).rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
  expect((await first.exchange("upload.chunk", params, chunk)).result.offset).toBe(chunk.length);
  await expect(first.exchange("upload.chunk", params, chunk)).rejects.toMatchObject({ code: "RANGE_NOT_SATISFIABLE" });
  await expect(owner.call("upload.begin", { ...begin, resume: id })).rejects.toMatchObject({ code: "NOT_FOUND" });
  first.close();
  const remote = await connect(first.access, transport);
  const offsets: number[] = [];
  const p = await upload(remote, ref, media, { resume: id, chunkSize: 4096, progress: sent => offsets.push(sent) });
  expect(offsets[0]).toBe(4567);
  expect(offsets.at(-1)).toBe(bytes.length);
  expect(p.assets[0].source.sha256).toEqual(hash(bytes));
  expect(p.timeline.frames).toBe(48);
  await expect(remote.call("download.chunk", {
    target: { kind: "source", project: p.id, revision: p.revision, asset: p.assets[0].id }, offset: 0, length: 32,
  })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  const proxy = await remote.call("job.proxy", { project: p.id, version: p.version, asset: p.assets[0].id });
  const result = await service.waitForJob(proxy.id);
  const parts: Uint8Array[] = [];
  const blob = await download(view, { kind: "job", id: proxy.id }, async b => { parts.push(b); }, { chunkSize: 4096 });
  expect(parts.length).toBeGreaterThan(1);
  expect(hash(Buffer.concat(parts))).toBe(result.result?.blob.sha256);
  expect(blob).toEqual(result.result!.blob);
  const job = service.exportFilm(p.id, p.version, { format: "h264" });
  await remote.call("job.approve", { job: job.id, digest: job.approval!.digest, allow: true });
  const finished = await service.waitForJob(job.id);
  const target = { kind: "job" as const, id: job.id };
  await expect(download(view, target, async () => {})).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  const delivered: Uint8Array[] = [];
  await download(remote, target, async b => { delivered.push(b); });
  expect(hash(Buffer.concat(delivered))).toEqual(finished.result!.blob.sha256);
});
