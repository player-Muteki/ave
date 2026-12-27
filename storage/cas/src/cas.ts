import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, link, lstat, open, readdir, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { ensureDirectory, fingerprint, integrityFailure, regularFile, sealFile, syncDirectory } from "./files.js";
import path from "node:path";
import { EditorError, editorFailure, type BlobRef } from "@ave/contracts";

export function sha256Json(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function digestOf(handle: FileHandle): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of handle.createReadStream({ start: 0, autoClose: false })) hash.update(chunk);
  return hash.digest("hex");
}

export async function sha256File(filePath: string): Promise<string> {
  const handle = await regularFile(filePath);
  try { return await digestOf(handle); }
  finally { await handle.close(); }
}

const uploadName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export class ContentAddressedStore {
  private readonly objects: string;
  private readonly temporary: string;
  private readonly verified = new Map<string, string>();

  constructor(root: string) {
    this.objects = path.join(root, "objects");
    this.temporary = path.join(root, "temporary");
  }

  async initialize(): Promise<void> {
    await ensureDirectory(this.objects);
    await ensureDirectory(this.temporary);
  }

  pathFor(ref: Pick<BlobRef, "sha256">): string {
    if (!/^[0-9a-f]{64}$/.test(ref.sha256)) {
      editorFailure("INVALID_ARGUMENT", "Invalid content hash");
    }
    return path.join(this.objects, ref.sha256.slice(0, 2), `${ref.sha256.slice(2)}.blob`);
  }

  temporaryUploadPath(uploadId: string): string {
    if (!uploadName.test(uploadId)) {
      editorFailure("INVALID_ARGUMENT", "Invalid upload identifier");
    }
    return path.join(this.temporary, `${uploadId}.upload`);
  }

  async writeUploadChunk(uploadId: string, offset: bigint, bytes: Uint8Array): Promise<void> {
    if (offset < 0n || !bytes.length || offset + BigInt(bytes.length) > BigInt(Number.MAX_SAFE_INTEGER))
      editorFailure("RANGE_NOT_SATISFIABLE", "Invalid upload range");
    const handle = await regularFile(this.temporaryUploadPath(uploadId), true).catch(
      async (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT" || offset !== 0n) throw error;
        return open(this.temporaryUploadPath(uploadId), "wx", 0o600);
      },
    );
    try {
      if ((await handle.stat({ bigint: true })).size < offset)
        editorFailure("RANGE_NOT_SATISFIABLE", "Missing preceding upload bytes");
      let written = 0;
      while (written < bytes.byteLength) {
        const result = await handle.write(
          bytes,
          written,
          bytes.byteLength - written,
          Number(offset) + written,
        );
        if (!result.bytesWritten) {
          editorFailure("INTERNAL", "Unable to persist the upload chunk");
        }
        written += result.bytesWritten;
      }
      await handle.sync();
      if (offset === 0n) await syncDirectory(this.temporary);
    } finally {
      await handle.close();
    }
  }

  async commitUpload(
    uploadId: string,
    expectedSha256: string,
    expectedSize: string,
    mediaType: string,
  ): Promise<BlobRef> {
    const temporary = this.temporaryUploadPath(uploadId);
    const info = await lstat(temporary).catch(() => null);
    if (!info?.isFile() || info.nlink !== 1 || info.size.toString() !== expectedSize) {
      editorFailure(
        "ARTIFACT_HASH_MISMATCH",
        "The uploaded byte count does not match the declaration",
      );
    }
    const ref: BlobRef = { sha256: expectedSha256, bytes: expectedSize, mediaType };
    const staging = path.join(this.temporary, `${randomUUID()}.part`);
    try {
      await copyFile(temporary, staging, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
      if ((await lstat(staging)).size.toString() !== expectedSize || await sha256File(staging) !== expectedSha256)
        editorFailure("ARTIFACT_HASH_MISMATCH", "The uploaded content hash does not match the declaration");
      await this.commitTemporary(staging, ref);
    } finally {
      await rm(staging, { force: true });
    }
    return ref;
  }

  async has(ref: BlobRef): Promise<boolean> {
    const info = await lstat(this.pathFor(ref)).catch(() => null);
    return info?.isFile() === true && info.size.toString() === ref.bytes;
  }

  /** Hash on first use and after any inode or metadata change. Opening and
   * reading the same handle avoids a second name lookup on range reads. */
  private async verifiedHandle(ref: BlobRef, linked?: string) {
    const handle = await regularFile(this.pathFor(ref));
    try {
      const info = await handle.stat({ bigint: true });
      if (info.size.toString() !== ref.bytes || (info.mode & 0o222n) !== 0n) integrityFailure();
      if (linked) {
        const alias = await lstat(linked, { bigint: true });
        if (!alias.isFile() || alias.dev !== info.dev || alias.ino !== info.ino) integrityFailure();
      }
      const stamp = fingerprint(info);
      if (this.verified.get(ref.sha256) !== stamp) {
        if (await digestOf(handle) !== ref.sha256 || fingerprint(await handle.stat({ bigint: true })) !== stamp)
          integrityFailure();
        if (this.verified.size >= 4096) this.verified.delete(this.verified.keys().next().value!);
        this.verified.set(ref.sha256, stamp);
      }
      return { handle, stamp };
    } catch (e) {
      await handle.close();
      throw e;
    }
  }

  async verifyBlob(ref: BlobRef, linked?: string): Promise<boolean> {
    try {
      const { handle } = await this.verifiedHandle(ref, linked);
      await handle.close();
      return true;
    } catch { return false; }
  }

  /** Only for recomputable job output. Leave originals, aliases and files
   * with transient I/O failures alone. A damaged object would otherwise
   * block publishing a deterministic re-render under the same hash. */
  async verifyDerivative(ref: BlobRef): Promise<boolean> {
    const file = this.pathFor(ref);
    try {
      const before = await lstat(file, { bigint: true });
      try {
        const { handle } = await this.verifiedHandle(ref);
        await handle.close();
        return true;
      } catch (error) {
        if (!(error instanceof EditorError) || error.code !== "ARTIFACT_HASH_MISMATCH") throw error;
        const after = await lstat(file, { bigint: true });
        if (!after.isFile() || after.nlink !== 1n || fingerprint(after) !== fingerprint(before)) throw error;
        await rename(file, path.join(this.temporary, ref.sha256 + "." + randomUUID() + ".part"));
        this.verified.delete(ref.sha256);
        await syncDirectory(path.dirname(file));
        return false;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async importFile(source: string | FileHandle, mediaType: string): Promise<BlobRef> {
    const sourceInfo = await (typeof source === "string" ? stat(source) : source.stat()).catch(() => null);
    if (!sourceInfo?.isFile()) {
      editorFailure("ASSET_NOT_FOUND", "The authorized source is not a regular file");
    }
    const temporary = path.join(this.temporary, `${randomUUID()}.part`);
    const digest = createHash("sha256");
    let bytes = 0n;
    try {
      const output = await open(temporary, "wx", 0o600);
      try {
        const stream = typeof source === "string" ? createReadStream(source) : source.createReadStream({ autoClose: false });
        for await (const chunk of stream) {
          const data = chunk as Buffer;
          digest.update(data);
          bytes += BigInt(data.byteLength);
          await output.writeFile(data);
        }
      } finally {
        await output.close();
      }
      const ref: BlobRef = { sha256: digest.digest("hex"), bytes: bytes.toString(), mediaType };
      await this.commitTemporary(temporary, ref);
      return ref;
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  async writeJson(value: unknown): Promise<BlobRef> {
    return this.putBytes(Buffer.from(`${JSON.stringify(value, null, 2)}\n`), "application/json");
  }

  async putBytes(bytes: Uint8Array, mediaType: string): Promise<BlobRef> {
    const temporary = path.join(this.temporary, `${randomUUID()}.part`);
    try {
      const output = await open(temporary, "wx", 0o600);
      try {
        await output.writeFile(bytes);
      } finally {
        await output.close();
      }
      const ref: BlobRef = {
        sha256: sha256Bytes(bytes),
        bytes: bytes.byteLength.toString(),
        mediaType,
      };
      await this.commitTemporary(temporary, ref);
      return ref;
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  async readBytes(ref: BlobRef): Promise<Buffer> {
    // A replaced or unsealed object must fail before allocating a buffer.
    // Empty objects are valid here but do not contain a satisfiable byte range.
    return this.readVerified(ref, 0n, BigInt(ref.bytes));
  }

  async readChunk(ref: BlobRef, offset: bigint, length: bigint): Promise<Buffer> {
    const size = BigInt(ref.bytes);
    if (offset < 0n || length <= 0n || offset >= size) {
      editorFailure("RANGE_NOT_SATISFIABLE", "The requested byte range is outside the asset");
    }
    return this.readVerified(ref, offset, length > size - offset ? size - offset : length);
  }

  private async readVerified(ref: BlobRef, offset: bigint, actualLength: bigint) {
    const { handle, stamp } = await this.verifiedHandle(ref);
    try {
      const bytes = Buffer.alloc(Number(actualLength));
      let filled = 0;
      while (filled < bytes.length) {
        const position = offset + BigInt(filled);
        if (position > BigInt(Number.MAX_SAFE_INTEGER)) {
          editorFailure("RANGE_NOT_SATISFIABLE", "The byte offset cannot be represented exactly");
        }
        const { bytesRead } = await handle.read(bytes, filled, bytes.length - filled, Number(position));
        if (bytesRead === 0) {
          editorFailure("ARTIFACT_HASH_MISMATCH", "The stored artifact ended before its declared size");
        }
        filled += bytesRead;
      }
      if (fingerprint(await handle.stat({ bigint: true })) !== stamp) integrityFailure();
      return bytes;
    } finally {
      await handle.close();
    }
  }

  async removeTemporaryUpload(uploadId: string): Promise<void> {
    if (!uploadName.test(uploadId)) return;
    await rm(path.join(this.temporary, `${uploadId}.upload`), { force: true });
  }

  /**
   * Remove objects nothing references.
   *
   * The caller names the candidates. Scanning the whole store and deleting
   * whatever is not in `referencedSha256s` would delete original media: a
   * project's source material is referenced by a project document, not by a
   * snapshot blob, so it never appears in a snapshot's reference set. A
   * collector that removed it would destroy the very files it was asked to
   * tidy up.
   */
  async garbageCollect(
    referencedSha256s: ReadonlySet<string>,
    options: { dryRun?: boolean; tempMaxAgeMs?: number; nowMs?: number; candidates?: readonly string[] } = {},
  ): Promise<{ removedBlobs: number; reclaimedBytes: bigint; removedTempFiles: number }> {
    const dryRun = options.dryRun ?? false;
    const tempMaxAgeMs = options.tempMaxAgeMs ?? 24 * 60 * 60 * 1000;
    const nowMs = options.nowMs ?? Date.now();
    let removedBlobs = 0;
    let reclaimedBytes = 0n;
    let removedTempFiles = 0;

    // Only the named candidates are considered. Without a candidate list there
    // is nothing this collector may remove, because it cannot tell a published
    // snapshot from a project's source material.
    const candidates = (options.candidates ?? [])
      .filter(sha256 => /^[0-9a-f]{64}$/.test(sha256) && !referencedSha256s.has(sha256));
    for (const sha256 of candidates) {
      const shardDir = path.join(this.objects, sha256.slice(0, 2));
      const blobPath = path.join(shardDir, `${sha256.slice(2)}.blob`);
      const info = await stat(blobPath).catch(() => null);
      if (!info?.isFile()) continue;
      reclaimedBytes += BigInt(info.size);
      removedBlobs += 1;
      if (dryRun) continue;
      await rm(blobPath, { force: true });
      // An empty shard directory carries nothing; removing it keeps the store
      // from accumulating directories for content that is gone.
      const remaining = await readdir(shardDir).catch(() => ["keep"]);
      if (remaining.length === 0) {
        await rm(shardDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    const tempEntries = await readdir(this.temporary, { withFileTypes: true }).catch(() => []);
    for (const entry of tempEntries) {
      if (!entry.isFile() || (!entry.name.endsWith(".part") && !entry.name.endsWith(".upload"))) {
        continue;
      }
      const tempPath = path.join(this.temporary, entry.name);
      const info = await stat(tempPath).catch(() => null);
      if (!info?.isFile()) continue;
      if (nowMs - info.mtimeMs < tempMaxAgeMs) continue;
      reclaimedBytes += BigInt(info.size);
      removedTempFiles += 1;
      if (!dryRun) {
        await rm(tempPath, { force: true });
      }
    }

    return { removedBlobs, reclaimedBytes, removedTempFiles };
  }

  private async commitTemporary(temporary: string, ref: BlobRef): Promise<void> {
    const destination = this.pathFor(ref);
    await ensureDirectory(path.dirname(destination));
    // link(2) is an atomic create-if-absent. rename would replace the inode
    // already held by readers or linked into AVE's media directory.
    await sealFile(temporary);
    try {
      await link(temporary, destination);
      await syncDirectory(path.dirname(destination));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!(await lstat(destination)).isFile() || !(await this.verifyBlob(ref))) {
        editorFailure("ARTIFACT_HASH_MISMATCH", "Existing content failed its integrity check");
      }
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
