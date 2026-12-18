/**
 * What a migration left behind.
 *
 * The plan requires a new project to keep the hash of the original it came
 * from, the migrator's version and the mapping from each legacy object to the
 * native one it became, so a migration can be traced back and an interrupted
 * one can be restarted rather than continued from a half-finished state.
 *
 * A record is written in the same transaction as the project it describes, so
 * a project that exists always has its record and a record never points at a
 * project that does not. The source hash and migrator version together
 * identify a migration: the same pair produces the same result, so a repeat
 * request returns the project the first run produced instead of making a
 * second one.
 */
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { editorFailure } from "@ave/contracts";
import { ObjectMappingSchema, MIGRATOR_VERSION } from "./legacy-migrate.js";

export const MigrationRecordSchema = z.strictObject({
  /** The native project this migration produced. */
  project: z.uuid(),
  /** The hash of the legacy document that was read. */
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  /** Which migrator read it. A different version may read it differently. */
  migratorVersion: z.string().min(1).max(64),
  /** The legacy project and revision the document came from. */
  legacyProject: z.string().min(1).max(128),
  legacyRevision: z.string().min(1).max(128),
  /** What each legacy object became, or why it did not move. */
  mapping: z.array(ObjectMappingSchema).max(1_000_000),
  /** The comparison the plan requires a migration to report. */
  legacyFrames: z.int().nonnegative(),
  nativeFrames: z.int().nonnegative(),
  legacyCuts: z.array(z.int().nonnegative()).max(65536),
  nativeCuts: z.array(z.int().nonnegative()).max(65536),
  /** Audio length on each side, in samples at the sequence's own rate. */
  legacySamples: z.int().nonnegative(),
  nativeSamples: z.int().nonnegative(),
  /**
   * What each clip the user rendered in the legacy environment can no longer
   * do. It is stored with the record so a resumed migration reports the same
   * loss the first run did.
   */
  lostEditability: z.array(z.strictObject({
    subject: z.string().min(1).max(512),
    lost: z.string().min(1).max(2048),
  })).max(65536).default([]),
  /** Where the backup taken before this migration lives, and how much media it holds. */
  backupDirectory: z.string().min(1).max(4096),
  backupMedia: z.int().nonnegative(),
  createdAt: z.int(),
});

export type MigrationRecord = z.infer<typeof MigrationRecordSchema>;

export class MigrationRecordStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS native_migrations (
        project TEXT PRIMARY KEY REFERENCES native_projects(id),
        source_hash TEXT NOT NULL, migrator_version TEXT NOT NULL, doc TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS native_migrations_by_source
        ON native_migrations(source_hash, migrator_version);
    `);
  }

  /** The record for a native project, when it was produced by a migration. */
  forProject(project: string): MigrationRecord | undefined {
    const row = this.db.prepare("SELECT doc FROM native_migrations WHERE project=?")
      .get(project) as { doc: string } | undefined;
    return row ? MigrationRecordSchema.parse(JSON.parse(row.doc)) : undefined;
  }

  /** The project a previous migration of the same source produced. */
  forSource(sourceSha256: string, migratorVersion: string): MigrationRecord | undefined {
    const row = this.db.prepare(
      "SELECT doc FROM native_migrations WHERE source_hash=? AND migrator_version=? ORDER BY rowid DESC LIMIT 1",
    ).get(sourceSha256, migratorVersion) as { doc: string } | undefined;
    return row ? MigrationRecordSchema.parse(JSON.parse(row.doc)) : undefined;
  }

  /**
   * Record a migration. Called inside the transaction that registers the
   * project, so the record and the project appear together.
   */
  record(record: MigrationRecord): void {
    this.db.prepare("INSERT INTO native_migrations VALUES(?,?,?,?)")
      .run(record.project, record.sourceSha256, record.migratorVersion, JSON.stringify(record));
  }

  /**
   * The legacy conversation a migration came from.
   *
   * The history is read, never copied: the legacy messages are about objects
   * and revisions that no longer exist in the native project, so copying them
   * would put conclusions about a different work into the new one. Reading it
   * is what lets a reviewer see what was done before.
   */
  history(project: string, limit = 60): {
    legacyProject: string; branch: string | null;
    messages: { id: string; at: number; kind: string; text: string; tool?: string; status?: string; elapsedMs?: number }[];
    more: boolean;
  } | undefined {
    const record = this.forProject(project);
    if (!record) return undefined;
    // The messages are keyed by project and branch. The legacy project's own
    // branch is not recorded in the document, so the newest branch that has
    // messages is the one this history belongs to.
    const branchRow = this.db.prepare(
      "SELECT branch FROM messages WHERE project=? ORDER BY rowid DESC LIMIT 1",
    ).get(record.legacyProject) as { branch: string } | undefined;
    if (!branchRow) {
      return { legacyProject: record.legacyProject, branch: null, messages: [], more: false };
    }
    const rows = this.db.prepare(
      "SELECT doc FROM messages WHERE project=? AND branch=? ORDER BY rowid DESC LIMIT ?",
    ).all(record.legacyProject, branchRow.branch, limit + 1) as { doc: string }[];
    const parsed = rows.slice(0, limit).reverse().map(row => {
      const message = JSON.parse(row.doc) as {
        id: string; at: number; kind: string; text: string;
        tool?: string; status?: string; elapsedMs?: number;
      };
      return {
        id: message.id, at: message.at, kind: message.kind, text: message.text,
        ...(message.tool ? { tool: message.tool } : {}),
        ...(message.status ? { status: message.status } : {}),
        ...(message.elapsedMs !== undefined ? { elapsedMs: message.elapsedMs } : {}),
      };
    });
    return {
      legacyProject: record.legacyProject,
      branch: branchRow.branch,
      messages: parsed,
      more: rows.length > limit,
    };
  }

  /** Every record, oldest first, for a caller that audits migrations. */
  all(limit = 100): MigrationRecord[] {
    const rows = this.db.prepare("SELECT doc FROM native_migrations ORDER BY rowid LIMIT ?")
      .all(Math.min(1000, Math.max(1, limit))) as { doc: string }[];
    return rows.map(row => MigrationRecordSchema.parse(JSON.parse(row.doc)));
  }
}

/**
 * Whether an interrupted migration may be started again.
 *
 * The pair that identifies a migration is the source it read and the migrator
 * that read it. A migrator version this build does not have may read the same
 * document differently, so a record from one is refused rather than reused.
 */
export function resumable(record: MigrationRecord): boolean {
  if (record.migratorVersion !== MIGRATOR_VERSION) {
    editorFailure(
      "NEEDS_RECONCILIATION",
      `该迁移由版本 ${record.migratorVersion} 的迁移器产生，本机为 ${MIGRATOR_VERSION}；` +
      "重新迁移才能保证读法一致",
    );
  }
  return true;
}
