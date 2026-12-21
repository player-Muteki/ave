import { expect, it, vi } from "vitest";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { EditorError } from "@ave/contracts";
import { uploadNativeMedia, type NativeMediaSource } from "../src/media.js";
import type { Connection } from "../src/connection.js";

const UPLOAD = "11111111-1111-4111-8111-111111111111";
const ASSET = "media-A";
const bytes = Buffer.from(Array.from({ length: 10 }, (_, index) => index + 1));
const hash = (body: Uint8Array) => bytesToHex(sha256(body));
const whole = hash(bytes);
const source = (): NativeMediaSource => ({
  name: "clip.mov",
  mediaType: "video/quicktime",
  bytes: bytes.length,
  async read(offset, length) { return bytes.subarray(offset, offset + length); },
});
const asset = () => ({
  id: ASSET, sha256: whole, bytes: String(bytes.length), mediaType: "video/quicktime",
});

function client(offset = 0) {
  const calls: { method: string; params: any; body?: Uint8Array }[] = [];
  const value = {
    access: { key: "workstation" }, device: "device", connected: true,
    async call(method: string, params: any) {
      calls.push({ method, params });
      if (method === "native.media.begin") return { upload: UPLOAD, offset, expiresAt: 2 };
      if (method === "native.media.finish") return asset();
      if (method === "native.media.abort") return null;
      throw new Error(`unexpected ${method}`);
    },
    async exchange(method: string, params: any, body?: Uint8Array) {
      calls.push({ method, params, body });
      if (method !== "native.media.chunk") throw new Error(`unexpected ${method}`);
      expect(hash(body!)).toBe(params.sha256);
      return { result: { upload: UPLOAD, offset: params.offset + body!.length, expiresAt: 2 }, body: new Uint8Array() };
    },
  } as unknown as Connection;
  return { value, calls };
}

it("uploads each chunk and finishes with the whole-object hash", async () => {
  const { value, calls } = client();
  const progress = vi.fn();
  await expect(uploadNativeMedia(value, source(), ASSET, { chunkSize: 4, progress }))
    .resolves.toEqual(asset());
  const chunks = calls.filter(call => call.method === "native.media.chunk");
  expect(chunks.map(call => call.params.offset)).toEqual([0, 4, 8]);
  expect(Buffer.concat(chunks.map(call => Buffer.from(call.body!)))).toEqual(bytes);
  expect(calls.find(call => call.method === "native.media.finish")?.params).toEqual({
    upload: UPLOAD, sha256: whole, assetId: ASSET,
  });
  expect(progress).toHaveBeenLastCalledWith(bytes.length, bytes.length);
});

it("resumes at the daemon offset while hashing the local prefix", async () => {
  const { value, calls } = client(4);
  const read = vi.spyOn(source(), "read");
  const input = source();
  const spy = vi.spyOn(input, "read");
  await uploadNativeMedia(value, input, ASSET, { chunkSize: 4, resume: UPLOAD });
  expect(calls[0]).toMatchObject({
    method: "native.media.begin",
    params: { name: "clip.mov", bytes: bytes.length, mediaType: "video/quicktime", resume: UPLOAD },
  });
  expect(calls.filter(call => call.method === "native.media.chunk").map(call => call.params.offset))
    .toEqual([4, 8]);
  expect(spy.mock.calls.map(call => call[0])).toEqual([0, 4, 8]);
  expect(read).not.toHaveBeenCalled();
  expect(calls.find(call => call.method === "native.media.finish")?.params.sha256).toBe(whole);
});

it("resumes at an unaligned daemon offset without skipping or aborting", async () => {
  const { value, calls } = client(7);
  const input = source();
  const read = vi.spyOn(input, "read");
  const originalExchange = value.exchange.bind(value);
  let expected = 7;
  value.exchange = vi.fn(async (method: string, params: any, body?: Uint8Array) => {
    if (method === "native.media.chunk" && params.offset !== expected) {
      throw new EditorError("RANGE_NOT_SATISFIABLE", "offset does not match daemon");
    }
    const result = await originalExchange(method, params, body);
    expected = params.offset + body!.length;
    return result;
  }) as any;

  await expect(uploadNativeMedia(value, input, ASSET, { chunkSize: 4, resume: UPLOAD }))
    .resolves.toEqual(asset());
  expect(calls.filter(call => call.method === "native.media.chunk").map(call => call.params.offset))
    .toEqual([7]);
  expect(read.mock.calls.map(call => call[0])).toEqual([0, 4, 7]);
  expect(calls.some(call => call.method === "native.media.abort")).toBe(false);
});

it("does not abort an existing upload when its resume declaration is rejected", async () => {
  const abort = vi.fn(async () => null);
  const value = {
    async call(method: string) {
      if (method === "native.media.begin") {
        throw new EditorError("IDEMPOTENCY_CONFLICT", "different source");
      }
      if (method === "native.media.abort") return abort();
      throw new Error(`unexpected ${method}`);
    },
  } as unknown as Connection;
  await expect(uploadNativeMedia(value, source(), ASSET, { resume: UPLOAD }))
    .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  expect(abort).not.toHaveBeenCalled();
});

it("replays only finish after a lost acknowledgement on the same device", async () => {
  const first = client();
  const originalCall = first.value.call.bind(first.value);
  first.value.call = vi.fn(async (method: string, params: any) => {
    if (method === "native.media.finish") {
      Object.defineProperty(first.value, "connected", { value: false });
      throw new EditorError("UPSTREAM_UNAVAILABLE", "lost reply", true);
    }
    return originalCall(method, params);
  }) as any;
  const second = client();
  const reconnect = vi.fn(async () => second.value);
  await expect(uploadNativeMedia(first.value, source(), ASSET, { chunkSize: 4, reconnect }))
    .resolves.toEqual(asset());
  expect(reconnect).toHaveBeenCalledOnce();
  expect(second.calls.map(call => call.method)).toEqual(["native.media.finish"]);
});

it("rejects a finish receipt for different content and aborts the pending upload", async () => {
  const { value, calls } = client();
  const originalCall = value.call.bind(value);
  value.call = vi.fn(async (method: string, params: any) => {
    if (method === "native.media.finish") return { ...asset(), sha256: "0".repeat(64) };
    return originalCall(method, params);
  }) as any;
  await expect(uploadNativeMedia(value, source(), ASSET, { chunkSize: 4 }))
    .rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
  expect(calls.some(call => call.method === "native.media.abort" && call.params.upload === UPLOAD)).toBe(true);
});
