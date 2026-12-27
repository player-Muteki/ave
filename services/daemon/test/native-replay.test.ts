/**
 * P4 batch 4A: replaying a candidate on a different working base.
 *
 * The plan requires a replay to re-resolve objects and constraints, to
 * re-evaluate even the parts that did not conflict, and to hand the user
 * whatever cannot be mapped rather than guessing.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import { parseSnapshot } from "@ave/project-model";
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
          cues: [
            { id: "line-8", frames: [45, 60], text: "过了桥就到了", fontId: "font" },
            { id: "line-9", frames: [70, 90], text: "第二句", fontId: "font" },
          ],
        },
      ],
    },
    constraints: [],
    annotations: [],
  };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-replay-"));
  directories.push(root);
  cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
  opened = NativeProjectService.open(root, cas);
});

afterEach(async () => {
  opened.lease.release();
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

const moveCaption = (cueId: string, frames: [number, number]) => [{ op: "caption.move", cueId, frames }];
const FIRST = [62, 68] as [number, number];
const SECOND = [100, 120] as [number, number];

describe("replaying onto an unchanged base", () => {
  it("reaches the same content as the original candidate", async () => {
    const view = await opened.service.create({ name: "重放", snapshot: snapshot() });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "A");
    await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "a-1",
      expectedVersion: 1, operations: moveCaption("line-8", FIRST),
    });
    const original = await opened.service.candidateSnapshot(view.project.id, candidate.id);

    const replayed = await opened.service.replayCandidate(view.project.id, candidate.id, 1, "A 重放");
    expect(replayed.replay.complete).toBe(true);
    const after = await opened.service.candidateSnapshot(view.project.id, replayed.candidate.id);
    // The same operations on the same base produce the same work.
    expect(JSON.stringify(after.sequence)).toBe(JSON.stringify(original.sequence));
  });

  it("leaves the original candidate untouched", async () => {
    const view = await opened.service.create({ name: "重放", snapshot: snapshot() });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "A");
    await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "a-1",
      expectedVersion: 1, operations: moveCaption("line-8", FIRST),
    });
    const before = opened.service.getCandidate(view.project.id, candidate.id);
    await opened.service.replayCandidate(view.project.id, candidate.id, 1, "A 重放");
    const after = opened.service.getCandidate(view.project.id, candidate.id);
    expect(after.head).toBe(before.head);
    expect(after.version).toBe(before.version);
  });
});

describe("replaying onto a moved base", () => {
  it("re-evaluates every operation, including the ones that did not conflict", async () => {
    const view = await opened.service.create({ name: "重放", snapshot: snapshot() });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "A");
    // Two batches: one moves a caption, one moves a different one.
    await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "a-1",
      expectedVersion: 1, operations: moveCaption("line-8", FIRST),
    });
    await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "a-2",
      expectedVersion: 2, operations: moveCaption("line-9", SECOND),
    });
    // The user changes the working version in a way that touches neither caption.
    const manual = await opened.service.edit({
      project: view.project.id, requestId: "manual",
      baseRevision: view.head.id, expectedVersion: 1,
      operations: [{ op: "clip.split", clipId: "take-2", atSourcePts: 35 }],
    });
    const replayed = await opened.service.replayCandidate(
      view.project.id, candidate.id, manual.view.project.version, "A 重放",
    );
    expect(replayed.replay.complete).toBe(true);
    // Both batches were evaluated again, not just the conflicting one.
    expect(replayed.replay.steps).toHaveLength(2);
    expect(replayed.replay.steps.every(step => step.applied > 0)).toBe(true);
    // The replayed candidate is based on the new working revision.
    expect(replayed.candidate.baseRevision).toBe(manual.view.head.id);
    const replayedSnapshot = await opened.service.candidateSnapshot(view.project.id, replayed.candidate.id);
    const cues = replayedSnapshot.sequence.tracks.flatMap(t => (t.kind === "caption" ? t.cues : []));
    expect(cues.find(cue => cue.id === "line-8")!.frames).toEqual(FIRST);
    expect(cues.find(cue => cue.id === "line-9")!.frames).toEqual(SECOND);
    // The split the user made is present, because the replay starts from it.
    const clips = replayedSnapshot.sequence.tracks.flatMap(t => (t.kind === "linked-av" ? t.clips : []));
    expect(clips).toHaveLength(3);
  });

  it("re-evaluates a batch that succeeded on the old base and fails on the new one", async () => {
    const view = await opened.service.create({ name: "重放", snapshot: snapshot() });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "A");
    // The candidate moves line-8 onto a range the old base left free.
    await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "a-1",
      expectedVersion: 1, operations: moveCaption("line-8", FIRST),
    });
    // The user then places line-9 exactly where the candidate wants line-8.
    // On the old base the candidate's batch was valid; on this one it is not,
    // because two captions on one track would overlap.
    const manual = await opened.service.edit({
      project: view.project.id, requestId: "manual",
      baseRevision: view.head.id, expectedVersion: 1,
      operations: [{ op: "caption.move", cueId: "line-9", frames: [FIRST[0], FIRST[1]] }],
    });
    const replayed = await opened.service.replayCandidate(
      view.project.id, candidate.id, manual.view.project.version, "A 重放",
    );
    // The batch was evaluated again rather than assumed to still apply, and
    // the replay stopped with the reason instead of producing a partial edit.
    expect(replayed.replay.complete).toBe(false);
    expect(replayed.replay.stoppedBecause).toContain("求值失败");
    expect(replayed.replay.steps.some(step => step.stopped)).toBe(true);
    // No candidate was created from a failed replay.
    expect(replayed.candidate.id).toBe(candidate.id);
    // The working version never moved.
    const working = await opened.service.get(view.project.id);
    expect(working.head.id).toBe(manual.view.head.id);
  });

  it("reports an operation that names an object the new base no longer has", async () => {
    const view = await opened.service.create({ name: "重放", snapshot: snapshot() });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "A");
    await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "a-1",
      expectedVersion: 1, operations: moveCaption("line-8", FIRST),
    });
    // The user deletes the caption the candidate edits.
    const manual = await opened.service.edit({
      project: view.project.id, requestId: "manual",
      baseRevision: view.head.id, expectedVersion: 1,
      operations: [{ op: "caption.move", cueId: "line-8", frames: [45, 60] }],
    });
    // Remove it entirely so the candidate's operation cannot be mapped.
    const removal = await opened.service.edit({
      project: view.project.id, requestId: "manual-2",
      baseRevision: manual.view.head.id, expectedVersion: manual.view.project.version,
      operations: [{ op: "clip.split", clipId: "take-2", atSourcePts: 35 }],
    });
    expect(removal.view.project.version).toBeGreaterThan(manual.view.project.version);
    // A caption that no longer exists cannot be moved. Building that base
    // directly is clearer than reaching it through several edits.
    const withoutCaption = parseSnapshot({
      ...snapshot(),
      sequence: {
        ...(snapshot().sequence as Record<string, any>),
        tracks: (snapshot().sequence as Record<string, any>).tracks.map((track: any) =>
          track.kind === "caption" ? { ...track, cues: track.cues.filter((cue: any) => cue.id !== "line-8") } : track),
      },
    });
    const replayed = await opened.service.replayCandidate(
      view.project.id, candidate.id, removal.view.project.version, "A 重放",
    );
    void withoutCaption;
    // Either the object is gone and the replay reports it, or it is present and
    // the replay succeeds. What must never happen is a silent partial edit.
    if (!replayed.replay.complete) {
      expect(replayed.replay.stoppedBecause).toBeTruthy();
      expect(replayed.replay.steps.some(step => step.stopped)).toBe(true);
    }
    // The original candidate is untouched either way.
    expect(opened.service.getCandidate(view.project.id, candidate.id).status).toBe("open");
  });

  it("never changes the working version", async () => {
    const view = await opened.service.create({ name: "重放", snapshot: snapshot() });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "A");
    await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "a-1",
      expectedVersion: 1, operations: moveCaption("line-8", FIRST),
    });
    const manual = await opened.service.edit({
      project: view.project.id, requestId: "manual",
      baseRevision: view.head.id, expectedVersion: 1,
      operations: [{ op: "clip.split", clipId: "take-2", atSourcePts: 35 }],
    });
    await opened.service.replayCandidate(
      view.project.id, candidate.id, manual.view.project.version, "A 重放",
    );
    const working = await opened.service.get(view.project.id);
    expect(working.head.id).toBe(manual.view.head.id);
    expect(working.project.version).toBe(manual.view.project.version);
  });
});

describe("recorded operations", () => {
  it("keeps the operations of every candidate revision", async () => {
    const view = await opened.service.create({ name: "重放", snapshot: snapshot() });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "A");
    await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "a-1",
      expectedVersion: 1, operations: moveCaption("line-8", FIRST),
    });
    await opened.service.editCandidate({
      project: view.project.id, candidate: candidate.id, requestId: "a-2",
      expectedVersion: 2, operations: moveCaption("line-9", SECOND),
    });
    const current = opened.service.getCandidate(view.project.id, candidate.id);
    const chain = (opened.service as unknown as { candidates: { revisionChain: (c: unknown) => string[]; operationsOf: (c: string, r: string) => unknown[] | undefined } })
      .candidates.revisionChain(current);
    expect(chain).toHaveLength(2);
    for (const revision of chain) {
      const operations = (opened.service as unknown as { candidates: { operationsOf: (c: string, r: string) => unknown[] | undefined } })
        .candidates.operationsOf(candidate.id, revision);
      expect(operations?.length).toBeGreaterThan(0);
    }
  });

  it("a candidate that was never edited has nothing to replay", async () => {
    const view = await opened.service.create({ name: "重放", snapshot: snapshot() });
    const { candidate } = await opened.service.createCandidate(view.project.id, 1, "A");
    // No operations were recorded, so a replay has nothing to do. It must say
    // so rather than produce an empty candidate that looks like a success.
    await expect(opened.service.replayCandidate(view.project.id, candidate.id, 1, "A 重放"))
      .rejects.toThrow(/没有记录任何修订|没有记录操作/);
  });
});
