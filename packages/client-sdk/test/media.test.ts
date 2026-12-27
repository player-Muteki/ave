import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { Connection } from "@ave/client-sdk";
import { downloadNativeExport } from "../src/index.js";

const input = Buffer.from("a small verified film");
const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const expected = { mediaType: "video/mp4", sha256: hash(input), bytes: String(input.length) };

it("P7-05 downloads every native chunk bound to its approval and revision", async () => {
  const project = "11111111-1111-4111-8111-111111111111";
  const revision = "22222222-2222-4222-8222-222222222222";
  const digest = "a".repeat(64);
  const exchange = vi.fn(async (method, params: { offset: number; length: number }) => {
    expect(method).toBe("native.export.download");
    const body = input.subarray(params.offset, params.offset + params.length);
    return {
      result: {
        project, digest, revision, offset: params.offset, length: body.length,
        sha256: hash(body), blob: expected,
      },
      body,
    };
  });
  const client = { exchange } as unknown as Connection;
  const chunks: Buffer[] = [];
  const progress = vi.fn();
  const result = await downloadNativeExport(client, { project, digest }, async bytes => {
    chunks.push(Buffer.from(bytes));
  }, { expected, revision, chunkSize: 4, progress });
  expect(result).toEqual({ blob: expected, revision });
  expect(Buffer.concat(chunks)).toEqual(input);
  expect(exchange.mock.calls.map(call => call[1].offset)).toEqual([0, 4, 8, 12, 16, 20]);
  expect(exchange.mock.calls.at(-1)![1]).toMatchObject({ project, digest, offset: 20, length: 4 });
  expect(progress).toHaveBeenLastCalledWith(input.length, input.length);
});

it("P7-05 rejects a native chunk that changes its binding or bytes before writing", async () => {
  const project = "11111111-1111-4111-8111-111111111111";
  const revision = "22222222-2222-4222-8222-222222222222";
  const other = "33333333-3333-4333-8333-333333333333";
  const digest = "a".repeat(64);
  const body = input.subarray(0, 4);
  const valid = {
    project, digest, revision, offset: 0, length: body.length,
    sha256: hash(body), blob: expected,
  };
  const replies = [
    { result: { ...valid, project: other }, body },
    { result: { ...valid, digest: "b".repeat(64) }, body },
    { result: { ...valid, revision: other }, body },
    { result: { ...valid, offset: 1 }, body },
    { result: { ...valid, sha256: "0".repeat(64) }, body },
    { result: { ...valid, blob: { ...expected, mediaType: "audio/wav" } }, body },
    { result: valid, body: Buffer.from("evil") },
  ];
  for (const reply of replies) {
    const client = { exchange: vi.fn(async () => reply) } as unknown as Connection;
    const write = vi.fn(async () => {});
    await expect(downloadNativeExport(client, { project, digest }, write, {
      expected, revision, chunkSize: 4,
    })).rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
    expect(write).not.toHaveBeenCalled();
  }
});
