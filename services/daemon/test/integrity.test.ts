import { chmod, copyFile, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ContentAddressedStore, sha256File } from "@ave/cas";
import { studio } from "./fixture.js";
import { testClip } from "./media-fixture.js";

async function imported() {
  const s = await studio();
  const empty = await s.createProject({ name: "完整性" });
  const source = await testClip(s.root);
  const p = await s.importFile(empty.id, empty.version, source);
  const asset = p.assets[0];
  const linked = join(s.root, "projects", p.id, "media", asset.id, asset.name);
  const file = new ContentAddressedStore(join(s.root, "cas")).pathFor(asset.source);
  const doc = join(s.root, "projects", p.id, "versions", p.revision, "project.fcproj");
  return { s, p, source, asset, linked, file, doc };
}

it("blocks inspection, playback, cut and approved delivery after same-size source corruption", async () => {
  const { s, p, source, asset, linked, file, doc } = await imported();
  expect((await stat(linked)).ino).toEqual((await stat(file)).ino);
  expect((await stat(doc)).mode & 0o222).toEqual(0);
  const request = s.exportFilm(p.id, p.version, { format: "h264" });
  const bytes = await readFile(file);
  bytes[bytes.length - 1] ^= 1;
  await chmod(file, 0o600);
  await writeFile(file, bytes);
  await chmod(file, 0o400);
  const failure = { code: "ARTIFACT_HASH_MISMATCH" };
  await expect(s.observe(p.id, p.revision, { asset: asset.id, kind: "frames", frames: [0] })).rejects.toMatchObject(failure);
  await expect(s.renderFrame(p.id, p.revision, 0)).rejects.toMatchObject(failure);
  await expect(s.enterCut(p.id, p.version, "web")).rejects.toMatchObject(failure);
  s.approve(request.id, request.approval!.digest, true);
  expect(await s.waitForJob(request.id)).toMatchObject({ status: "failed", error: expect.stringContaining("素材") });
  expect(s.job(request.id).result).toBeUndefined();
  expect(await sha256File(source)).toBe(asset.source.sha256);
});

it("rejects independently replaced project media even if the original CAS object remains valid", async () => {
  const { s, p, source, asset, linked, file } = await imported();
  await rm(linked);
  await copyFile(source, linked);
  await chmod(linked, 0o400);
  const preview = await s.preview(p.id, p.version);
  expect(await s.waitForJob(preview.id)).toMatchObject({ status: "failed", error: expect.stringContaining("素材") });
  await expect(s.edit(p.id, p.version, [{ id: "timeline.razor", params: { frame: 24 } }]))
    .rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
  expect(s.project(p.id).version).toEqual(p.version);
  expect(await sha256File(file)).toBe(asset.source.sha256);
});

it("rebuilds a lost proxy exactly once even when two clients retry simultaneously after a restart", async () => {
  const { s, p, asset, source } = await imported();
  const cache = new ContentAddressedStore(join(s.root, "cas"));
  const first = await s.waitForJob((await s.proxy(p.id, p.version, asset.id)).id);
  expect(first.status).toBe("succeeded");
  await s.close();
  const restored = await studio({ root: s.root });
  const proxy = () => restored.proxy(p.id, p.version, asset.id);
  expect((await proxy()).id).toBe(first.id);
  await rm(cache.pathFor(first.result!.blob));
  const [a, b] = await Promise.all([proxy(), proxy()]);
  expect(a.id).not.toEqual(first.id);
  expect(a.id).toBe(b.id);
  expect(restored.job(first.id)).toMatchObject({ status: "failed", error: expect.stringContaining("产物") });
  const replacement = await restored.waitForJob(a.id);
  expect(replacement.status).toEqual("succeeded");
  expect(await cache.verifyBlob(replacement.result!.blob)).toBe(true);
  expect(await sha256File(source)).toBe(asset.source.sha256);
});

it("rechecks a regional preview after same-size corruption, keeping linked source media intact", async () => {
  const { s, p, asset, source, linked } = await imported();
  const cache = new ContentAddressedStore(join(s.root, "cas"));
  const preview = () => s.preview(p.id, p.version, { start: 8, end: 19 });
  const first = await s.waitForJob((await preview()).id);
  const file = cache.pathFor(first.result!.blob);
  expect((await preview()).id).toBe(first.id);
  const bytes = await readFile(file);
  bytes[bytes.length - 1] ^= 1;
  await chmod(file, 0o600);
  await writeFile(file, bytes);
  await chmod(file, 0o400);
  await expect(cache.readChunk(first.result!.blob, 0n, 1n)).rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
  const retry = await preview();
  expect(retry.id).not.toBe(first.id);
  const second = await s.waitForJob(retry.id);
  expect(second).toMatchObject({ status: "succeeded", result: { qa: { decodedFrames: 11 } } });
  expect(await cache.verifyBlob(second.result!.blob)).toBe(true);
  expect((await preview()).id).toBe(second.id);
  expect(await cache.verifyBlob(asset.source, linked)).toBe(true);
  expect(await sha256File(source)).toBe(asset.source.sha256);
});
