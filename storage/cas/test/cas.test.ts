import { chmod, link, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ContentAddressedStore, sha256Bytes } from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ave-cas-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("@ave/cas", () => {
  it.skipIf(process.platform === "win32")("refuses symbolic links even when the target has the correct bytes", async () => {
    const dir = await makeTempDir();
    const cas = new ContentAddressedStore(path.join(dir, "cas"));
    await cas.initialize();
    const bytes = Buffer.from("same");
    const ref = await cas.putBytes(bytes, "text/plain");
    const file = path.join(dir, "outside.txt");
    await writeFile(file, bytes, { mode: 0o400 });
    expect(await cas.verifyBlob(ref)).toBe(true);
    await rm(cas.pathFor(ref));
    await symlink(file, cas.pathFor(ref));
    expect(await cas.has(ref)).toBe(false);
    expect(await cas.verifyBlob(ref)).toBe(false);
    await expect(cas.verifyDerivative(ref)).rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
    await expect(cas.readBytes(ref)).rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
    await expect(cas.readChunk(ref, 0n, 2n)).rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
    await expect(cas.putBytes(bytes, "text/plain")).rejects.toThrow();
  });

  it("enforces the same sealed object and byte-count checks on whole and ranged reads", async () => {
    const dir = await makeTempDir();
    const cas = new ContentAddressedStore(path.join(dir, "cas"));
    await cas.initialize();
    const empty = await cas.putBytes(Buffer.alloc(0), "text/plain");
    expect(await cas.readBytes(empty)).toEqual(Buffer.alloc(0));
    await expect(cas.readChunk(empty, 0n, 1n)).rejects.toMatchObject({ code: "RANGE_NOT_SATISFIABLE" });
    const ref = await cas.putBytes(Buffer.from("two lines"), "text/plain");
    await expect(cas.readBytes({ ...ref, bytes: "1" })).rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
    await expect(cas.readBytes({ ...ref, bytes: "0" })).rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
    expect((await cas.readBytes(ref)).toString()).toBe("two lines");
    await chmod(cas.pathFor(ref), 0o600);
    await expect(cas.readBytes(ref)).rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
    await expect(cas.readChunk(ref, 1n, 1n)).rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
  });

  it("refuses an upload aliased to any existing file, even when it is writable", async () => {
    const dir = await makeTempDir();
    const cas = new ContentAddressedStore(path.join(dir, "cas"));
    await cas.initialize();
    const original = path.join(dir, "original");
    const bytes = Buffer.from("original");
    await writeFile(original, bytes);
    await link(original, cas.temporaryUploadPath("up"));
    await expect(cas.writeUploadChunk("up", 0n, Buffer.from("override"))).rejects.toThrow();
    expect(await readFile(original)).toEqual(bytes);
    await expect(cas.commitUpload("up", sha256Bytes(bytes), String(bytes.length), "text/plain")).rejects.toThrow();
    await expect(cas.writeUploadChunk("bad", -1n, bytes)).rejects.toThrow();
  });

  it("detects a same-size mutation before handing out any partial data", async () => {
    const dir = await makeTempDir();
    const cas = new ContentAddressedStore(path.join(dir, "cas"));
    await cas.initialize();
    const ref = await cas.putBytes(Buffer.from("original"), "text/plain");
    const file = cas.pathFor(ref);
    expect((await cas.readChunk(ref, 0n, 3n)).toString()).toBe("ori");
    await chmod(file, 0o600);
    await writeFile(file, "oriented");
    await chmod(file, 0o400);
    await expect(cas.readChunk(ref, 0n, 3n)).rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
  });

  it("never quarantines a linked object even if the same digest was also produced by a render", async () => {
    const dir = await makeTempDir();
    const cas = new ContentAddressedStore(path.join(dir, "cas"));
    await cas.initialize();
    const ref = await cas.putBytes(Buffer.from("derived"), "text/plain");
    const file = cas.pathFor(ref);
    const alias = path.join(dir, "original.mov");
    await link(file, alias);
    await chmod(file, 0o600);
    await writeFile(file, "changed");
    await chmod(file, 0o400);
    await expect(cas.verifyDerivative(ref)).rejects.toMatchObject({ code: "ARTIFACT_HASH_MISMATCH" });
    expect((await stat(file)).ino).toBe((await stat(alias)).ino);
    expect(await readFile(alias, "utf8")).toBe("changed");
  });

  it("commits chunked uploads, verifies hashes, and reads bounded ranges", async () => {
    const dir = await makeTempDir();
    const cas = new ContentAddressedStore(path.join(dir, "cas"));
    await cas.initialize();

    const part1 = Buffer.from("hello ");
    const part2 = Buffer.from("ave-cas!");
    const full = Buffer.concat([part1, part2]);
    const digest = sha256Bytes(full);

    await cas.writeUploadChunk("up-1", 0n, part1);
    await cas.writeUploadChunk("up-1", BigInt(part1.length), part2);
    const ref = await cas.commitUpload("up-1", digest, String(full.length), "application/octet-stream");
    expect(ref).toEqual({ sha256: digest, bytes: String(full.length), mediaType: "application/octet-stream" });
    expect(await cas.has(ref)).toBe(true);
    expect(await cas.verifyBlob(ref)).toBe(true);

    const slice = await cas.readChunk(ref, 6n, 100n);
    expect(slice.toString("utf8")).toBe("ave-cas!");
    await expect(cas.readChunk(ref, BigInt(full.length), 1n)).rejects.toThrow();

    await cas.removeTemporaryUpload("up-1");
  });

  it("rejects upload size/hash mismatches and detects tampered blobs", async () => {
    const dir = await makeTempDir();
    const cas = new ContentAddressedStore(path.join(dir, "cas"));
    await cas.initialize();

    const data = Buffer.from("immutable-bytes");
    await cas.writeUploadChunk("up-bad", 0n, data);
    await expect(
      cas.commitUpload("up-bad", "0".repeat(64), String(data.length), "video/mp4"),
    ).rejects.toThrow(/hash/i);
    await expect(
      cas.commitUpload("up-bad", sha256Bytes(data), "999", "video/mp4"),
    ).rejects.toThrow(/byte count/i);

    const ref = await cas.putBytes(data, "text/plain");
    const file = cas.pathFor(ref);
    const first = await stat(file);
    expect(first.mode & 0o222).toBe(0);
    const ref2 = await cas.putBytes(data, "text/plain");
    expect(ref2).toEqual(ref);
    expect((await stat(file)).ino).toEqual(first.ino);

    // Simulate external loss of integrity, including bypass of the read-only bit.
    await chmod(file, 0o600);
    await writeFile(file, Buffer.from("corrupted-bytes"));
    await expect(cas.putBytes(data, "text/plain")).rejects.toThrow(/integrity/i);
    expect(await cas.verifyBlob(ref)).toBe(false);
    await expect(cas.readBytes(ref)).rejects.toThrow(/integrity/i);
  });

  it("never removes an object the caller did not name as a candidate", async () => {
    // Original media lives in the same store and is referenced by a project
    // document, not by a snapshot blob, so it never appears in a reference
    // set. A collector that removed whatever it did not recognise would delete
    // a project's source material.
    const dir = await makeTempDir();
    const cas = new ContentAddressedStore(path.join(dir, "cas"));
    await cas.initialize();
    const original = await cas.putBytes(Buffer.from("original media"), "video/mp4");

    const collected = await cas.garbageCollect(new Set(), {});
    expect(collected.removedBlobs).toBe(0);
    expect(await cas.has(original)).toBe(true);
  });

  it("garbageCollect reclaims the named unreferenced blobs and expired temp files", async () => {
    const dir = await makeTempDir();
    const cas = new ContentAddressedStore(path.join(dir, "cas"));
    await cas.initialize();

    const keep = await cas.putBytes(Buffer.from("keep-me"), "text/plain");
    const drop = await cas.putBytes(Buffer.from("drop-me-12345"), "text/plain");
    await cas.writeUploadChunk("stale-up", 0n, Buffer.from("stale-temp"));

    const dry = await cas.garbageCollect(new Set([keep.sha256]), {
      dryRun: true,
      tempMaxAgeMs: 0,
      nowMs: Date.now() + 10_000,
      candidates: [drop.sha256],
    });
    expect(dry.removedBlobs).toBe(1);
    expect(dry.removedTempFiles).toBe(1);
    expect(await cas.has(drop)).toBe(true);

    const applied = await cas.garbageCollect(new Set([keep.sha256]), {
      tempMaxAgeMs: 0,
      nowMs: Date.now() + 10_000,
      candidates: [drop.sha256],
    });
    expect(applied.removedBlobs).toBe(1);
    expect(applied.removedTempFiles).toBe(1);
    expect(applied.reclaimedBytes).toBe(BigInt("drop-me-12345".length + "stale-temp".length));
    expect(await cas.has(keep)).toBe(true);
    expect(await cas.has(drop)).toBe(false);
    // If the dropped blob lived in its own 2-hex shard, the empty shard directory is removed
    if (drop.sha256.slice(0, 2) !== keep.sha256.slice(0, 2)) {
      const shardDir = path.dirname(cas.pathFor(drop));
      const { stat: statAsync } = await import("node:fs/promises");
      await expect(statAsync(shardDir)).rejects.toThrow();
    }
  });
});
