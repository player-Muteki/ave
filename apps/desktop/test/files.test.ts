import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { Connection } from "@ave/client-sdk";
import { Files, nativeExportExtension } from "../src/files.js";

it("creates a native project by streaming a read-only file without sending its path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ave-native-create-"));
  const path = join(dir, "source.mov");
  const bytes = Buffer.from(Array.from({ length: 32 }, (_, index) => index));
  const digest = createHash("sha256").update(bytes).digest("hex");
  const upload = randomUUID();
  const created = { id: randomUUID(), name: "原生工程" };
  const calls: { method: string; params: any; body?: Uint8Array }[] = [];
  let declaredBytes = 0;
  const client = {
    async call(method: string, params: any) {
      calls.push({ method, params });
      if (method === "native.media.begin") {
        declaredBytes = params.bytes;
        return { upload, offset: 0, expiresAt: Date.now() + 1000 };
      }
      if (method === "native.media.finish") {
        return {
          id: params.assetId, sha256: params.sha256, bytes: String(declaredBytes),
          mediaType: "video/quicktime",
        };
      }
      if (method === "native.project.createFromMedia") return created;
      if (method === "native.media.abort") return null;
      throw new Error(`unexpected ${method}`);
    },
    async exchange(method: string, params: any, body?: Uint8Array) {
      calls.push({ method, params, body });
      return {
        result: { upload, offset: params.offset + body!.length, expiresAt: Date.now() + 1000 },
        body: new Uint8Array(),
      };
    },
  } as unknown as Connection;
  try {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path, bytes, { mode: 0o444 });
    const files = new Files(() => {});
    const result = await files.createNative(client, {
      name: "原生工程", requestId: "create-desktop-1", size: [64, 48],
      fps: [25, 1], audioRate: 48000,
    }, [path]);
    expect(result).toBe(created);
    const create = calls.find(call => call.method === "native.project.createFromMedia");
    expect(create?.params).toMatchObject({
      name: "原生工程", requestId: "create-desktop-1", size: [64, 48], fps: [25, 1], audioRate: 48000,
      assets: [{ id: "asset-1", sha256: digest, bytes: String(bytes.length), mediaType: "video/quicktime" }],
    });
    expect(JSON.stringify(calls)).not.toContain(dir);
    const chunks = calls.filter(call => call.method === "native.media.chunk");
    expect(Buffer.concat(chunks.map(call => Buffer.from(call.body!)))).toEqual(bytes);
    expect(createHash("sha256").update(await readFile(path)).digest("hex")).toBe(digest);
  } finally { await rm(dir, { force: true, recursive: true }); }
});

it("saves an approved native export in verified chunks without replacing a file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ave-native-save-"));
  const output = join(dir, "approved.mp4");
  const bytes = Buffer.alloc(600_000, 0x5a);
  const project = randomUUID();
  const digest = createHash("sha256").update("approval").digest("hex");
  const revision = randomUUID();
  const expected = {
    mediaType: "video/mp4", bytes: String(bytes.length),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  const requests: { offset: number; length: number }[] = [];
  const client = {
    async exchange(method: string, params: any) {
      expect(method).toBe("native.export.download");
      expect(params).toMatchObject({ project, digest });
      requests.push({ offset: params.offset, length: params.length });
      const body = bytes.subarray(params.offset, params.offset + params.length);
      return { result: {
        project, digest, revision, offset: params.offset, length: body.length,
        sha256: createHash("sha256").update(body).digest("hex"), blob: expected,
      }, body };
    },
  } as unknown as Connection;
  try {
    expect(nativeExportExtension(expected.mediaType)).toBe(".mp4");
    const files = new Files(() => {});
    await expect(files.saveNativeExport(client, { project, digest }, join(dir, "wrong.wav"), expected, revision))
      .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(requests).toHaveLength(0);
    await expect(files.saveNativeExport(client, { project, digest }, output, expected, revision)).resolves.toBe(true);
    expect(requests.length).toBeGreaterThan(1);
    expect(requests.every(request => request.length <= 262_144)).toBe(true);
    expect(await readFile(output)).toEqual(bytes);
    await expect(files.saveNativeExport(client, { project, digest }, output, expected, revision))
      .rejects.toMatchObject({ code: "WORKFLOW_STATE" });
    expect(await readFile(output)).toEqual(bytes);
    expect(await readdir(dir)).toEqual(["approved.mp4"]);
  } finally { await rm(dir, { force: true, recursive: true }); }
});
