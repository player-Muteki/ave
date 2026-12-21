import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { EditorError, editorFailure, type BlobRef, type NativeV4Params, type NativeMediaAsset } from "@ave/contracts/native";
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
const hash = (body: Uint8Array) => bytesToHex(sha256(body));
const size = (flow: Flow) => Math.max(1, Math.min(MAX_BODY, Math.floor(flow.chunkSize ?? MAX_BODY)));
const mismatch = () => editorFailure("ARTIFACT_HASH_MISMATCH", "文件校验失败，请重新传输");
function check(flow: Flow) {
  if (flow.signal?.aborted) editorFailure("CANCELLED", "传输已取消");
}

export type NativeMediaSource = MediaSource & { readonly mediaType?: string };
export type NativeUploadOptions = Flow & {
  resume?: string;
  started?(upload: string): void;
  /** Wait for a replacement transport to this same paired workstation. */
  reconnect?(): Promise<Connection>;
};

/**
 * Upload bytes into daemon-owned temporary storage and register the verified
 * content as native media. The source name is metadata, never a server path.
 * Resume reads and hashes the local prefix but sends only the missing suffix.
 */
export async function uploadNativeMedia(
  client: Connection,
  source: NativeMediaSource,
  assetId: string,
  options: NativeUploadOptions = {},
): Promise<NativeMediaAsset> {
  if (!Number.isSafeInteger(source.bytes) || source.bytes <= 0 || source.bytes > 2 ** 43) {
    editorFailure("INVALID_ARGUMENT", "素材大小无效");
  }
  let resume = options.resume;
  let receipt: { upload: string; sha256: string } | undefined;

  const stage = async () => {
    let began = false;
    try {
      const begun = await client.call("native.media.begin", {
        name: source.name,
        bytes: source.bytes,
        ...(source.mediaType ? { mediaType: source.mediaType } : {}),
        ...(resume ? { resume } : {}),
      });
      began = true;
      const upload = begun.upload;
      resume = upload;
      options.started?.(upload);
      const start = begun.offset;
      if (!Number.isSafeInteger(start) || start < 0 || start > source.bytes) mismatch();
      options.progress?.(start, source.bytes);
      const digest = sha256.create();
      let acknowledged = start;
      for (let at = 0; at < source.bytes;) {
        check(options);
        // Resume offsets need not align with this session's chunk size. Read
        // the prefix in bounded pieces, but make the first sent chunk start at
        // exactly the daemon's acknowledged offset rather than skipping bytes.
        const length = Math.min(size(options), (at < start ? start : source.bytes) - at);
        const data = await source.read(at, length);
        if (data.byteLength !== length) mismatch();
        digest.update(data);
        if (at >= start) {
          const { result } = await client.exchange("native.media.chunk", {
            upload, offset: at, sha256: hash(data),
          }, data);
          if (result.upload !== upload || result.offset !== at + length) mismatch();
          acknowledged = result.offset;
          options.progress?.(acknowledged, source.bytes);
        }
        at += length;
      }
      check(options);
      if (acknowledged !== source.bytes) mismatch();
      return { upload, sha256: bytesToHex(digest.digest()) };
    } catch (error) {
      // A rejected resume declaration must not abort the existing server-side
      // upload. Once begin succeeded, an ordinary failure can clean up safely.
      if (began && !(error instanceof EditorError && error.retryable)) {
        await client.call("native.media.abort", { upload: resume! }).catch(() => {});
      }
      throw error;
    }
  };

  for (;;) {
    check(options);
    try {
      // If the final reply was lost, replay the digest-bound finish without
      // sending the bytes again. The daemon returns its original receipt.
      receipt ??= await stage();
      const asset = await client.call("native.media.finish", {
        upload: receipt.upload, sha256: receipt.sha256, assetId,
      });
      if (asset.id !== assetId || asset.sha256 !== receipt.sha256 || asset.bytes !== String(source.bytes)) {
        mismatch();
      }
      return asset;
    } catch (error) {
      if (options.reconnect && !client.connected && error instanceof EditorError &&
          error.retryable && error.code === "UPSTREAM_UNAVAILABLE") {
        check(options);
        const next = await options.reconnect();
        if (next.access.key !== client.access.key || next.device !== client.device) {
          editorFailure("PERMISSION_DENIED", "续传需要原配对设备和工作站");
        }
        client = next;
        continue;
      }
      if (receipt && !(error instanceof EditorError && error.retryable)) {
        await client.call("native.media.abort", { upload: receipt.upload }).catch(() => {});
      }
      throw error;
    }
  }
}

export type NativeDownloadOptions = Flow & {
  expected?: BlobRef;
  /** The revision the caller approved; a different one is never accepted. */
  revision?: string;
};

/**
 * Download an approved native delivery with every chunk bound to its approval.
 * The writer must stage into a temporary file and publish only after this
 * function returns: the whole-object digest is checked after the last chunk.
 */
export async function downloadNativeExport(
  client: Connection,
  target: { project: string; digest: string },
  write: (bytes: Uint8Array) => Promise<void>,
  flow: NativeDownloadOptions = {},
): Promise<{ blob: BlobRef; revision: string }> {
  let ref = flow.expected;
  let revision = flow.revision;
  const whole = sha256.create();
  let offset = 0;
  do {
    check(flow);
    const requested = size(flow);
    const { result, body } = await client.exchange("native.export.download", {
      ...target, offset, length: requested,
    });
    check(flow);
    const { blob } = result;
    if (result.project !== target.project || result.digest !== target.digest ||
        (revision !== undefined && result.revision !== revision) ||
        result.offset !== offset || !result.length || result.length !== body.length ||
        result.length > requested || !Number.isSafeInteger(Number(blob.bytes)) ||
        !Number.isSafeInteger(offset + result.length) || offset + result.length > Number(blob.bytes) ||
        result.sha256 !== hash(body) ||
        (ref && (ref.sha256 !== blob.sha256 || ref.bytes !== blob.bytes || ref.mediaType !== blob.mediaType))) {
      mismatch();
    }
    revision = result.revision;
    ref = blob;
    whole.update(body);
    await write(body);
    offset += body.length;
    flow.progress?.(offset, Number(ref.bytes));
  } while (offset < Number(ref!.bytes));
  check(flow);
  if (!ref || !revision || bytesToHex(whole.digest()) !== ref.sha256 || String(offset) !== ref.bytes) {
    mismatch();
  }
  return { blob: ref, revision };
}

/** Read one preview chunk for a streaming player as well as a full download. */
export async function readNativePreviewChunk(
  client: Connection,
  request: NativeV4Params<"native.preview.download">,
  flow: Pick<NativeDownloadOptions, "expected" | "revision"> = {},
) {
  const { result, body } = await client.exchange("native.preview.download", request);
  const { blob } = result;
  if (result.project !== request.project || result.id !== request.id || !result.revision ||
      (flow.revision !== undefined && result.revision !== flow.revision) ||
      result.offset !== request.offset || !result.length || result.length !== body.length ||
      result.length > request.length || !Number.isSafeInteger(Number(blob.bytes)) ||
      !Number.isSafeInteger(request.offset + result.length) ||
      request.offset + result.length > Number(blob.bytes) || result.sha256 !== hash(body) ||
      (flow.expected && (flow.expected.sha256 !== blob.sha256 ||
        flow.expected.bytes !== blob.bytes || flow.expected.mediaType !== blob.mediaType))) {
    mismatch();
  }
  return { blob, revision: result.revision, body };
}

/** Download a temporary preview with its own id, never an export digest. */
export async function downloadNativePreview(
  client: Connection,
  target: { project: string; id: string },
  write: (bytes: Uint8Array) => Promise<void>,
  flow: NativeDownloadOptions = {},
): Promise<{ blob: BlobRef; revision: string }> {
  let ref = flow.expected;
  let revision = flow.revision;
  const whole = sha256.create();
  let offset = 0;
  do {
    check(flow);
    const requested = size(flow);
    const chunk = await readNativePreviewChunk(client, {
      ...target, offset, length: requested,
    }, { ...(ref ? { expected: ref } : {}), ...(revision ? { revision } : {}) });
    check(flow);
    revision = chunk.revision;
    ref = chunk.blob;
    whole.update(chunk.body);
    await write(chunk.body);
    offset += chunk.body.length;
    flow.progress?.(offset, Number(ref.bytes));
  } while (offset < Number(ref!.bytes));
  check(flow);
  if (!ref || !revision || bytesToHex(whole.digest()) !== ref.sha256 || String(offset) !== ref.bytes) {
    mismatch();
  }
  return { blob: ref, revision };
}
