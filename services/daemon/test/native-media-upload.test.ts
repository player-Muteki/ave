import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ContentAddressedStore, sha256Bytes } from "@ave/cas";
import type { NativeMediaAsset } from "@ave/contracts";
import { binaries } from "../src/runtime.js";
import { NativeProjectService } from "../src/native/service.js";
import { registerMedia } from "../src/native/media-entry.js";
import { nativeDispatcher } from "../src/native-rpc.js";

const roots: string[] = [];
let root: string;
let db: DatabaseSync;
let cas: ContentAddressedStore;
let service: NativeProjectService;
let dispatch: ReturnType<typeof nativeDispatcher>;
let media: Buffer;
const operator = () => ({ role: "operator" as const, device: randomUUID() });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-native-upload-"));
  roots.push(root);
  const file = join(root, "source.wav");
  execFileSync(binaries.ffmpeg, [
    "-nostdin", "-v", "error", "-xerror", "-threads", "1",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=8000:duration=0.1",
    "-c:a", "pcm_s16le", "-y", file,
  ]);
  media = await readFile(file);
  expect(media.length).toBeGreaterThan(100);
  expect(media.length).toBeLessThan(64 * 1024);
  cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
  db = new DatabaseSync(join(root, "ave.sqlite"));
  service = new NativeProjectService(db, cas, root);
  dispatch = nativeDispatcher(service);
});

afterEach(async () => {
  await service.drain();
  db.close();
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
});

async function begin(actor: ReturnType<typeof operator>, override: Record<string, unknown> = {}) {
  const response = await dispatch(actor, "native.media.begin", {
    name: "tone.wav", bytes: media.length, ...override,
  });
  return response.value as { upload: string; offset: number; expiresAt: number };
}

async function chunk(actor: ReturnType<typeof operator>, upload: string, offset: number, body: Uint8Array) {
  const response = await dispatch(actor, "native.media.chunk", {
    upload, offset, sha256: sha256Bytes(body),
  }, undefined, body);
  return response.value as { upload: string; offset: number; expiresAt: number };
}

async function finish(actor: ReturnType<typeof operator>, upload: string, assetId = "audio") {
  const response = await dispatch(actor, "native.media.finish", {
    upload, sha256: sha256Bytes(media), assetId,
  });
  return response.value as NativeMediaAsset;
}

it("uploads, resumes, probes and idempotently finishes real media without a host path", async () => {
  const actor = operator();
  const started = await begin(actor);
  expect(started.offset).toBe(0);
  const first = media.subarray(0, 7);
  expect((await chunk(actor, started.upload, 0, first)).offset).toBe(7);

  const resumed = await begin(actor, { resume: started.upload });
  expect(resumed).toMatchObject({ upload: started.upload, offset: 7 });
  await expect(begin(actor, { resume: started.upload, bytes: media.length + 1 }))
    .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  await expect(begin(operator(), { resume: started.upload }))
    .rejects.toMatchObject({ code: "NOT_FOUND" });

  for (let offset = 7; offset < media.length;) {
    const body = media.subarray(offset, Math.min(media.length, offset + 11));
    expect((await chunk(actor, started.upload, offset, body)).offset).toBe(offset + body.length);
    offset += body.length;
  }
  const asset = await finish(actor, started.upload);
  expect(asset).toMatchObject({
    id: "audio", sha256: sha256Bytes(media), bytes: String(media.length),
    mediaType: "audio/wav", audioRate: 8000, audioChannels: 1,
  });
  expect(await cas.verifyBlob(asset)).toBe(true);
  await expect(stat(cas.temporaryUploadPath(started.upload))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(finish(actor, started.upload)).resolves.toEqual(asset);
  await expect(finish(actor, started.upload, "other"))
    .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  expect(db.prepare("SELECT COUNT(*) AS n FROM native_media_uploads").get()).toEqual({ n: 0 });
  expect(db.prepare("SELECT COUNT(*) AS n FROM native_media_receipts").get()).toEqual({ n: 1 });
});

it("rejects bad roles, bodies, hashes, oversized chunks and incomplete finishes", async () => {
  const actor = operator();
  await expect(dispatch({ role: "viewer", device: randomUUID() }, "native.media.begin", {
    name: "tone.wav", bytes: media.length,
  })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(dispatch(actor, "native.media.begin", {
    name: "tone.wav", bytes: media.length,
  }, undefined, new Uint8Array([1]))).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

  const started = await begin(actor);
  await expect(dispatch(actor, "native.media.chunk", {
    upload: started.upload, offset: 0, sha256: "0".repeat(64),
  }, undefined, media.subarray(0, 7))).rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
  await expect(chunk(actor, started.upload, 0, new Uint8Array()))
    .rejects.toMatchObject({ code: "RANGE_NOT_SATISFIABLE" });
  await expect(finish(actor, started.upload))
    .rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });

  const large = await begin(actor, { name: "large.wav", bytes: 300_000 });
  const oversized = new Uint8Array(256 * 1024 + 1);
  await expect(chunk(actor, large.upload, 0, oversized))
    .rejects.toMatchObject({ code: "RANGE_NOT_SATISFIABLE" });
  await expect(dispatch(actor, "native.media.abort", { upload: large.upload }))
    .resolves.toMatchObject({ value: null });
  await expect(dispatch(actor, "native.media.abort", { upload: started.upload }))
    .resolves.toMatchObject({ value: null });
  await expect(stat(cas.temporaryUploadPath(started.upload))).rejects.toMatchObject({ code: "ENOENT" });
});

it("rechecks revocation and removes only temporary bytes", async () => {
  const actor = operator();
  const current = new Set([`${actor.role}:${actor.device}`]);
  const secure = nativeDispatcher(service, candidate =>
    current.has(`${candidate.role}:${candidate.device}`));
  const started = await secure(actor, "native.media.begin", {
    name: "tone.wav", bytes: media.length,
  });
  const upload = (started.value as { upload: string }).upload;
  await secure(actor, "native.media.chunk", {
    upload, offset: 0, sha256: sha256Bytes(media.subarray(0, 7)),
  }, undefined, media.subarray(0, 7));
  current.clear();
  await expect(secure(actor, "native.media.chunk", {
    upload, offset: 7, sha256: sha256Bytes(media.subarray(7, 14)),
  }, undefined, media.subarray(7, 14))).rejects.toMatchObject({ code: "PERMISSION_DENIED" });

  service.media.revoke(actor.device);
  await service.media.clearExpired();
  await expect(stat(cas.temporaryUploadPath(upload))).rejects.toMatchObject({ code: "ENOENT" });
  expect(db.prepare("SELECT COUNT(*) AS n FROM native_media_uploads").get()).toEqual({ n: 0 });
});

it("enforces the active-upload bound and expiry without collecting committed CAS media", async () => {
  const actor = operator();
  const uploads: string[] = [];
  for (let index = 0; index < 16; index++) {
    uploads.push((await begin(actor, { name: `pending-${index}.wav`, bytes: 1000 + index })).upload);
  }
  await expect(begin(actor, { name: "seventeenth.wav", bytes: 2000 }))
    .rejects.toMatchObject({ code: "RESOURCE_EXHAUSTED" });
  for (const upload of uploads) {
    await dispatch(actor, "native.media.abort", { upload });
  }

  const completed = await begin(actor);
  await chunk(actor, completed.upload, 0, media);
  const asset = await finish(actor, completed.upload);
  db.prepare("UPDATE native_media_receipts SET expires=? WHERE id=?")
    .run(Date.now() - 1, completed.upload);
  await service.media.clearExpired();
  expect(db.prepare("SELECT COUNT(*) AS n FROM native_media_receipts").get()).toEqual({ n: 0 });
  expect(await cas.verifyBlob(asset)).toBe(true);
});

it("explicitly refuses a legacy project by name and content without changing the original", async () => {
  const actor = operator();
  const bytes = Buffer.from(JSON.stringify({
    format: "filmcraft.project", schema_version: 19, project: { name: "原样保留" },
  }));
  const original = join(root, "original.fcproj");
  await writeFile(original, bytes, { mode: 0o444 });
  const before = sha256Bytes(await readFile(original));

  await expect(dispatch(actor, "native.media.begin", {
    name: "original.fcproj", bytes: bytes.length,
  })).rejects.toMatchObject({ code: "SCHEMA_UNSUPPORTED" });
  await expect(registerMedia(cas, original, { id: "legacy", mediaType: "application/json" }))
    .rejects.toMatchObject({ code: "SCHEMA_UNSUPPORTED" });
  await expect(service.create({ name: "旧工程", snapshot: bytes.toString() }))
    .rejects.toMatchObject({ code: "SCHEMA_UNSUPPORTED" });

  // A renamed upload cannot bypass the content check either.
  const started = await begin(actor, { name: "disguised.wav", bytes: bytes.length, mediaType: "audio/wav" });
  await chunk(actor, started.upload, 0, bytes);
  await expect(dispatch(actor, "native.media.finish", {
    upload: started.upload, sha256: sha256Bytes(bytes), assetId: "disguised",
  })).rejects.toMatchObject({ code: "SCHEMA_UNSUPPORTED" });
  await dispatch(actor, "native.media.abort", { upload: started.upload });

  expect(sha256Bytes(await readFile(original))).toBe(before);
  expect(await readFile(original)).toEqual(bytes);
  expect(db.prepare("SELECT COUNT(*) AS n FROM native_media_receipts").get()).toEqual({ n: 0 });
  expect(service.listProjects()).toEqual([]);
});
