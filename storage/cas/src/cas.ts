import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { editorFailure, type BlobRef } from "@ave/contracts";

export function sha256Json(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

export class ContentAddressedStore {
  private readonly objects: string;
  private readonly temporary: string;

  constructor(root: string) {
    this.objects = path.join(root, "objects");
    this.temporary = path.join(root, "temporary");
  }

  async initialize(): Promise<void> {
    await mkdir(this.objects, { recursive: true, mode: 0o700 });
    await mkdir(this.temporary, { recursive: true, mode: 0o700 });
  }

  async sizeOf(sha256: string): Promise<bigint> {
    const info = await stat(this.pathFor({ sha256 }));
    return BigInt(info.size);
  }

  pathFor(ref: Pick<BlobRef, "sha256">): string {
    if (!/^[0-9a-f]{64}$/.test(ref.sha256)) {
      editorFailure("INVALID_ARGUMENT", "Invalid content hash");
    }
    return path.join(this.objects, ref.sha256.slice(0, 2), `${ref.sha256.slice(2)}.blob`);
  }

  temporaryUploadPath(uploadId: string): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(uploadId)) {
      editorFailure("INVALID_ARGUMENT", "Invalid upload identifier");
    }
    return path.join(this.temporary, `${uploadId}.upload`);
  }

  async writeUploadChunk(uploadId: string, offset: bigint, bytes: Uint8Array): Promise<void> {
    const handle = await open(this.temporaryUploadPath(uploadId), "r+").catch(
      async (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT" || offset !== 0n) throw error;
        return open(this.temporaryUploadPath(uploadId), "wx", 0o600);
      },
    );
    try {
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
    const info = await stat(temporary).catch(() => null);
    if (!info?.isFile() || info.size.toString() !== expectedSize) {
      editorFailure(
        "ARTIFACT_HASH_MISMATCH",
        "The uploaded byte count does not match the declaration",
      );
    }
    const sha256 = await sha256File(temporary);
    if (sha256 !== expectedSha256) {
      editorFailure(
        "ARTIFACT_HASH_MISMATCH",
        "The uploaded content hash does not match the declaration",
      );
    }
    const ref: BlobRef = { sha256, bytes: expectedSize, mediaType };
    const staging = path.join(this.temporary, `${randomUUID()}.part`);
    try {
      await copyFile(temporary, staging, constants.COPYFILE_FICLONE);
      await this.commitTemporary(staging, ref);
    } finally {
      await rm(staging, { force: true });
    }
    return ref;
  }

  async has(ref: BlobRef): Promise<boolean> {
    const info = await stat(this.pathFor(ref)).catch(() => null);
    return info?.isFile() === true && info.size.toString() === ref.bytes;
  }

  async verifyBlob(ref: BlobRef): Promise<boolean> {
    const blobPath = this.pathFor(ref);
    const info = await stat(blobPath).catch(() => null);
    if (!info?.isFile() || info.size.toString() !== ref.bytes) return false;
    return (await sha256File(blobPath)) === ref.sha256;
  }

  async importFile(source: string, mediaType: string): Promise<BlobRef> {
    const sourceInfo = await stat(source).catch(() => null);
    if (!sourceInfo?.isFile()) {
      editorFailure("ASSET_NOT_FOUND", "The authorized source is not a regular file");
    }
    const temporary = path.join(this.temporary, `${randomUUID()}.part`);
    const digest = createHash("sha256");
    let bytes = 0n;
    try {
      const output = await open(temporary, "wx", 0o600);
      try {
        for await (const chunk of createReadStream(source)) {
          const data = chunk as Buffer;
          digest.update(data);
          bytes += BigInt(data.byteLength);
          await output.write(data);
        }
        await output.sync();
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
    return this.writeBytes(Buffer.from(`${JSON.stringify(value, null, 2)}\n`), "application/json");
  }

  async readJson<T = unknown>(ref: BlobRef): Promise<T> {
    const bytes = await this.readBytes(ref);
    return JSON.parse(bytes.toString("utf8")) as T;
  }

  async putBytes(bytes: Uint8Array, mediaType: string): Promise<BlobRef> {
    return this.writeBytes(bytes, mediaType);
  }

  async writeBytes(bytes: Uint8Array, mediaType: string): Promise<BlobRef> {
    const temporary = path.join(this.temporary, `${randomUUID()}.part`);
    try {
      const output = await open(temporary, "wx", 0o600);
      try {
        await output.write(bytes);
        await output.sync();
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
    const bytes = await readFile(this.pathFor(ref));
    if (
      bytes.byteLength.toString() !== ref.bytes ||
      sha256Bytes(bytes) !== ref.sha256
    ) {
      editorFailure("ARTIFACT_HASH_MISMATCH", "Stored content failed its integrity check");
    }
    return bytes;
  }

  async readChunk(ref: BlobRef, offset: bigint, length: bigint): Promise<Buffer> {
    return this.readRange(ref, offset, length);
  }

  async readRange(ref: BlobRef, offset: bigint, length: bigint): Promise<Buffer> {
    const size = BigInt(ref.bytes);
    if (offset < 0n || length <= 0n || offset >= size) {
      editorFailure("RANGE_NOT_SATISFIABLE", "The requested byte range is outside the asset");
    }
    const actualLength = length > size - offset ? size - offset : length;
    const handle = await open(this.pathFor(ref), "r");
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
      return bytes;
    } finally {
      await handle.close();
    }
  }

  async removeTemporaryUpload(uploadId: string): Promise<void> {
    return this.removeTemporary(uploadId);
  }

  async removeTemporary(uploadId: string): Promise<void> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(uploadId)) return;
    await rm(path.join(this.temporary, `${uploadId}.upload`), { force: true });
  }

  async garbageCollect(
    referencedSha256s: ReadonlySet<string>,
    options: { dryRun?: boolean; tempMaxAgeMs?: number; nowMs?: number } = {},
  ): Promise<{ removedBlobs: number; reclaimedBytes: bigint; removedTempFiles: number }> {
    const dryRun = options.dryRun ?? false;
    const tempMaxAgeMs = options.tempMaxAgeMs ?? 24 * 60 * 60 * 1000;
    const nowMs = options.nowMs ?? Date.now();
    let removedBlobs = 0;
    let reclaimedBytes = 0n;
    let removedTempFiles = 0;

    const shardEntries = await readdir(this.objects, { withFileTypes: true }).catch(() => []);
    for (const shard of shardEntries) {
      if (!shard.isDirectory() || !/^[0-9a-f]{2}$/.test(shard.name)) continue;
      const shardDir = path.join(this.objects, shard.name);
      const blobEntries = await readdir(shardDir, { withFileTypes: true }).catch(() => []);
      for (const entry of blobEntries) {
        if (!entry.isFile() || !entry.name.endsWith(".blob")) continue;
        const sha256 = `${shard.name}${entry.name.slice(0, -5)}`;
        if (!/^[0-9a-f]{64}$/.test(sha256) || referencedSha256s.has(sha256)) continue;
        const blobPath = path.join(shardDir, entry.name);
        const info = await stat(blobPath).catch(() => null);
        if (!info?.isFile()) continue;
        reclaimedBytes += BigInt(info.size);
        removedBlobs += 1;
        if (!dryRun) {
          await rm(blobPath, { force: true });
        }
      }
      if (!dryRun) {
        const remaining = await readdir(shardDir).catch(() => ["keep"]);
        if (remaining.length === 0) {
          await rm(shardDir, { recursive: true, force: true }).catch(() => {});
        }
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
    await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    try {
      await rename(temporary, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await rm(temporary, { force: true });
    }
  }
}
