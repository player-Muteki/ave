/**
 * P3 batch 3D: the sidebar session backed by the daemon.
 *
 * The plan requires that the local state holds only an uncommitted gesture,
 * that releasing forms one request, and that a failure returns the view to
 * the version the daemon confirmed. The confirmed view is the project
 * metadata plus the snapshot at exactly that revision, so the cues on screen
 * always come from the daemon, never from a local copy of what was sent.
 */
import { describe, expect, it, vi } from "vitest";
import { daemonSession, parseCaptionSnapshot, CONNECTED_OPERATIONS } from "../src/cut/daemon-session.js";
import { moveCaption, addCaption, canonicalOperationId } from "../src/cut/operations.js";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const REV_A = "22222222-2222-4222-8222-222222222222";
const REV_B = "33333333-3333-4333-8333-333333333333";

function project(version = 1, revision = REV_A) {
  return {
    id: PROJECT, name: "基准 A", version, activeBranch: "b",
    branches: [{ id: "b", name: "主线", head: revision, fork: null }],
    revision: { id: revision, parent: null, contentHash: "a".repeat(64), label: "创建", createdAt: 1, actor: "owner" },
    canUndo: false, canRedo: false,
  };
}

type Cue = [id: string, frames: [number, number], text: string];
function snapshotText(cues: Cue[], fps: [number, number] = [25, 1]) {
  return JSON.stringify({
    format: "ave", schemaVersion: 1, assets: [],
    fonts: [{ id: "font", sha256: "b".repeat(64) }],
    sequence: {
      id: "seq", size: [32, 18], fps, audioRate: 48000,
      tracks: [{ id: "captions", kind: "caption",
        cues: cues.map(([id, frames, text]) => ({ id, frames, text, fontId: "font" })) }],
    },
    constraints: [], annotations: [],
  });
}

// The daemon's snapshot at REV_A shows the cue at [0, 25]; the gesture below
// sends [68, 96]; the snapshot the daemon serves at REV_B shows [70, 98].
// The three differ on purpose: the view must follow the daemon, not the sent
// operations and not the previously confirmed cues.
const CUES_A: Cue[] = [["line-8", [0, 25], "第八行"]];
const CUES_B: Cue[] = [["line-8", [70, 98], "第八行"]];

function harness(overrides: Partial<Record<string, unknown>> = {}) {
  const calls: { method: string; params: any }[] = [];
  const snapshots = new Map<string, string>([[REV_A, snapshotText(CUES_A)], [REV_B, snapshotText(CUES_B)]]);
  const call = vi.fn(async (method: string, params: any) => {
    calls.push({ method, params });
    if (method === "native.project.get") return project();
    if (method === "native.project.snapshot") {
      const text = snapshots.get(params.revision);
      if (text === undefined) throw new Error("没有这个修订");
      return text;
    }
    if (method === "native.project.edit") return {
      project: project(2, REV_B), diff: [], affected: [], created: [], replayed: false,
    };
    if (method === "native.project.navigate") return project(2, REV_B);
    if (method === "native.candidate.create") return { id: "candidate-a", name: params.name, baseRevision: REV_A, head: REV_A, version: 1, status: "open", adoptedAs: null };
    if (method === "native.candidate.adopt") return project(3, REV_B);
    throw new Error(`unexpected ${method}`);
  });
  return { session: daemonSession(call as never, PROJECT), call, calls, snapshots };
}

const gesture = (operations: unknown[]) => ({ kind: "caption.move", id: "line-8", operations });
const methods = (calls: { method: string }[]) => calls.map(entry => entry.method);

describe("a gesture is local until it is released", () => {
  it("sends nothing while the user is dragging", async () => {
    const { session, calls } = harness();
    await session.refresh();
    session.begin(gesture(moveCaption("line-8", 68, 96)));
    session.move({ preview: { start: 70, end: 98 } });
    // Only reads so far: the project and its snapshot. No edit.
    expect(methods(calls)).toEqual(["native.project.get", "native.project.snapshot"]);
    // The gesture is visible locally.
    expect(session.read().gesture).toBeDefined();
    expect(session.read().preview).toEqual({ start: 70, end: 98 });
    // Nothing is committed.
    expect(session.read().confirmed!.version).toBe(1);
  });

  it("abandoning a gesture sends nothing and leaves no trace", async () => {
    const { session, calls } = harness();
    await session.refresh();
    session.begin(gesture(moveCaption("line-8", 68, 96)));
    session.cancel();
    expect(session.read().gesture).toBeUndefined();
    expect(session.read().preview).toBeUndefined();
    expect(methods(calls)).toEqual(["native.project.get", "native.project.snapshot"]);
  });

  it("releasing forms exactly one request", async () => {
    const { session, calls } = harness();
    await session.refresh();
    session.begin(gesture(moveCaption("line-8", 68, 96)));
    await session.commit();
    const edits = calls.filter(entry => entry.method === "native.project.edit");
    expect(edits).toHaveLength(1);
    // The request names the version the user was looking at.
    expect(edits[0]!.params.baseRevision).toBe(REV_A);
    expect(edits[0]!.params.expectedVersion).toBe(1);
    expect(edits[0]!.params.operations).toEqual([{ op: "caption.move", cueId: "line-8", frames: [68, 96] }]);
    expect(edits[0]!.params.requestId).toMatch(/^sidebar-/);
  });

  it("the committed version and its cues come from the daemon", async () => {
    const { session, calls } = harness();
    await session.refresh();
    session.begin(gesture(moveCaption("line-8", 68, 96)));
    await session.commit();
    expect(session.read().confirmed!.version).toBe(2);
    expect(session.read().confirmed!.revision.id).toBe(REV_B);
    // The gesture is gone once it is committed.
    expect(session.read().gesture).toBeUndefined();
    expect(session.read().preview).toBeUndefined();
    // The snapshot was read at the revision the edit returned, not at the old
    // head and not derived from the sent operations.
    const reads = calls.filter(entry => entry.method === "native.project.snapshot");
    expect(reads.at(-1)!.params.revision).toBe(REV_B);
    // The daemon's snapshot says [70, 98]; the sidebar sent [68, 96] and used
    // to show [0, 25]. Only the daemon's answer may appear.
    expect(session.read().cues!.map(cue => cue.frames)).toEqual([[70, 98]]);
  });
});

describe("the confirmed view is the daemon's snapshot", () => {
  it("loads the real cue ids, frames and frame rate on refresh", async () => {
    const { session } = harness();
    await session.refresh();
    expect(session.read().cues).toEqual([
      { id: "line-8", trackId: "captions", frames: [0, 25], text: "第八行", fontId: "font" },
    ]);
    expect(session.read().fps).toBe(25);
    // One second of ruler at minimum, so a short cue can still be dragged.
    expect(session.read().durationFrames).toBe(25);
    expect(session.read().duration).toBe(1);
  });

  it("fails closed when the snapshot is not a readable .ave document", async () => {
    const call = vi.fn(async (method: string) => {
      if (method === "native.project.get") return project();
      if (method === "native.project.snapshot") return "{not json";
      throw new Error(`unexpected ${method}`);
    });
    const session = daemonSession(call as never, PROJECT);
    await session.refresh();
    expect(session.read().confirmed).toBeUndefined();
    expect(session.read().cues).toBeUndefined();
    expect(session.read().error).toContain("JSON");
  });

  it("keeps the last confirmed view when a refresh cannot reach the daemon", async () => {
    const { session, call } = harness();
    await session.refresh();
    call.mockImplementation(async () => { throw new Error("连接中断"); });
    await session.refresh();
    expect(session.read().confirmed!.version).toBe(1);
    expect(session.read().cues!.map(cue => cue.frames)).toEqual([[0, 25]]);
    expect(session.read().error).toContain("连接中断");
  });
});

describe("a failed submission", () => {
  it("drops the gesture and restores the daemon's version and cues", async () => {
    const call = vi.fn(async (method: string, params: any) => {
      if (method === "native.project.get") return project();
      if (method === "native.project.snapshot") return snapshotText(CUES_A);
      if (method === "native.project.edit") throw new Error("基线已失效");
      throw new Error(`unexpected ${method}`);
    });
    const session = daemonSession(call as never, PROJECT);
    await session.refresh();
    session.begin(gesture(moveCaption("line-8", 68, 96)));
    session.move({ preview: { start: 70, end: 98 } });
    const result = await session.commit();
    expect(result).toBeUndefined();
    // Nothing local is kept.
    expect(session.read().gesture).toBeUndefined();
    expect(session.read().preview).toBeUndefined();
    // The view is what the daemon says, not what the user dragged to.
    expect(session.read().confirmed!.version).toBe(1);
    expect(session.read().cues!.map(cue => cue.frames)).toEqual([[0, 25]]);
    expect(session.read().error).toContain("基线已失效");
  });

  it("keeps the last confirmed version when the daemon cannot be reached", async () => {
    // The first fetch works; every later one fails, so the restore after a
    // failed submission cannot reach the daemon either.
    let online = true;
    const call = vi.fn(async (method: string) => {
      if (!online) throw new Error("连接中断");
      if (method === "native.project.get") return project();
      if (method === "native.project.snapshot") return snapshotText(CUES_A);
      if (method === "native.project.edit") { online = false; throw new Error("基线已失效"); }
      throw new Error(`unexpected ${method}`);
    });
    const session = daemonSession(call as never, PROJECT);
    await session.refresh();
    session.begin(gesture(moveCaption("line-8", 68, 96)));
    await session.commit();
    // The restore also failed, so the last confirmed version stands rather
    // than the sidebar inventing one.
    expect(session.read().confirmed!.version).toBe(1);
    expect(session.read().confirmed!.revision.id).toBe(REV_A);
    expect(session.read().cues!.map(cue => cue.frames)).toEqual([[0, 25]]);
  });

  it("refuses an operation that is not connected", async () => {
    const { session, calls } = harness();
    await session.refresh();
    session.begin(gesture([{ op: "sequence.transition", between: ["a", "b"] }]));
    const result = await session.commit();
    expect(result).toBeUndefined();
    expect(session.read().error).toContain("尚未接通");
    // Nothing was sent.
    expect(calls.filter(entry => entry.method === "native.project.edit")).toHaveLength(0);
  });

  it("says so and drops the cues when an edit commits but its snapshot cannot be read", async () => {
    const call = vi.fn(async (method: string, params: any) => {
      if (method === "native.project.get") return project();
      if (method === "native.project.snapshot") {
        if (params.revision === REV_B) throw new Error("快照丢失");
        return snapshotText(CUES_A);
      }
      if (method === "native.project.edit") return {
        project: project(2, REV_B), diff: [], affected: [], created: [], replayed: false,
      };
      throw new Error(`unexpected ${method}`);
    });
    const session = daemonSession(call as never, PROJECT);
    await session.refresh();
    session.begin(gesture(moveCaption("line-8", 68, 96)));
    const result = await session.commit();
    expect(result).toBeDefined();
    // The revision really is confirmed; only the cue view is withheld.
    expect(session.read().confirmed!.version).toBe(2);
    expect(session.read().cues).toBeUndefined();
    expect(session.read().error).toContain("修改已提交");
  });
});

describe("undo and redo", () => {
  it("moves to the version the daemon returned, with its snapshot", async () => {
    const { session, calls } = harness();
    await session.refresh();
    await session.undo();
    expect(session.read().confirmed!.version).toBe(2);
    expect(session.read().cues!.map(cue => cue.frames)).toEqual([[70, 98]]);
    await session.redo();
    expect(session.read().confirmed!.version).toBe(2);
    const navigations = calls.filter(entry => entry.method === "native.project.navigate");
    expect(navigations.map(entry => entry.params.direction)).toEqual(["undo", "redo"]);
  });
});

describe("candidate handoff", () => {
  it("creates a candidate from the confirmed working version", async () => {
    const { session, calls } = harness();
    await session.refresh();
    await session.createCandidate("节奏 A");
    expect(calls.at(-1)).toEqual({
      method: "native.candidate.create",
      params: { project: PROJECT, version: 1, name: "节奏 A" },
    });
  });

  it("adopts with the expected version and request id, then uses the returned project", async () => {
    const { session, calls } = harness();
    await session.refresh();
    const adopted = await session.adoptCandidate("candidate-a", "adopt-1");
    expect(calls.find(entry => entry.method === "native.candidate.adopt")).toEqual({
      method: "native.candidate.adopt",
      params: { project: PROJECT, candidate: "candidate-a", version: 1, requestId: "adopt-1" },
    });
    expect(adopted.version).toBe(3);
    expect(session.read().confirmed!.version).toBe(3);
    expect(session.read().confirmed!.revision.id).toBe(REV_B);
    expect(session.read().cues!.map(cue => cue.frames)).toEqual([[70, 98]]);
  });
});

describe("connected operations", () => {
  it("names the operations the sidebar can submit", () => {
    expect(CONNECTED_OPERATIONS.has("caption.move")).toBe(true);
    expect(CONNECTED_OPERATIONS.has("clip.split")).toBe(true);
    // A transition is not implemented by the engine at all.
    expect(CONNECTED_OPERATIONS.has("sequence.transition")).toBe(false);
  });
});

describe("gesture to operation", () => {
  it("rejects an inverted or empty interval", () => {
    expect(() => moveCaption("line-8", 96, 68)).toThrow();
    expect(() => moveCaption("line-8", 10, 10)).toThrow();
    expect(() => addCaption(20, 10, "x", "font")).toThrow();
  });

  it("rejects a caption with no font", () => {
    expect(() => addCaption(0, 20, "x", "")).toThrow();
  });

  it("derives a stable request id from the gesture", () => {
    const first = canonicalOperationId({ kind: "caption.move", id: "line-8", start: 68, end: 96 });
    const again = canonicalOperationId({ kind: "caption.move", id: "line-8", start: 68, end: 96 });
    const other = canonicalOperationId({ kind: "caption.move", id: "line-8", start: 70, end: 98 });
    expect(first).toBe(again);
    expect(first).not.toBe(other);
  });

  it("derives a different request id for the same gesture over a newer base", () => {
    // The daemon refuses one request id used for different bodies; the base
    // revision is part of the body, so it must be part of the key.
    const overA = canonicalOperationId({ kind: "caption.move", id: "line-8", start: 68, end: 96, base: REV_A });
    const overB = canonicalOperationId({ kind: "caption.move", id: "line-8", start: 68, end: 96, base: REV_B });
    expect(overA).not.toBe(overB);
  });
});

describe("parseCaptionSnapshot", () => {
  it("reads cues from every caption track, sorted by start frame", () => {
    const text = snapshotText([["b", [50, 75], "后"], ["a", [0, 25], "先"]]);
    const parsed = parseCaptionSnapshot(text);
    expect(parsed.cues.map(cue => cue.id)).toEqual(["a", "b"]);
    expect(parsed.durationFrames).toBe(75);
    expect(parsed.duration).toBe(3);
  });

  it("ignores non-caption tracks", () => {
    const snapshot = JSON.parse(snapshotText([["a", [0, 25], "字"]]));
    snapshot.sequence.tracks.push({ id: "v", kind: "linked-av", clips: [] });
    const parsed = parseCaptionSnapshot(JSON.stringify(snapshot));
    expect(parsed.cues.map(cue => cue.id)).toEqual(["a"]);
  });

  it("rejects a snapshot that is not .ave", () => {
    expect(() => parseCaptionSnapshot(JSON.stringify({ format: "fcproj" }))).toThrow(".ave");
    expect(() => parseCaptionSnapshot("not json at all")).toThrow("JSON");
  });

  it("rejects a malformed cue instead of hiding it", () => {
    const snapshot = JSON.parse(snapshotText([["a", [0, 25], "字"]]));
    snapshot.sequence.tracks[0].cues[0].frames = [25, 0];
    expect(() => parseCaptionSnapshot(JSON.stringify(snapshot))).toThrow("字幕");
  });

  it("gives an empty project one second of ruler", () => {
    const parsed = parseCaptionSnapshot(snapshotText([], [30, 1]));
    expect(parsed.cues).toEqual([]);
    expect(parsed.durationFrames).toBe(30);
    expect(parsed.duration).toBe(1);
  });
});
