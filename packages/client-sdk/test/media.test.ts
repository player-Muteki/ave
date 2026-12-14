import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { BlobRef, Target } from "@ave/contracts";
import { download, type Connection } from "../src/index.js";

const target: Target = { kind: "job", id: "52d03d63-2725-4a38-bd81-347707da5803" };
const input = Buffer.from("a small verified film");
const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const expected = { mediaType: "video/mp4", sha256: hash(input), bytes: String(input.length) };
function source(ref: BlobRef = expected, abort?: () => void) {
  const exchange = vi.fn(async (method, { offset, length }) => {
    expect(method).toBe("download.chunk");
    const body = input.subarray(offset, offset + length);
    abort?.();
    return { result: { offset, length: body.length, sha256: hash(body), blob: ref }, body };
  });
  return { exchange } as unknown as Connection;
}
const prefix = (data: Uint8Array, bytes = 8) => ({
  bytes, read: vi.fn(async (at: number, length: number) => data.subarray(at, at + length)),
});

it("rehashes the local prefix using bounded memory and only fetches the outstanding suffix", async () => {
  const client = source();
  const partial = prefix(input);
  const out = [input.subarray(0, 8)];
  const progress = vi.fn();
  const ref = await download(client, target, async b => { out.push(Buffer.from(b)); },
    { expected, partial, progress, chunkSize: 3 });
  expect(ref).toEqual(expected);
  expect(partial.read.mock.calls).toEqual([[0, 3], [3, 3], [6, 2]]);
  expect(client.exchange).toHaveBeenNthCalledWith(1, "download.chunk", { target, offset: 8, length: 3 });
  expect(progress).toHaveBeenNthCalledWith(1, 8, input.length);
  expect(progress).toHaveBeenLastCalledWith(input.length, input.length);
  expect(Buffer.concat(out)).toEqual(input);
});

it("rejects corrupted or incomplete partial content and changes of media type", async () => {
  for (const partial of [prefix(Buffer.from("corrupt!")), prefix(Buffer.alloc(1)), prefix(input, 100), prefix(input, -1)]) {
    await expect(download(source(), target, async () => {}, { expected, partial }))
      .rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
  }
  const write = vi.fn(async () => {});
  await expect(download(source({ ...expected, mediaType: "audio/wav" }), target, write, { expected }))
    .rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
  expect(write).not.toHaveBeenCalled();
});

it("does not append a late network response after the user has cancelled", async () => {
  const controller = new AbortController();
  const write = vi.fn(async () => {});
  await expect(download(source(expected, () => controller.abort()), target, write, { expected, signal: controller.signal }))
    .rejects.toMatchObject({ code: "CANCELLED" });
  expect(write).not.toHaveBeenCalled();
});
