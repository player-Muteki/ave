/**
 * P3 batch 3D: the sidebar session backed by the daemon.
 *
 * The plan requires that the local state holds only an uncommitted gesture,
 * that releasing forms one request, and that a failure returns the view to
 * the version the daemon confirmed.
 */
import { describe, expect, it, vi } from "vitest";
import { daemonSession, CONNECTED_OPERATIONS } from "../src/cut/daemon-session.js";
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

function harness(overrides: Partial<Record<string, unknown>> = {}) {
  const calls: { method: string; params: any }[] = [];
  const call = vi.fn(async (method: string, params: any) => {
    calls.push({ method, params });
    if (method === "native.project.get") return project();
    if (method === "native.project.edit") return {
      project: project(2, REV_B), diff: [], affected: [], created: [], replayed: false,
    };
    if (method === "native.project.navigate") return project(2, REV_B);
    throw new Error(`unexpected ${method}`);
  });
  return { session: daemonSession(call as never, PROJECT), call, calls };
}

const gesture = (operations: unknown[]) => ({ kind: "caption.move", id: "line-8", operations });

describe("a gesture is local until it is released", () => {
  it("sends nothing while the user is dragging", async () => {
    const { session, calls } = harness();
    await session.refresh();
    session.begin(gesture(moveCaption("line-8", 68, 96)));
    session.move({ preview: { start: 70, end: 98 } });
    expect(calls.map(entry => entry.method)).toEqual(["native.project.get"]);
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
    expect(calls.map(entry => entry.method)).toEqual(["native.project.get"]);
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
  });

  it("the committed version comes from the daemon", async () => {
    const { session } = harness();
    await session.refresh();
    session.begin(gesture(moveCaption("line-8", 68, 96)));
    await session.commit();
    expect(session.read().confirmed!.version).toBe(2);
    expect(session.read().confirmed!.revision.id).toBe(REV_B);
    // The gesture is gone once it is committed.
    expect(session.read().gesture).toBeUndefined();
  });
});

describe("a failed submission", () => {
  it("drops the gesture and restores the daemon's version", async () => {
    const call = vi.fn(async (method: string, params: any) => {
      if (method === "native.project.get") return project();
      if (method === "native.project.edit") throw new Error("基线已失效");
      throw new Error(`unexpected ${method}`);
    });
    const session = daemonSession(call as never, PROJECT);
    await session.refresh();
    session.begin(gesture(moveCaption("line-8", 68, 96)));
    const result = await session.commit();
    expect(result).toBeUndefined();
    // Nothing local is kept.
    expect(session.read().gesture).toBeUndefined();
    expect(session.read().preview).toBeUndefined();
    // The view is what the daemon says, not what the user dragged to.
    expect(session.read().confirmed!.version).toBe(1);
    expect(session.read().error).toContain("基线已失效");
  });

  it("keeps the last confirmed version when the daemon cannot be reached", async () => {
    // The first fetch works; every later one fails, so the restore after a
    // failed submission cannot reach the daemon either.
    let gets = 0;
    const call = vi.fn(async (method: string) => {
      if (method === "native.project.get") {
        if (gets++ > 0) throw new Error("连接中断");
        return project();
      }
      if (method === "native.project.edit") throw new Error("基线已失效");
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
});

describe("undo and redo", () => {
  it("moves to the version the daemon returned", async () => {
    const { session } = harness();
    await session.refresh();
    await session.undo();
    expect(session.read().confirmed!.version).toBe(2);
    await session.redo();
    expect(session.read().confirmed!.version).toBe(2);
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
});
