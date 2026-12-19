/**
 * Disposable working directories for the native backend.
 *
 * A directory is recorded when it is created and released by name, so a
 * directory that was replaced or reused is never deleted by accident. The
 * journal lives in the same database as the projects, which means a restart can
 * clean up what an interrupted render left behind.
 */
import { lstat, mkdtemp, rm, rmdir } from "node:fs/promises";
import { basename, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

const kinds = ["render", "decode", "frame", "document", "inspect"] as const;
type Work = typeof kinds[number];
const disposable = new RegExp("^(" + kinds.join("|") + ")-[a-zA-Z0-9]{6}$");

async function identity(path: string) {
  const entry = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  return entry?.isDirectory() ? [entry.dev, entry.ino, entry.birthtimeNs].join("/") : null;
}

export class Staging {
  constructor(private readonly root: string, private readonly db: DatabaseSync) {
    db.exec("CREATE TABLE IF NOT EXISTS native_staging (name TEXT PRIMARY KEY, identity TEXT NOT NULL) STRICT");
    // A job request id is recorded once it has published, so a repeat can be
    // refused instead of publishing a second result for one approval.
    db.exec("CREATE TABLE IF NOT EXISTS native_jobs (request_id TEXT PRIMARY KEY, directory TEXT NOT NULL) STRICT");
  }

  /** Whether this request id has already published. */
  async repeatedJob(requestId: string): Promise<boolean> {
    return !!this.db.prepare("SELECT 1 FROM native_jobs WHERE request_id=?").get(requestId);
  }

  /** Record that a request id published. */
  async recordJob(requestId: string, directory: string): Promise<void> {
    this.db.prepare("INSERT OR IGNORE INTO native_jobs VALUES(?,?)").run(requestId, directory);
  }

  async create(kind: Work) {
    const path = await mkdtemp(join(this.root, kind + "-"));
    try {
      this.db.prepare("INSERT INTO native_staging VALUES (?, ?)").run(basename(path), await identity(path));
      return path;
    } catch (error) {
      await rmdir(path).catch(() => {});
      throw error;
    }
  }

  async release(path: string) {
    const name = basename(path);
    if (path !== join(this.root, name) || !disposable.test(name)) return;
    const row = this.db.prepare("SELECT identity FROM native_staging WHERE name=?").get(name) as
      | { identity: string }
      | undefined;
    if (!row) return;
    if (await identity(path) === row.identity) {
      await rm(path, { recursive: true, force: true, maxRetries: 3 });
    }
    this.db.prepare("DELETE FROM native_staging WHERE name=?").run(name);
  }

  /** Release every directory a previous process left behind. */
  async recover() {
    for (const { name } of this.db.prepare("SELECT name FROM native_staging").all()) {
      await this.release(join(this.root, String(name)));
    }
  }
}
