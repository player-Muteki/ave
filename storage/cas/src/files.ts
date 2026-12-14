import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, type FileHandle } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { editorFailure } from "@ave/contracts";

export function integrityFailure(): never {
  return editorFailure("ARTIFACT_HASH_MISMATCH", "Stored content failed its integrity check");
}

export function fingerprint(info: BigIntStats) {
  return [info.dev, info.ino, info.size, info.mode, info.ctimeNs, info.mtimeNs].join("/");
}

export async function regularFile(file: string, write = false): Promise<FileHandle> {
  const info = await lstat(file, { bigint: true });
  if (!info.isFile() || (write && info.nlink !== 1n)) integrityFailure();
  const mode = (write ? constants.O_RDWR : constants.O_RDONLY) | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(file, mode);
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || info.ino !== opened.ino || info.dev !== opened.dev || (write && opened.nlink !== 1n))
      integrityFailure();
    return handle;
  } catch (e) {
    await handle.close();
    throw e;
  }
}

export async function syncDirectory(directory: string) {
  // Windows has no POSIX directory fsync. File data is still flushed there.
  if (process.platform === "win32") return;
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | (constants.O_NOFOLLOW ?? 0));
  try { await handle.sync(); }
  finally { await handle.close(); }
}

/** Flush every newly created link in a path before referencing it from WAL. */
export async function ensureDirectory(directory: string) {
  const target = resolve(directory);
  const first = await mkdir(target, { recursive: true, mode: 0o700 });
  if (!(await lstat(target)).isDirectory()) integrityFailure();
  if (first) {
    for (let dir = target; dir !== dirname(first); dir = dirname(dir)) await syncDirectory(dirname(dir));
  }
}

export async function sealFile(file: string) {
  const handle = await regularFile(file, true);
  try {
    await handle.chmod(0o400);
    await handle.sync();
  } finally {
    await handle.close();
  }
}
