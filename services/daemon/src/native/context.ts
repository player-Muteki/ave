/**
 * The per-turn context a Pi session receives.
 *
 * It is data, not prose. Every entry names where it came from: a revision id,
 * an object id, a constraint id. A model that cites something the context does
 * not contain is citing something it invented, and the caller can check that
 * because the context is structured.
 *
 * The context is also bounded. A large project contributes a summary and a
 * cursor, not every object, so a turn costs the same whatever the project
 * size. Paging is bound to the revision the page was read from: once the
 * project moves, a cursor from the old revision is refused rather than
 * silently returning a page of a different project.
 */
import { z } from "zod";
import { editorFailure } from "@ave/contracts";
import type { CaptionCue, Clip, GraphicLayer, Snapshot } from "@ave/project-model";

/** What the user asked for, as the session understands it. */
export const TurnGoalSchema = z.strictObject({
  text: z.string().min(1).max(64_000),
  mode: z.enum(["plan", "edit"]),
});

/** A change a human made, with the revision it landed on. */
export const ManualChangeSchema = z.strictObject({
  revision: z.string().min(1),
  label: z.string().max(180),
  at: z.int(),
  objects: z.array(z.string().min(1)).max(4096),
});

/** A constraint, with the object or position it protects. */
export const ProtectionSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.enum(["lockTransform", "protectContent", "protectOutput"]),
  subject: z.string().min(1),
  /** Half-open range, as exact integers written as strings. */
  range: z.tuple([z.string(), z.string()]).optional(),
});

/** An opinion that has not been resolved, with where it came from. */
export const OpenNoteSchema = z.strictObject({
  id: z.string().min(1),
  text: z.string().max(16_384),
  subject: z.string().min(1).optional(),
  round: z.int().positive(),
});

export const BudgetSchema = z.strictObject({
  /** Remaining operations this turn may submit. */
  operations: z.int().nonnegative(),
  /** Remaining render seconds this turn may request. */
  renderSeconds: z.int().nonnegative(),
  /** How many candidates may be open at once. */
  candidates: z.int().nonnegative(),
  /** How many evidence frames a single inspection may return. */
  evidenceFrames: z.int().positive(),
});

export const TurnContextSchema = z.strictObject({
  goal: TurnGoalSchema,
  project: z.strictObject({
    id: z.string().min(1),
    name: z.string().max(180),
    version: z.int().positive(),
    revision: z.string().min(1),
    frames: z.string().regex(/^\d+$/),
    fps: z.tuple([z.int().positive(), z.int().positive()]),
    audioRate: z.int().positive(),
  }),
  candidate: z.strictObject({
    id: z.string().min(1),
    version: z.int().positive(),
    head: z.string().min(1),
    baseRevision: z.string().min(1),
    stale: z.boolean(),
  }),
  /** Changes a human made since the candidate was created. */
  manualChanges: z.array(ManualChangeSchema).max(256),
  /** Objects the user selected, if any. */
  selection: z.array(z.string().min(1)).max(8192),
  protections: z.array(ProtectionSchema).max(4096),
  openNotes: z.array(OpenNoteSchema).max(1024),
  budget: BudgetSchema,
  /** Total objects in the project, so the model knows a page is partial. */
  objectCount: z.int().nonnegative(),
});

export type TurnContext = z.infer<typeof TurnContextSchema>;
export type Protection = z.infer<typeof ProtectionSchema>;
export type ManualChange = z.infer<typeof ManualChangeSchema>;
export type OpenNote = z.infer<typeof OpenNoteSchema>;
export type Budget = z.infer<typeof BudgetSchema>;

/** A cursor bound to the revision the page was read from. */
export const CursorSchema = z.strictObject({
  revision: z.string().min(1),
  offset: z.int().nonnegative(),
  /** What the page contains, so a cursor cannot be used for another query. */
  scope: z.string().min(1).max(64),
});

export type Cursor = z.infer<typeof CursorSchema>;

export function makeCursor(revision: string, offset: number, scope: string): Cursor {
  return CursorSchema.parse({ revision, offset, scope });
}

/**
 * Check a cursor against the revision the caller is reading now.
 *
 * A cursor from an older revision is refused. Continuing it would return a
 * page of a project that no longer exists, and the model would read it as
 * though it were current.
 */
export function assertCursor(cursor: Cursor | undefined, revision: string, scope: string): number {
  if (!cursor) return 0;
  if (cursor.scope !== scope) {
    editorFailure("INVALID_ARGUMENT", `游标属于 ${cursor.scope}，不能用于 ${scope}`);
  }
  if (cursor.revision !== revision) {
    editorFailure(
      "REVISION_CONFLICT",
      `游标绑定修订 ${cursor.revision}，当前修订是 ${revision}；版本变化使旧游标失效`,
    );
  }
  return cursor.offset;
}

export interface Page<T> {
  readonly items: readonly T[];
  /** A cursor for the next page, or undefined when this is the last one. */
  readonly next?: Cursor;
  readonly total: number;
  readonly revision: string;
}

/** Page a list, returning a cursor bound to the revision it was read from. */
export function paginate<T>(
  items: readonly T[],
  revision: string,
  scope: string,
  cursor: Cursor | undefined,
  size: number,
): Page<T> {
  const offset = assertCursor(cursor, revision, scope);
  if (!Number.isInteger(size) || size < 1 || size > 4096) {
    editorFailure("INVALID_ARGUMENT", "分页大小超出 1 到 4096");
  }
  const page = items.slice(offset, offset + size);
  const nextOffset = offset + page.length;
  return {
    items: page,
    total: items.length,
    revision,
    ...(nextOffset < items.length ? { next: makeCursor(revision, nextOffset, scope) } : {}),
  };
}

export type PositionedObject =
  | (Clip & { readonly kind: "clip"; readonly trackId: string })
  | (CaptionCue & { readonly kind: "caption"; readonly trackId: string })
  | (GraphicLayer & { readonly kind: "layer"; readonly trackId: string });

/** Every complete positioned object in a snapshot, in a stable order. */
export function objectsOf(snapshot: Snapshot): PositionedObject[] {
  const objects: PositionedObject[] = [];
  for (const track of snapshot.sequence.tracks) {
    if (track.kind === "linked-av") {
      for (const clip of track.clips) {
        objects.push({ ...clip, kind: "clip", trackId: track.id });
      }
    } else if (track.kind === "caption") {
      for (const cue of track.cues) {
        objects.push({ ...cue, kind: "caption", trackId: track.id });
      }
    } else {
      for (const layer of track.layers) {
        objects.push({ ...layer, kind: "layer", trackId: track.id });
      }
    }
  }
  return objects.sort((a, b) => {
    const startA = BigInt(a.frames[0]);
    const startB = BigInt(b.frames[0]);
    if (startA !== startB) return startA < startB ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/** The constraints of a snapshot, as the context reports them. */
export function protectionsOf(snapshot: Snapshot): Protection[] {
  return snapshot.constraints.map(constraint => {
    if (constraint.kind === "protectOutput") {
      return {
        id: constraint.id ?? `protectOutput:${constraint.frames[0]}-${constraint.frames[1]}`,
        kind: constraint.kind,
        subject: "output",
        range: [String(constraint.frames[0]), String(constraint.frames[1])] as [string, string],
      };
    }
    const range = constraint.kind === "protectContent"
      ? [String(constraint.sourcePts[0]), String(constraint.sourcePts[1])] as [string, string]
      : undefined;
    return {
      id: constraint.id ?? `${constraint.kind}:${constraint.clipId}`,
      kind: constraint.kind,
      subject: constraint.clipId,
      ...(range ? { range } : {}),
    };
  });
}
