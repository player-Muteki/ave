/**
 * P3 batch 3B: candidates.
 *
 * The plan's candidate lifecycle table is the specification. Every row is
 * checked here: two candidates from one base, one advancing while the other is
 * cancelled, a manual edit making a candidate stale, adoption producing a
 * revision parented on the working version, and undo returning to what the
 * user had.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import { NativeProjectService } from "../src/native/service.js";

const SHA = "a".repeat(64);
const FONT = "b".repeat(64);

const directories: string[] = [];
let root: string;
let cas: ContentAddressedStore;
let opened: { service: NativeProjectService; lease: { release(): void } };

function snapshot() {
  return {
    format: "ave",
    schemaVersion: 1,
    assets: [
      { id: "A", sha256: SHA, videoTimeBase: [1, 25], audioRate: 48000 },
      { id: "B", sha256: SHA, videoTimeBase: [1, 25], audioRate: 48000 },
    ],
    fonts: [{ id: "font", sha256: FONT }],
    sequence: {
      id: "seq-1",
      size: [1920, 1080],
      fps: [25, 1],
      audioRate: 48000,
      tracks: [
        {
          id: "main-av",
          kind: "linked-av",
          clips: [
            { id: "take-1", assetId: "A", sourcePts: [25, 75], frames: [0, 50] },
            { id: "take-2", assetId: "B", sourcePts: [10, 85], frames: [50, 125] },
          ],
        },
        {
          id: "captions",
          kind: "caption",
          cues: [{ id: "line-8", frames: [45, 60], text: "过了桥就到了", fontId: "font" }],
        },
      ],
    },
    constraints: [],
    annotations: [],
  };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-candidate-"));
  directories.push(root);
  cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
  opened = NativeProjectService.open(root, cas);
});

afterEach(async () => {
  opened.lease.release();
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

async function createProject() {
  return opened.service.create({ name: "候选", snapshot: snapshot() });
}

const moveCaption = (frames: [number, number]) => [{ op: "caption.move", cueId: "line-8", frames }];

describe("creating candidates", () => {
  it("a candidate starts from the working revision and does not change it", async () => {
    const view = await createProject();
    const { candidate, view: after } = await opened.service.createCandidate(view.project.id, 1, "节奏 A");
    expect(candidate.baseRevision).toBe(view.head.id);
    expect(candidate.head).toBe(view.head.id);
    expect(candidate.status).toBe("open");
    expect(candidate.version).toBe(1);
    // The working version is untouched.
    expect(after.project.version).toBe(1);
    expect(after.head.id).toBe(view.head.id);
  });

  it("two candidates from one base each keep their own head and version", async () => {
    const view = await createProject();
    const a = await opened.service.createCandidate(view.project.id, 1, "节奏 A");
    const b = await opened.service.createCandidate(view.project.id, 1, "节奏 B");
    expect(a.candidate.baseRevision).toBe(b.candidate.baseRevision);

    const editedA = await opened.service.editCandidate({
      project: view.project.id,
      candidate: a.candidate.id,
      requestId: "a-1",
      expectedVersion: a.candidate.version,
      operations: moveCaption([68, 96]),
    });
    // Candidate A advanced twice over; B is untouched.
    expect(editedA.candidate.version).toBe(2);
    expect(editedA.candidate.head).not.toBe(a.candidate.head);
    const stillB = opened.service.getCandidate(view.project.id, b.candidate.id);
    expect(stillB.version).toBe(1);
    expect(stillB.head).toBe(b.candidate.head);
  });
});

describe("a candidate never touches the working version", () => {
  it("editing a candidate leaves the working revision alone", async () => {
    const view = await createProject();
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "节奏 A");
    await opened.service.editCandidate({
      project: view.project.id,
      candidate: candidate.id,
      requestId: "a-1",
      expectedVersion: 1,
      operations: moveCaption([68, 96]),
    });
    const after = await opened.service.get(view.project.id);
    expect(after.project.version).toBe(1);
    expect(after.head.id).toBe(view.head.id);
    // The candidate shows the edit.
    const snapshot = await opened.service.candidateSnapshot(view.project.id, candidate.id);
    expect(snapshot.sequence.tracks.flatMap(t => (t.kind === "caption" ? t.cues : []))[0]!.frames).toEqual([68, 96]);
  });

  it("a candidate's version counter rejects a stale write", async () => {
    const view = await createProject();
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "节奏 A");
    await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "a-1",
      expectedVersion: 1, operations: moveCaption([68, 96]),
    });
    await expect(opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "a-2",
      expectedVersion: 1, operations: moveCaption([70, 98]),
    })).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
  });

  it("one candidate's progress does not invalidate another", async () => {
    const view = await createProject();
    const a = await opened.service.createCandidate(view.project.id, 1, "A");
    const b = await opened.service.createCandidate(view.project.id, 1, "B");
    await opened.service.editCandidate({
      project: view.project.id, candidate: a.candidate.id, requestId: "a-1",
      expectedVersion: 1, operations: moveCaption([68, 96]),
    });
    // B can still be edited at its own version.
    const editedB = await opened.service.editCandidate({
      project: view.project.id, candidate: b.candidate.id, requestId: "b-1",
      expectedVersion: 1, operations: moveCaption([70, 98]),
    });
    expect(editedB.candidate.version).toBe(2);
  });
});

describe("candidate request replay", () => {
  it("returns the original diff for a real edit and preserves a distinct no-op result", async () => {
    const view = await createProject();
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "A");
    const first = await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "real-edit",
      expectedVersion: 1, label: "移动字幕", operations: moveCaption([68, 96]),
    });
    expect(first.apply.diff.length).toBeGreaterThan(0);
    const replayed = await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "real-edit",
      expectedVersion: 2, label: "移动字幕", operations: moveCaption([68, 96]),
    });
    expect(replayed.replayed).toBe(true);
    expect(replayed.apply).toEqual(first.apply);
    expect(replayed.candidate.version).toBe(2);

    const noop = await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "no-op",
      expectedVersion: 2, operations: moveCaption([68, 96]),
    });
    expect(noop.replayed).toBe(false);
    expect(noop.apply.diff).toEqual([]);
    expect(noop.candidate.version).toBe(2);
    const noopReplay = await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "no-op",
      expectedVersion: 2, operations: moveCaption([68, 96]),
    });
    expect(noopReplay.replayed).toBe(true);
    expect(noopReplay.apply.diff).toEqual([]);
    const realAgain = await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "real-edit",
      expectedVersion: 2, label: "移动字幕", operations: moveCaption([68, 96]),
    });
    expect(realAgain.apply).toEqual(first.apply);
    expect(realAgain.candidate.version).toBe(2);
    await expect(opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "real-edit",
      expectedVersion: 2, label: "另一个标签", operations: moveCaption([68, 96]),
    })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });
});

describe("staleness", () => {
  it("reports a candidate as current while the working version has not moved", async () => {
    const view = await createProject();
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "A");
    const status = await opened.service.candidateStatus(view.project.id, candidate.id);
    expect(status.stale).toBe(false);
    expect(status.baseRevision).toBe(view.head.id);
    expect(status.workingRevision).toBe(view.head.id);
    expect(status.conflicts).toEqual([]);
  });

  it("reports what each side changed when the working version moved", async () => {
    const view = await createProject();
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "A");
    await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "a-1",
      expectedVersion: 1, operations: moveCaption([68, 96]),
    });
    // The user edits the working version while the candidate is open.
    const manual = await opened.service.edit({
      project: view.project.id, requestId: "manual-1",
      baseRevision: view.head.id, expectedVersion: 1,
      operations: [{ op: "clip.split", clipId: "take-2", atSourcePts: 35 }],
    });
    const status = await opened.service.candidateStatus(view.project.id, candidate.id);
    expect(status.stale).toBe(true);
    expect(status.workingRevision).toBe(manual.view.head.id);
    // The candidate is still readable and comparable, not discarded.
    expect(status.candidateChanges.length).toBeGreaterThan(0);
    expect(opened.service.getCandidate(view.project.id, candidate.id).status).toBe("open");
  });

  it("names the objects both sides changed", async () => {
    const view = await createProject();
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "A");
    // Both sides move the same caption.
    await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "a-1",
      expectedVersion: 1, operations: moveCaption([68, 96]),
    });
    await opened.service.edit({
      project: view.project.id, requestId: "manual-1",
      baseRevision: view.head.id, expectedVersion: 1,
      operations: moveCaption([70, 98]),
    });
    const status = await opened.service.candidateStatus(view.project.id, candidate.id);
    expect(status.stale).toBe(true);
    // The caption both sides moved is reported as a conflict.
    expect(status.conflicts.length).toBeGreaterThan(0);
  });
});

describe("adoption", () => {
  it("P1-04 rolls back a failed adoption and consumes a successful retry once", async () => {
    const view = await createProject();
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "A");
    const db = new DatabaseSync(join(root, "ave.sqlite"));
    try {
      db.exec("CREATE TRIGGER interrupt_adoption BEFORE UPDATE ON native_candidates BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
      const adopt = () => opened.service.adoptCandidate(view.project.id, candidate.id, 1, "adoption");
      await expect(adopt()).rejects.toThrow("interrupted");
      opened.lease.release();
      opened = NativeProjectService.open(root, cas);
      expect((await opened.service.get(view.project.id)).head.id).toBe(view.head.id);
      expect(opened.service.listCandidates(view.project.id)[0]?.status).toBe("open");
      db.exec("DROP TRIGGER interrupt_adoption");
      const adopted = await adopt();
      const retried = await adopt();
      expect(retried.view.head.id).toBe(adopted.view.head.id);
      expect(retried.view.project.version).toBe(2);
      expect(retried.candidate.status).toBe("adopted");
    } finally {
      db.close();
    }
  });

  it("produces a revision parented on the working version", async () => {
    const view = await createProject();
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "A");
    const edited = await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "a-1",
      expectedVersion: 1, operations: moveCaption([68, 96]),
    });
    const adopted = await opened.service.adoptCandidate(
      view.project.id, candidate.id, view.project.version, "adopt-1",
    );
    // The new working revision's parent is the working version before adoption.
    expect(adopted.view.head.parent).toBe(view.head.id);
    expect(adopted.view.project.version).toBe(2);
    expect(adopted.candidate.status).toBe("adopted");
    expect(adopted.candidate.adoptedAs).toBe(adopted.view.head.id);
    // The adopted content is what the candidate showed.
    const snapshot = await opened.service.snapshot(view.project.id);
    expect(snapshot.sequence.tracks.flatMap(t => (t.kind === "caption" ? t.cues : []))[0]!.frames).toEqual([68, 96]);
    void edited;
  });

  it("refuses to adopt a stale candidate instead of merging silently", async () => {
    const view = await createProject();
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "A");
    await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "a-1",
      expectedVersion: 1, operations: moveCaption([68, 96]),
    });
    const manual = await opened.service.edit({
      project: view.project.id, requestId: "manual-1",
      baseRevision: view.head.id, expectedVersion: 1,
      operations: [{ op: "clip.split", clipId: "take-2", atSourcePts: 35 }],
    });
    await expect(opened.service.adoptCandidate(
      view.project.id, candidate.id, manual.view.project.version, "adopt-1",
    )).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    // The working version is unchanged by the refused adoption.
    const after = await opened.service.get(view.project.id);
    expect(after.head.id).toBe(manual.view.head.id);
    // The candidate is still open, so the user can replay or discard it.
    expect(opened.service.getCandidate(view.project.id, candidate.id).status).toBe("open");
  });

  it("undoing an adoption returns to what the user had", async () => {
    const view = await createProject();
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "A");
    await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "a-1",
      expectedVersion: 1, operations: moveCaption([68, 96]),
    });
    const adopted = await opened.service.adoptCandidate(
      view.project.id, candidate.id, view.project.version, "adopt-1",
    );
    const undone = await opened.service.undo(view.project.id, adopted.view.project.version);
    // One step back is the whole adoption.
    expect(undone.head.id).toBe(view.head.id);
    const snapshot = await opened.service.snapshot(view.project.id);
    expect(snapshot.sequence.tracks.flatMap(t => (t.kind === "caption" ? t.cues : []))[0]!.frames).toEqual([45, 60]);
  });

  it("refuses to adopt twice", async () => {
    const view = await createProject();
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "A");
    await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "a-1",
      expectedVersion: 1, operations: moveCaption([68, 96]),
    });
    const adopted = await opened.service.adoptCandidate(view.project.id, candidate.id, 1, "adopt-1");
    await expect(opened.service.adoptCandidate(
      view.project.id, candidate.id, adopted.view.project.version, "adopt-2",
    )).rejects.toMatchObject({ code: "WORKFLOW_STATE" });
  });

  it("refuses to edit an adopted candidate", async () => {
    const view = await createProject();
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "A");
    await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "a-1",
      expectedVersion: 1, operations: moveCaption([68, 96]),
    });
    await opened.service.adoptCandidate(view.project.id, candidate.id, 1, "adopt-1");
    await expect(opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "a-2",
      expectedVersion: 2, operations: moveCaption([70, 98]),
    })).rejects.toMatchObject({ code: "WORKFLOW_STATE" });
  });
});

describe("discarding", () => {
  it("a discarded candidate can no longer be edited or adopted", async () => {
    const view = await createProject();
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "A");
    const discarded = await opened.service.discardCandidate(view.project.id, candidate.id);
    expect(discarded.status).toBe("discarded");
    await expect(opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "a-1",
      expectedVersion: 1, operations: moveCaption([68, 96]),
    })).rejects.toMatchObject({ code: "WORKFLOW_STATE" });
    await expect(opened.service.adoptCandidate(view.project.id, candidate.id, 1, "adopt-1"))
      .rejects.toMatchObject({ code: "WORKFLOW_STATE" });
  });

  it("discarding one candidate leaves another open", async () => {
    const view = await createProject();
    const a = await opened.service.createCandidate(view.project.id, 1, "A");
    const b = await opened.service.createCandidate(view.project.id, 1, "B");
    await opened.service.discardCandidate(view.project.id, a.candidate.id);
    expect(opened.service.getCandidate(view.project.id, b.candidate.id).status).toBe("open");
    // The working version was never touched by any of this.
    const after = await opened.service.get(view.project.id);
    expect(after.project.version).toBe(1);
  });
});

describe("collection", () => {
  it("keeps an open candidate's content", async () => {
    const view = await createProject();
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "A");
    await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "a-1",
      expectedVersion: 1, operations: moveCaption([68, 96]),
    });
    const collected = await opened.service.collectOrphans();
    expect(collected.removedBlobs).toBe(0);
    // The candidate is still readable.
    const snapshot = await opened.service.candidateSnapshot(view.project.id, candidate.id);
    expect(snapshot.sequence.tracks.flatMap(t => (t.kind === "caption" ? t.cues : []))[0]!.frames).toEqual([68, 96]);
  });

  it("keeps a discarded candidate's content until it is explicitly collected", async () => {
    const view = await createProject();
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "A");
    await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "a-1",
      expectedVersion: 1, operations: moveCaption([68, 96]),
    });
    await opened.service.discardCandidate(view.project.id, candidate.id);
    // A discarded candidate's revisions are still recorded, so nothing is
    // removed by collection. Removing them is a separate decision.
    const collected = await opened.service.collectOrphans();
    expect(collected.removedBlobs).toBe(0);
  });
});
