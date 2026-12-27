/**
 * The app-owned destination for controlled native-export downloads.
 *
 * Mirrors the verified-download pattern of media.ts: chunks stage into a
 * `.part` file inside the app's own cache directory, and the file is
 * published only after the bytes on disk re-hash to the approved digest.
 */
import { createHash } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => {
  const files = new Map<string, Buffer>();
  let badWrite = false;
  class Directory {
    exists = true;
    uri: string;
    constructor(...parts: string[]) { this.uri = parts.join("/"); }
    create() {}
    delete() {
      for (const key of [...files.keys()]) if (key.startsWith(this.uri + "/")) files.delete(key);
    }
  }
  class File {
    uri: string;
    constructor(dir: Directory, name: string) { this.uri = dir.uri + "/" + name; }
    get name() { return this.uri.split("/").at(-1)!; }
    get exists() { return files.has(this.uri); }
    get size() { return files.get(this.uri)?.length ?? 0; }
    create() { files.set(this.uri, Buffer.alloc(0)); }
    delete() { files.delete(this.uri); }
    async move(to: File) {
      to.create();
      files.set(to.uri, files.get(this.uri)!);
      files.delete(this.uri);
      this.uri = to.uri;
    }
    open() {
      const key = this.uri;
      return {
        offset: 0,
        async readBytes(n: number) {
          const data = files.get(key)!.subarray(this.offset, this.offset + n);
          this.offset += data.length;
          return data;
        },
        async writeBytes(data: Uint8Array) {
          const current = files.get(key)!;
          files.set(key, Buffer.concat([current, badWrite ? Buffer.alloc(data.length) : Buffer.from(data)]));
          this.offset += data.length;
        },
        close() {},
      };
    }
  }
  return { File, Directory, files, corrupt: (enabled: boolean) => { badWrite = enabled; } };
});
vi.mock("expo-file-system", () => ({
  ...fake, Paths: { cache: "cache", availableDiskSpace: 2 ** 30 },
  FileMode: { ReadOnly: "r", WriteOnly: "w", ReadWrite: "rw" },
}));
vi.mock("expo-image-picker", () => ({}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "e42f0e1e-b583-4bf5-aecd-034536963803" }));
vi.mock("expo-media-library", () => ({
  requestPermissionsAsync: async () => ({ granted: true }), Asset: { create: vi.fn() },
}));

import { nativeExportDestination } from "../src/media.js";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const REVISION = "22222222-2222-4222-8222-222222222222";
const HOST = "1".repeat(64);
const payload = Buffer.from("native-export-payload-for-phone");
const digest = createHash("sha256").update(payload).digest("hex");
const delivery = {
  blob: { sha256: digest, bytes: String(payload.length), mediaType: "video/mp4" },
  revision: REVISION,
};

beforeEach(() => { fake.files.clear(); fake.corrupt(false); });

it("stages chunks in an app-owned partial and publishes the verified file on commit", async () => {
  const writer = nativeExportDestination(HOST).open({ project: PROJECT, digest });
  await writer.write(payload.subarray(0, 8));
  await writer.write(payload.subarray(8));
  // Nothing is published before the whole blob has been verified.
  expect([...fake.files.keys()].some(key => key.endsWith(".mp4"))).toBe(false);
  const message = await writer.commit(delivery);
  const published = [...fake.files.keys()].find(key => key.endsWith(".mp4"))!;
  expect(published.startsWith("cache/")).toBe(true);
  expect(fake.files.get(published)).toEqual(payload);
  expect([...fake.files.keys()].some(key => key.endsWith(".part"))).toBe(false);
  expect(message).toContain(published.split("/").at(-1)!);
});

it("refuses to publish when the bytes on disk do not match the approved digest", async () => {
  fake.corrupt(true);
  const writer = nativeExportDestination(HOST).open({ project: PROJECT, digest });
  await writer.write(payload);
  await expect(writer.commit(delivery)).rejects.toThrow(/校验/);
  expect([...fake.files.keys()].filter(key => !key.endsWith(".part"))).toHaveLength(0);
});

it("abort discards the partial file", async () => {
  const writer = nativeExportDestination(HOST).open({ project: PROJECT, digest });
  await writer.write(payload.subarray(0, 8));
  expect(fake.files.size).toBe(1);
  await writer.abort();
  expect(fake.files.size).toBe(0);
});
