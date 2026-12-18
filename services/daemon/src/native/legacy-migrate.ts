/**
 * Migrating a legacy project to a native one.
 *
 * A migration produces a native project from a legacy document, and it keeps
 * the evidence needed to go back: the hash of the original, the migrator's
 * version, and the mapping from each legacy object to the native one it became.
 *
 * Three rules the plan states:
 *
 * - Nothing is written into the legacy directory. The migration reads a copy.
 * - A feature that cannot be carried across losslessly is not silently
 *   dropped. It is either left out of the native project with a record saying
 *   so, or the migration refuses until the user chooses.
 * - An approval granted on the legacy project is not inherited, and neither is
 *   a self-review conclusion.
 */
import { z } from "zod";
import { editorFailure } from "@ave/contracts";
import { analyseLegacy, type MigrationReport } from "./legacy-report.js";

export const MIGRATOR_VERSION = "1";

export const ObjectMappingSchema = z.strictObject({
  /** The legacy object's own identifier. */
  legacy: z.string().min(1),
  kind: z.enum(["media", "clip", "caption", "transition", "effect", "reference", "precision"]),
  /** The native object it became, or null when it was not carried across. */
  native: z.string().nullable(),
  /** Why it was not carried across, when it was not. */
  reason: z.string().optional(),
});
export type ObjectMapping = z.infer<typeof ObjectMappingSchema>;

export interface LegacyMigrationResult {
  readonly sourceSha256: string;
  readonly migratorVersion: string;
  readonly mapping: readonly ObjectMapping[];
  /** Entries the user must decide before the migration can complete. */
  readonly pending: readonly string[];
  /** Entries that cannot be carried across at all. */
  readonly dropped: readonly { subject: string; reason: string }[];
  /** True when a native project can be produced without losing anything. */
  readonly complete: boolean;
  /** The native snapshot, when the migration produced one. */
  readonly snapshot?: unknown;
}

/**
 * Plan a migration.
 *
 * This does not write a project. It decides what a migration would do, so a
 * user can see what they would lose before anything is created.
 */
export function planMigration(bytes: Uint8Array, sourceSha256: string): LegacyMigrationResult {
  const report: MigrationReport = analyseLegacy(bytes, sourceSha256);
  const mapping: ObjectMapping[] = [];
  const pending: string[] = [];
  const dropped: { subject: string; reason: string }[] = [];

  for (const entry of report.entries) {
    if (entry.category === "exact") {
      mapping.push({ legacy: entry.subject, kind: entry.kind, native: entry.subject });
      continue;
    }
    if (entry.category === "needs_choice") {
      // The user decides. Nothing is carried across until they do.
      mapping.push({
        legacy: entry.subject, kind: entry.kind, native: null,
        reason: entry.decision ?? entry.reason,
      });
      pending.push(entry.subject);
      continue;
    }
    // Unsupported features are recorded, never silently dropped.
    mapping.push({ legacy: entry.subject, kind: entry.kind, native: null, reason: entry.reason });
    dropped.push({ subject: entry.subject, reason: entry.reason });
  }

  return {
    sourceSha256,
    migratorVersion: MIGRATOR_VERSION,
    mapping,
    pending,
    dropped,
    // A migration is complete only when nothing needs a decision and nothing
    // was dropped. Anything else would be a silent loss.
    complete: pending.length === 0 && dropped.length === 0,
  };
}

/**
 * Whether a migration may proceed.
 *
 * A migration that would drop a feature or needs a decision does not proceed
 * on its own. The user either chooses, or keeps the legacy project.
 */
export function assertMigratable(result: LegacyMigrationResult): void {
  if (result.dropped.length) {
    editorFailure(
      "NEEDS_RECONCILIATION",
      `迁移会丢弃 ${result.dropped.length} 项无法转换的内容：` +
        result.dropped.map(item => item.subject).join("、") +
        "；未选择时保留旧工程，禁止静默丢弃",
    );
  }
  if (result.pending.length) {
    editorFailure(
      "NEEDS_RECONCILIATION",
      `迁移需要 ${result.pending.length} 项决定：` + result.pending.join("、"),
    );
  }
}

/**
 * Whether an interrupted migration can be resumed.
 *
 * A migration is identified by the source it read and the migrator that read
 * it. The same pair produces the same result, so an interrupted run can be
 * started again rather than continued from a partial state.
 */
export function canResume(sourceSha256: string, migratorVersion: string): boolean {
  return migratorVersion === MIGRATOR_VERSION && /^[a-f0-9]{64}$/.test(sourceSha256);
}
