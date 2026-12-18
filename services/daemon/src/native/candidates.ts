/**
 * Candidates.
 *
 * A candidate is an isolated line of edits that does not touch the user's
 * working version. It records the working revision it was created from, keeps
 * its own revision chain and its own version counter, and only becomes part of
 * the working version when it is adopted.
 *
 * Three rules matter here. A candidate's progress must not invalidate another
 * candidate, so each one counts separately. The working version must not move
 * while a candidate is being built, and when it does the candidate is reported
 * as stale with what changed on both sides rather than merged silently. And
 * adopting produces a new revision whose parent is the working version at that
 * moment, so an adoption is one ordinary undoable step.
 */
import { z } from "zod";
import { editorFailure } from "@ave/contracts";
import type { DatabaseSync } from "node:sqlite";
import type { NativeRevision } from "./project-store.js";

export const CandidateSchema = z.strictObject({
  id: z.uuid(),
  project: z.uuid(),
  /** The branch the candidate belongs to. */
  branch: z.uuid(),
  name: z.string().min(1).max(180),
  /** The working revision this candidate was created from. */
  baseRevision: z.uuid(),
  /** The candidate's own head. It advances independently of the working version. */
  head: z.uuid(),
  parent: z.uuid().nullable(),
  /** Monotonic per candidate, so one candidate's progress never invalidates another. */
  version: z.int().positive(),
  status: z.enum(["open", "adopted", "discarded"]),
  createdAt: z.int(),
  updatedAt: z.int(),
  /** The revision an adoption produced, when it was adopted. */
  adoptedAs: z.uuid().nullable(),
});

export type Candidate = z.infer<typeof CandidateSchema>;

export interface StaleReport {
  readonly stale: boolean;
  /** The working revision the candidate was based on. */
  readonly baseRevision: string;
  /** The working revision now. */
  readonly workingRevision: string;
  /** Objects the working version changed since the base. */
  readonly workingChanges: readonly { id: string; frames: readonly [number, number] }[];
  /** Objects the candidate changed relative to the base. */
  readonly candidateChanges: readonly { id: string; frames: readonly [number, number] }[];
  /** Objects both sides touched. These need the user's decision. */
  readonly conflicts: readonly string[];
}

interface StoredRevision {
  readonly id: string;
  readonly parent: string | null;
  readonly blob: { sha256: string; bytes: string; mediaType: string };
}

/** Objects a revision changed relative to its parent, by reading both snapshots. */
export type ObjectReader = (revision: string) => Promise<{ id: string; frames: readonly [number, number] }[]>;

export class CandidateStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS native_candidates (
        id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES native_projects(id),
        updated INTEGER NOT NULL, doc TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS native_candidates_by_project ON native_candidates(project, updated DESC);
      CREATE TABLE IF NOT EXISTS native_candidate_revisions (
        id TEXT PRIMARY KEY, candidate TEXT NOT NULL REFERENCES native_candidates(id),
        created INTEGER NOT NULL, doc TEXT NOT NULL
      ) STRICT;
      -- A candidate's first revision is the working revision it was created
      -- from, which belongs to the project. Only revisions the candidate
      -- produces itself are recorded here, so two candidates from one base
      -- do not collide over a copy of the same revision.
      CREATE INDEX IF NOT EXISTS native_candidate_revisions_by_candidate
        ON native_candidate_revisions(candidate, created);
    `);
  }

  /**
   * Record a new candidate. Its head starts at the working revision it was
   * created from, which is not copied here: the project already owns it.
   */
  create(candidate: Candidate): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT INTO native_candidates VALUES(?,?,?,?)")
        .run(candidate.id, candidate.project, candidate.updatedAt, JSON.stringify(candidate));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  get(project: string, id: string): Candidate {
    const row = this.db.prepare("SELECT doc FROM native_candidates WHERE id=? AND project=?")
      .get(id, project) as { doc: string } | undefined;
    if (!row) editorFailure("NOT_FOUND", "候选不存在");
    return CandidateSchema.parse(JSON.parse(row.doc));
  }

  getById(id: string): Candidate {
    const row = this.db.prepare("SELECT doc FROM native_candidates WHERE id=?")
      .get(id) as { doc: string } | undefined;
    if (!row) editorFailure("NOT_FOUND", "候选不存在");
    return CandidateSchema.parse(JSON.parse(row.doc));
  }

  list(project: string): Candidate[] {
    const rows = this.db.prepare("SELECT doc FROM native_candidates WHERE project=? ORDER BY updated DESC")
      .all(project) as { doc: string }[];
    return rows.map(row => CandidateSchema.parse(JSON.parse(row.doc)));
  }

  /**
   * A revision of a candidate. A candidate that has not been edited yet still
   * points at the working revision it was created from, so the caller falls
   * back to the project store for that one.
   */
  revision(candidate: string, id: string): NativeRevision | undefined {
    const row = this.db.prepare("SELECT doc FROM native_candidate_revisions WHERE id=? AND candidate=?")
      .get(id, candidate) as { doc: string } | undefined;
    return row ? (JSON.parse(row.doc) as NativeRevision) : undefined;
  }

  /** Append a revision to a candidate and advance its own head and version. */
  append(candidate: Candidate, revision: NativeRevision, expectedVersion: number): Candidate {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.getById(candidate.id);
      if (current.version !== expectedVersion) {
        editorFailure("REVISION_CONFLICT", "候选已更新，请先同步最新版本");
      }
      const next: Candidate = {
        ...current,
        head: revision.id,
        parent: current.head,
        version: current.version + 1,
        updatedAt: Date.now(),
      };
      this.db.prepare("INSERT INTO native_candidate_revisions VALUES(?,?,?,?)")
        .run(revision.id, candidate.id, revision.createdAt, JSON.stringify(revision));
      this.db.prepare("UPDATE native_candidates SET updated=?, doc=? WHERE id=?")
        .run(next.updatedAt, JSON.stringify(next), candidate.id);
      this.db.exec("COMMIT");
      return next;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Mark a candidate adopted. The adoption itself is recorded by the caller. */
  markAdopted(id: string, adoptedAs: string): Candidate {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.getById(id);
      if (current.status !== "open") {
        editorFailure("WORKFLOW_STATE", `候选已是 ${current.status} 状态`);
      }
      const next: Candidate = { ...current, status: "adopted", adoptedAs, updatedAt: Date.now() };
      this.db.prepare("UPDATE native_candidates SET updated=?, doc=? WHERE id=?")
        .run(next.updatedAt, JSON.stringify(next), id);
      this.db.exec("COMMIT");
      return next;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  markDiscarded(id: string): Candidate {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.getById(id);
      if (current.status !== "open") {
        editorFailure("WORKFLOW_STATE", `候选已是 ${current.status} 状态`);
      }
      const next: Candidate = { ...current, status: "discarded", updatedAt: Date.now() };
      this.db.prepare("UPDATE native_candidates SET updated=?, doc=? WHERE id=?")
        .run(next.updatedAt, JSON.stringify(next), id);
      this.db.exec("COMMIT");
      return next;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Every revision blob a candidate references, so collection keeps an open candidate. */
  reachableBlobs(): { sha256: string; bytes: string; mediaType: string }[] {
    const rows = this.db.prepare("SELECT doc FROM native_candidate_revisions").all() as { doc: string }[];
    return rows.map(row => (JSON.parse(row.doc) as StoredRevision).blob);
  }
}

/**
 * Compare a candidate with the working version it was created from.
 *
 * A candidate is stale when the working version has moved since the candidate's
 * base. The report names what each side changed and which objects both sides
 * touched, so the user decides what happens next. Nothing is merged here.
 */
export async function staleReport(
  candidate: Candidate,
  workingRevision: string,
  readObjects: ObjectReader,
): Promise<StaleReport> {
  const workingChanges = await readObjects(workingRevision);
  const baseObjects = await readObjects(candidate.baseRevision);
  const candidateObjects = await readObjects(candidate.head);

  const baseIds = new Set(baseObjects.map(object => object.id));
  const changedOnWorking = workingChanges.filter(object => !baseIds.has(object.id) ||
    !baseObjects.some(base => base.id === object.id && sameFrames(base.frames, object.frames)));
  const changedOnCandidate = candidateObjects.filter(object => !baseIds.has(object.id) ||
    !baseObjects.some(base => base.id === object.id && sameFrames(base.frames, object.frames)));

  const workingIds = new Set(changedOnWorking.map(object => object.id));
  const conflicts = changedOnCandidate.filter(object => workingIds.has(object.id)).map(object => object.id).sort();

  return {
    stale: workingRevision !== candidate.baseRevision,
    baseRevision: candidate.baseRevision,
    workingRevision,
    workingChanges: changedOnWorking,
    candidateChanges: changedOnCandidate,
    conflicts,
  };
}

function sameFrames(a: readonly [number, number], b: readonly [number, number]): boolean {
  return a[0] === b[0] && a[1] === b[1];
}
