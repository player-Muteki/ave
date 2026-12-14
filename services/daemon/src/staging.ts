import { lstat, mkdtemp, rm, rmdir } from "node:fs/promises";
import { basename, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

const kinds = ["model", "voice", "render", "document", "inspect", "frame", "catalog", "checkout"] as const;
type Work = typeof kinds[number];
const disposable = new RegExp("^(" + kinds.join("|") + ")-[a-zA-Z0-9]{6}$");

async function identity(path: string) {
  const entry = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  return entry?.isDirectory() ? [entry.dev, entry.ino, entry.birthtimeNs].join("/") : null;
}

/** Only disposable engine work is journaled here. Native editor checkouts,
 * uploads, CAS objects and project revisions have separate lifetimes. */
export class Staging {
  constructor(private readonly root: string, private readonly db: DatabaseSync) {
    db.exec("CREATE TABLE IF NOT EXISTS staging (name TEXT PRIMARY KEY, identity TEXT NOT NULL) STRICT");
  }

  async create(kind: Work) {
    const path = await mkdtemp(join(this.root, kind + "-"));
    try {
      this.db.prepare("INSERT INTO staging VALUES (?, ?)").run(basename(path), await identity(path));
      return path;
    } catch (error) {
      await rmdir(path).catch(() => {});
      throw error;
    }
  }

  async release(path: string) {
    const name = basename(path);
    if (path !== join(this.root, name) || !disposable.test(name)) return;
    const row = this.db.prepare("SELECT identity FROM staging WHERE name=?").get(name);
    if (!row) return;
    if (await identity(path) === row.identity) {
      await rm(path, { recursive: true, force: true, maxRetries: 3 });
    }
    this.db.prepare("DELETE FROM staging WHERE name=?").run(name);
  }

  // Call once under the writer lock, before scheduling recovered jobs.
  async recover() {
    for (const { name } of this.db.prepare("SELECT name FROM staging").all()) {
      await this.release(join(this.root, String(name)));
    }
  }
}
