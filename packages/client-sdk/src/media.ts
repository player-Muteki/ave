import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { EditorError, editorFailure, type BlobRef, type Target, type Params } from "@ave/contracts";
import { MAX_BODY } from "@ave/protocol";
import type { Connection } from "./connection.js";

export type MediaSource = {
  name: string;
  bytes: number;
  read(offset: number, length: number): Promise<Uint8Array>;
};
export interface Flow {
  signal?: AbortSignal;
  progress?(sent: number, total: number): void;
  chunkSize?: number;
}
export type DownloadOptions = Flow & {
  expected?: BlobRef;
  partial?: Pick<MediaSource, "bytes" | "read">;
};
export type UploadOptions = Flow & {
  resume?: string;
  place?: boolean;
  started?(upload: string): void;
  /** Wait for a replacement transport to this same paired workstation. */
  reconnect?(): Promise<Connection>;
};
const hash = (body: Uint8Array) => bytesToHex(sha256(body));
const size = (flow: Flow) => Math.max(1, Math.min(MAX_BODY, Math.floor(flow.chunkSize ?? MAX_BODY)));
const mismatch = () => editorFailure("ARTIFACT_HASH_MISMATCH", "文件校验失败，请重新传输");
function check(flow: Flow) {
  if (flow.signal?.aborted) editorFailure("CANCELLED", "传输已取消");
}

export async function stageUpload(
  client: Connection, project: { project: string; version: number }, source: MediaSource, options: UploadOptions = {},
) {
  check(options);
  const { name, bytes } = source;
  const { upload, offset: start } = await client.call("upload.begin", {
    ...project, name, bytes, place: options.place ?? true, resume: options.resume,
  });
  try {
    options.started?.(upload);
    options.progress?.(start, bytes);
    const digest = sha256.create();
    for (let at = 0; at < bytes;) {
      check(options);
      const n = Math.min(size(options), (at < start ? start : bytes) - at);
      const data = await source.read(at, n);
      if (data.byteLength !== n) mismatch();
      digest.update(data);
      if (at >= start) {
        const { result } = await client.exchange("upload.chunk", { upload, offset: at, sha256: hash(data) }, data);
        if (result.offset !== at + n || result.upload !== upload) mismatch();
        options.progress?.(result.offset, bytes);
      }
      at += n;
    }
    check(options);
    return { upload, sha256: bytesToHex(digest.digest()) };
  } catch (err) {
    if (!(err instanceof EditorError && err.retryable)) await client.call("upload.abort", { upload }).catch(() => {});
    throw err;
  }
}

export async function upload(
  client: Connection, project: { project: string; version: number }, source: MediaSource, options: UploadOptions = {},
) {
  let resume = options.resume;
  let receipt: Params<"upload.finish"> | undefined;
  for (;;) {
    check(options);
    try {
      // Only interrupted chunks need a new upload.begin. If the final reply
      // was lost, replay the same digest-bound receipt without resending bytes.
      receipt ??= await stageUpload(client, project, source, {
        ...options, resume, started(id) { resume = id; options.started?.(id); },
      });
      return await client.call("upload.finish", receipt);
    } catch (error) {
      if (options.reconnect && !client.connected && error instanceof EditorError &&
          error.retryable && error.code === "UPSTREAM_UNAVAILABLE") {
        check(options);
        const next = await options.reconnect();
        if (next.access.key !== client.access.key || next.device !== client.device)
          editorFailure("PERMISSION_DENIED", "续传需要原配对设备和工作站");
        client = next;
        continue;
      }
      if (receipt && !(error instanceof EditorError && error.retryable))
        await client.call("upload.abort", { upload: receipt.upload }).catch(() => {});
      throw error;
    }
  }
}

export async function readChunk(client: Connection, request: Params<"download.chunk">, expected?: BlobRef) {
  const { result, body } = await client.exchange("download.chunk", request);
  const { blob, offset, length, sha256 } = result;
  if (offset !== request.offset || !length || length !== body.length || length > request.length ||
      !Number.isSafeInteger(Number(blob.bytes)) || offset + length > Number(blob.bytes) || sha256 !== hash(body) ||
      (expected && (expected.sha256 !== blob.sha256 || expected.bytes !== blob.bytes || expected.mediaType !== blob.mediaType)))
    mismatch();
  return { blob, body };
}

// One outstanding chunk per transfer bounds memory on weak links. A receiver must
// atomically publish its temporary file only after the whole-object digest matches.
export async function download(
  client: Connection, target: Target, write: (bytes: Uint8Array) => Promise<void>, flow: DownloadOptions = {},
) {
  let ref = flow.expected;
  const digest = sha256.create();
  let offset = 0;
  // The partial file is untrusted. Rehash it locally and bind every new
  // chunk to the expected content. Always ask the daemon for the suffix.
  const partial = flow.partial;
  if (partial) {
    if (!ref || !Number.isSafeInteger(partial.bytes) || partial.bytes < 0 || partial.bytes >= Number(ref.bytes))
      return mismatch();
    while (offset < partial.bytes) {
      check(flow);
      const length = Math.min(size(flow), partial.bytes - offset);
      const bytes = await partial.read(offset, length);
      if (bytes.byteLength !== length) mismatch();
      digest.update(bytes);
      offset += length;
    }
    flow.progress?.(offset, Number(ref.bytes));
  }
  do {
    check(flow);
    const { blob, body } = await readChunk(client, { target, offset, length: size(flow) }, ref);
    check(flow);
    ref = blob;
    digest.update(body);
    await write(body);
    offset += body.length;
    flow.progress?.(offset, Number(ref.bytes));
  } while (offset < Number(ref.bytes));
  check(flow);
  if (bytesToHex(digest.digest()) !== ref.sha256 || String(offset) !== ref.bytes) mismatch();
  return ref;
}
