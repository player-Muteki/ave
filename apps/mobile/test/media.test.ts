import { createHash } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { download, type Connection, type DownloadOptions } from "@ave/client-sdk";
import { EditorError, type Job, type Target } from "@ave/contracts";
import { clearMedia, fetchMedia, saveDelivery } from "../src/media.js";

const fake = vi.hoisted(() => {
  const files = new Map<string, Buffer>();
  const media = vi.fn(), permissions = vi.fn(async () => ({ granted: true }));
  let badWrite = false;
  class Directory {
    exists = true;
    uri: string;
    constructor(...parts: string[]) { this.uri = parts.join("/"); }
    delete() {
      for (const f of files.keys()) if (f.startsWith(this.uri + "/")) files.delete(f);
    }
    createFile(name: string) {
      const f = new File(this, name);
      f.create();
      return f;
    }
    static async pickDirectoryAsync() { return new Directory("chosen"); }
  }
  class File {
    uri: string;
    constructor(dir: Directory, name: string) { this.uri = dir.uri + "/" + name; }
    get name() { return this.uri.split("/").at(-1)!; }
    get exists() { return files.has(this.uri); }
    get size() { return files.get(this.uri)?.length ?? 0; }
    create() { if (this.exists) throw Error("already exists"); files.set(this.uri, Buffer.alloc(0)); }
    delete() { files.delete(this.uri); }
    async move(to: File) {
      to.create();
      files.set(to.uri, files.get(this.uri)!);
      this.delete();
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
          expect(this.offset).toEqual(current.length);
          files.set(key, Buffer.concat([current, badWrite && key.startsWith("chosen/") ? Buffer.alloc(data.length) : data]));
          this.offset += data.length;
        },
        close() {},
      };
    }
  }
  return { File, Directory, files, permissions, media, corrupt: (enabled: boolean) => { badWrite = enabled; } };
});
vi.mock("expo-file-system", () => ({ ...fake, Paths: { cache: "cache", availableDiskSpace: 2 ** 30 },
  FileMode: { ReadOnly: "r", WriteOnly: "w", ReadWrite: "rw" } }));
vi.mock("expo-image-picker", () => ({}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "e42f0e1e-b583-4bf5-aecd-034536963803" }));
vi.mock("expo-media-library", () => ({ requestPermissionsAsync: fake.permissions, Asset: { create: fake.media } }));

const data = Buffer.from("a real sequence of bytes");
const hash = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const ref = { bytes: String(data.length), mediaType: "audio/flac", sha256: hash(data) };
const target: Target = { kind: "job", id: "83327549-e8ce-44cf-882b-64c039863ad1" };
function session(role = "operator", disconnect = false, blob = ref, key = "1".repeat(64)) {
  const offsets: number[] = [];
  const client = { exchange: async (_method: string, { offset }: { offset: number }) => {
    offsets.push(offset);
    if (disconnect && offset > 0) throw new EditorError("UPSTREAM_UNAVAILABLE", "offline", true);
    const body = data.subarray(offset, offset + 4);
    return { result: { length: body.length, blob, offset, sha256: hash(body) }, body };
  } } as unknown as Connection;
  const s = {
    row: () => ({ role, connected: true, key }),
    download: (t: Target, write: (b: Uint8Array) => Promise<void>, options: DownloadOptions) =>
      download(client, t, write, { ...options, chunkSize: 4 }),
  } as unknown as Parameters<typeof fetchMedia>[0];
  return { s, offsets };
}

const job = {
  input: { kind: "export", options: { format: "flac" } }, status: "succeeded", result: {
    qa: { audio: true, video: false }, blob: ref,
  }, approval: { granted: true }, version: 5, id: target.id,
} as Job;

beforeEach(() => { fake.files.clear(); fake.corrupt(false); vi.clearAllMocks(); });

it("evicts only the unpaired workstation, including its partials, and keeps the other transfer resumable", async () => {
  const a = "1".repeat(64), b = "2".repeat(64);
  const first = session("operator", false, ref, a);
  const second = session("operator", true, ref, b);
  const clip = await fetchMedia(first.s, target, ref, {});
  await expect(fetchMedia(second.s, target, ref, {})).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE" });
  expect(fake.files.size).toBe(2);
  expect(() => clearMedia("../")).toThrow();
  clearMedia(a);
  expect(fake.files.has(clip.uri)).toBe(false);
  expect(fake.files.size).toBe(1);
  const resumed = session("operator", false, ref, b);
  await fetchMedia(resumed.s, target, ref, {});
  expect(resumed.offsets[0]).toBe(4);
  await expect(fetchMedia(session("operator", true, ref, a).s, target, ref, {})).rejects.toThrow();
  clearMedia(a);
  expect(fake.files.size).toBe(1);
  clearMedia();
  expect(fake.files.size).toBe(0);
});

it("loads a review sheet for a viewer, verifies the cached JPEG again and repairs corruption", async () => {
  const jpeg = { ...ref, mediaType: "image/jpeg" };
  const { s, offsets } = session("viewer", false, jpeg);
  const sheet: Target = { kind: "review", id: target.id };
  const first = await fetchMedia(s, sheet, jpeg, {});
  expect(first.uri.endsWith(".jpg")).toBe(true);
  const requests = offsets.length;
  await fetchMedia(s, sheet, jpeg, {});
  expect(offsets).toHaveLength(requests);
  fake.files.set(first.uri, Buffer.alloc(data.length));
  const next = await fetchMedia(s, sheet, jpeg, {});
  expect(offsets.length).toBeGreaterThan(requests);
  expect(fake.files.get(next.uri)).toEqual(data);
  expect(fake.permissions).not.toHaveBeenCalled();
});

it("resumes a verified download on reconnect and discards tampered partials", async () => {
  await expect(fetchMedia(session("operator", true).s, target, ref, {})).rejects.toThrow();
  const partial = [...fake.files.keys()].find(k => k.endsWith(".part"))!;
  expect(fake.files.get(partial)?.length).toBe(4);
  fake.files.set(partial, Buffer.from("bad!"));
  const broken = session();
  await expect(fetchMedia(broken.s, target, ref, {})).rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
  expect(broken.offsets[0]).toBe(4);
  expect(fake.files.size).toBe(0);
  await expect(fetchMedia(session("operator", true).s, target, ref, {})).rejects.toThrow();
  const retry = session();
  const file = await fetchMedia(retry.s, target, ref, {});
  expect(retry.offsets[0]).toBe(4);
  expect(fake.files.get(file.uri)).toEqual(data);
  expect(fake.files.size).toBe(1);
});

it("downloads an approved interchange file, without gallery access or project file access", async () => {
  const blob = { ...ref, mediaType: "application/x-fcpxml" };
  const doc = { ...job, input: { kind: "document", command: { id: "file.exportFcpxml", params: {} } },
    result: { blob, document: { format: "fcpxml", warnings: [] } } } as Job;
  const { s } = session("operator", false, blob);
  await expect(saveDelivery(s, doc, {}, "file")).resolves.toMatch(/\.fcpxml$/);
  await expect(saveDelivery(s, doc, {}, "album")).rejects.toThrow();
  await expect(saveDelivery(session("viewer").s, doc, {}, "file")).rejects.toThrow();
  const restricted = { ...ref, mediaType: "application/x-filmcraft-project" };
  const mobile = session("operator", false, restricted);
  await expect(saveDelivery(mobile.s, {
    ...doc, input: { kind: "document", command: { id: "file.exportSelectionProject", params: { items: [2] } } },
    result: { blob: restricted, document: { format: "fcproj", warnings: [] } },
  }, {}, "file")).rejects.toThrow(/工作站/);
  expect(mobile.offsets).toEqual([]);
  expect(fake.permissions).not.toHaveBeenCalled();
  expect(fake.media).not.toHaveBeenCalled();
});

it("writes an approved subtitle file independently and verifies it without gallery permissions", async () => {
  const blob = { ...ref, mediaType: "text/vtt" };
  const delivery = { ...job, input: { kind: "export", options: { format: "h264", captionSidecar: "vtt" } },
    result: { blob: { ...ref, mediaType: "video/mp4" }, qa: { video: true }, sidecar: { blob, format: "vtt", cues: 2 } } } as Job;
  const { s } = session("operator", false, blob);
  await expect(saveDelivery(s, delivery, {}, "captions")).resolves.toMatch(/\.vtt$/);
  const file = [...fake.files.keys()].find(k => k.startsWith("chosen/"))!;
  expect(fake.files.get(file)).toEqual(data);
  await expect(saveDelivery(s, job, {}, "captions")).rejects.toThrow(/字幕/);
  await expect(saveDelivery(session("viewer").s, delivery, {}, "captions")).rejects.toThrow();
  expect(fake.permissions).not.toHaveBeenCalled();
  expect(fake.media).not.toHaveBeenCalled();
});

it("saves approved audio to the chosen folder, validates the copy, and never requests gallery access", async () => {
  const { s } = session();
  fake.corrupt(true);
  await expect(saveDelivery(s, job, {}, "file")).rejects.toThrow(/校验/);
  expect([...fake.files.keys()].filter(k => k.startsWith("chosen/"))).toHaveLength(0);
  fake.corrupt(false);
  await saveDelivery(s, job, {}, "file");
  const output = [...fake.files.keys()].find(k => k.startsWith("chosen/"))!;
  expect(output).toMatch(/\.flac$/);
  expect(fake.files.get(output)).toEqual(data);
  await expect(saveDelivery(s, job, {}, "album")).rejects.toThrow();
  await expect(saveDelivery(session("viewer").s, job, {}, "file")).rejects.toThrow();
  await expect(saveDelivery(s, { ...job, approval: undefined }, {}, "file")).rejects.toThrow();
  expect(fake.permissions).not.toHaveBeenCalled();
  expect(fake.media).not.toHaveBeenCalled();
});

it("verifies the approved still frame and bit depth before saving a PNG to the gallery", async () => {
  const blob = { ...ref, mediaType: "image/png" };
  const still = { ...job, input: { kind: "export", options: { format: "png", frame: 23, depth: 16 } },
    result: { blob, qa: { video: true, still: { frame: 23, depth: 16 } } } } as Job;
  const { s } = session("operator", false, blob);
  await saveDelivery(s, still, {}, "album");
  expect(fake.media).toHaveBeenCalledWith(expect.stringMatching(/\.png$/));
  expect(fake.files.get(fake.media.mock.calls[0][0])).toEqual(data);
  still.result!.qa!.still!.frame++;
  await expect(saveDelivery(s, still, {}, "album")).rejects.toThrow(/帧/);
  expect(fake.media).toHaveBeenCalledTimes(1);
});

it("only publishes a video in the gallery after it has been fully verified", async () => {
  const blob = { ...ref, mediaType: "video/mp4" };
  const video = { ...job, input: { kind: "export", options: { format: "h264" } },
    result: { blob, qa: { video: true } } } as Job;
  await saveDelivery(session("operator", false, blob).s, video, {}, "album");
  expect(fake.permissions).toHaveBeenCalledWith(true);
  expect(fake.media).toHaveBeenCalledWith(expect.stringMatching(/\.mp4$/));
  expect(fake.files.get(fake.media.mock.calls[0][0])).toEqual(data);
});
