import { expect, it, vi } from "vitest";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { BlobRef, NativePreviewResult } from "@ave/contracts";
import { NativeLibrary, type NativeCall, type EventSource, type NativeProjectView } from "../src/native.js";
import { downloadNativePreview, readNativePreviewChunk } from "../src/media.js";
import type { Connection } from "../src/connection.js";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const REVISION = "22222222-2222-4222-8222-222222222222";
const PREVIEW = "33333333-3333-4333-8333-333333333333";
const OTHER = "44444444-4444-4444-8444-444444444444";
const hash = (body: Uint8Array) => bytesToHex(sha256(body));
const input = Buffer.from(Array.from({ length: 24 }, (_, index) => index));
const expected: BlobRef = { sha256: hash(input), bytes: String(input.length), mediaType: "image/png" };

function project(): NativeProjectView {
  return {
    id: PROJECT,
    name: "预览工程",
    version: 1,
    activeBranch: "55555555-5555-4555-8555-555555555555",
    branches: [{ id: "55555555-5555-4555-8555-555555555555", name: "主线", head: REVISION, fork: null }],
    revision: { id: REVISION, parent: null, contentHash: "a".repeat(64), label: "创建", createdAt: 1, actor: "owner" },
    canUndo: false,
    canRedo: false,
  };
}

function preview(): NativePreviewResult {
  return {
    id: PREVIEW,
    project: PROJECT,
    revision: REVISION,
    planDigest: "b".repeat(64),
    blob: expected,
    qa: { decodedFrames: 1, video: true, audio: false, duration: 0 },
    expiresAt: 2,
  };
}

it("binds renderPreview to the selected project and revision", async () => {
  const result = preview();
  const call = vi.fn(async (method: string) => {
    if (method === "native.preview.render") return result;
    throw new Error(`unexpected ${method}`);
  }) as unknown as NativeCall;
  const library = new NativeLibrary(call, vi.fn(async () => []) as unknown as EventSource);
  (library as unknown as { state: unknown }).state = {
    project: project(), candidates: [], stale: new Map(), viewport: {}, seq: 0, refetched: false,
  };
  await expect(library.renderPreview({ range: [0, 1], format: "png", burnCaptions: false })).resolves.toBe(result);
  expect(call).toHaveBeenCalledWith("native.preview.render", {
    project: PROJECT,
    revision: REVISION,
    range: [0, 1],
    format: "png",
    burnCaptions: false,
  });
});

it("creates and selects a project from registered media", async () => {
  const created = project();
  const params = {
    name: "原生工程", requestId: "create-1", size: [64, 48] as [number, number],
    fps: [30000, 1001] as [number, number], audioRate: 48000,
    assets: [{ id: "A", sha256: "a".repeat(64), bytes: "123", mediaType: "video/quicktime" }],
  };
  const call = vi.fn(async (method: string) => {
    if (method === "native.project.createFromMedia" || method === "native.project.get") return created;
    if (method === "native.candidate.list") return [];
    throw new Error(`unexpected ${method}`);
  }) as unknown as NativeCall;
  const library = new NativeLibrary(call, vi.fn(async () => []) as unknown as EventSource);
  await expect(library.createFromMedia(params)).resolves.toBe(created);
  expect(call).toHaveBeenCalledWith("native.project.createFromMedia", params);
  expect(library.snapshot.project?.id).toBe(PROJECT);
});

it("downloads every preview chunk with its own id and verifies the whole object", async () => {
  const exchange = vi.fn(async (method, params: { offset: number; length: number }) => {
    expect(method).toBe("native.preview.download");
    const body = input.subarray(params.offset, params.offset + params.length);
    return {
      result: {
        id: PREVIEW,
        project: PROJECT,
        revision: REVISION,
        offset: params.offset,
        length: body.length,
        sha256: hash(body),
        blob: expected,
      },
      body,
    };
  });
  const client = { exchange } as unknown as Connection;
  const chunks: Buffer[] = [];
  const progress = vi.fn();
  const result = await downloadNativePreview(client, { project: PROJECT, id: PREVIEW }, async bytes => {
    chunks.push(Buffer.from(bytes));
  }, { expected, revision: REVISION, chunkSize: 4, progress });
  expect(result).toEqual({ blob: expected, revision: REVISION });
  expect(Buffer.concat(chunks)).toEqual(input);
  expect(exchange.mock.calls.map(call => call[1].offset)).toEqual([0, 4, 8, 12, 16, 20]);
  expect(progress).toHaveBeenLastCalledWith(input.length, input.length);
});

it("rejects a preview chunk that changes its id, revision, binding or bytes before writing", async () => {
  const body = input.subarray(0, 4);
  const valid = {
    id: PREVIEW,
    project: PROJECT,
    revision: REVISION,
    offset: 0,
    length: body.length,
    sha256: hash(body),
    blob: expected,
  };
  const replies = [
    { result: { ...valid, id: OTHER }, body },
    { result: { ...valid, revision: OTHER }, body },
    { result: { ...valid, offset: 1 }, body },
    { result: { ...valid, sha256: "0".repeat(64) }, body },
    { result: { ...valid, blob: { ...expected, mediaType: "video/mp4" } }, body },
    { result: valid, body: Buffer.from("evil") },
  ];
  for (const reply of replies) {
    const client = { exchange: vi.fn(async () => reply) } as unknown as Connection;
    const write = vi.fn(async () => {});
    await expect(downloadNativePreview(client, { project: PROJECT, id: PREVIEW }, write, {
      expected, revision: REVISION, chunkSize: 4,
    })).rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
    expect(write).not.toHaveBeenCalled();
  }
});

it("reads an independent player range with the same preview and revision binding", async () => {
  const client = {
    exchange: vi.fn(async (method, params: { offset: number; length: number }) => {
      expect(method).toBe("native.preview.download");
      const body = input.subarray(params.offset, params.offset + params.length);
      return { result: {
        id: PREVIEW, project: PROJECT, revision: REVISION,
        offset: params.offset, length: body.length, sha256: hash(body), blob: expected,
      }, body };
    }),
  } as unknown as Connection;
  const chunk = await readNativePreviewChunk(client, {
    project: PROJECT, id: PREVIEW, offset: 4, length: 4,
  }, { expected, revision: REVISION });
  expect(Buffer.from(chunk.body)).toEqual(input.subarray(4, 8));
  expect(chunk.revision).toBe(REVISION);
  await expect(readNativePreviewChunk(client, {
    project: PROJECT, id: PREVIEW, offset: 8, length: 4,
  }, { expected, revision: OTHER })).rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
});
