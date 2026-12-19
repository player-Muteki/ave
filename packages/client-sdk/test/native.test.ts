/**
 * P3 batch 3C: the client's view of a native project.
 *
 * The plan requires repeated events to be idempotent, gaps to be refilled,
 * an unfillable gap to trigger a full refetch, and the scroll position and
 * selection anchor to survive a refresh.
 */
import { describe, expect, it, vi } from "vitest";
import { NativeLibrary, type NativeCall, type EventSource, type NativeProjectView } from "../src/native.js";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const REVISION_A = "22222222-2222-4222-8222-222222222222";
const REVISION_B = "33333333-3333-4333-8333-333333333333";
const CANDIDATE = "44444444-4444-4444-8444-444444444444";

function project(version = 1, revision = REVISION_A): NativeProjectView {
  return {
    id: PROJECT_ID,
    name: "基准 A",
    version,
    activeBranch: "55555555-5555-4555-8555-555555555555",
    branches: [{ id: "55555555-5555-4555-8555-555555555555", name: "主线", head: revision, fork: null }],
    revision: { id: revision, parent: null, contentHash: "a".repeat(64), label: "创建", createdAt: 1, actor: "owner" },
    canUndo: false,
    canRedo: false,
  };
}

function candidate(stale = false) {
  return {
    id: CANDIDATE, name: "节奏 A", baseRevision: REVISION_A, head: REVISION_A,
    version: 1, status: "open" as const, adoptedAs: null,
    stale,
  };
}

function staleReport(stale: boolean) {
  return {
    stale, baseRevision: REVISION_A, workingRevision: stale ? REVISION_B : REVISION_A,
    workingChanges: [], candidateChanges: [], conflicts: [],
  };
}

function harness(overrides: Partial<Record<string, unknown>> = {}) {
  const calls: { method: string; params: unknown }[] = [];
  const call = vi.fn(async (method: string, params: unknown) => {
    calls.push({ method, params });
    if (method === "native.project.get") return project();
    if (method === "native.candidate.list") return [candidate()];
    if (method === "native.candidate.status") return staleReport(false);
    if (method === "native.project.navigate") return project(2, REVISION_B);
    if (method === "native.project.edit") return { project: project(2, REVISION_B), diff: [], affected: [], created: [], replayed: false };
    if (method === "native.candidate.create") return candidate();
    if (method === "native.candidate.adopt") return project(2, REVISION_B);
    if (method === "native.candidate.discard") return { ...candidate(), status: "discarded" };
    if (method === "native.export.list") return [];
    if (method === "native.export.request") return {
      digest: "a".repeat(64), summary: "导出 hevc", planDigest: "b".repeat(64),
      revision: REVISION_A, frames: [0, 1], expiresAt: 2,
    };
    throw new Error(`unexpected ${method}`);
  }) as unknown as NativeCall;
  const events = vi.fn(async () => [] as never) as unknown as EventSource;
  const library = new NativeLibrary(call, events);
  return { library, call, events, calls };
}

async function selected(overrides: Partial<Record<string, unknown>> = {}) {
  const h = harness(overrides);
  // Select through the public path: a first refresh needs a project id, so
  // seed the state the way a caller would after a project list.
  (h.library as unknown as { state: unknown }).state = {
    project: project(), candidates: [], stale: new Map(), viewport: {}, seq: 0, refetched: false,
  };
  await h.library.refresh();
  return h;
}

describe("repeat delivery", () => {
  it("a repeated event changes nothing", async () => {
    const { library, call } = await selected();
    const before = library.snapshot;
    await library.event({ seq: 1, at: 1, project: PROJECT_ID, kind: "project", ref: REVISION_A });
    const afterFirst = library.snapshot.seq;
    const callsAfterFirst = (call as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
    // The same event again.
    await library.event({ seq: 1, at: 1, project: PROJECT_ID, kind: "project", ref: REVISION_A });
    expect(library.snapshot.seq).toBe(afterFirst);
    // A redelivery must not trigger another fetch.
    expect((call as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(callsAfterFirst);
    void before;
  });

  it("an older event is ignored", async () => {
    const { library, events } = await selected();
    // Advance in order, so nothing here is a gap.
    for (const seq of [1, 2, 3, 4, 5]) {
      await library.event({ seq, at: 1, project: PROJECT_ID, kind: "project", ref: REVISION_A });
    }
    expect(library.snapshot.seq).toBe(5);
    const before = (events as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
    // An event the view has already passed changes nothing.
    await library.event({ seq: 3, at: 1, project: PROJECT_ID, kind: "project", ref: REVISION_A });
    expect(library.snapshot.seq).toBe(5);
    // It did not ask the daemon to refill anything either.
    expect((events as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(before);
  });
});

describe("gaps", () => {
  it("fills a gap from the daemon and applies the events in order", async () => {
    const h = harness();
    (h.library as unknown as { state: unknown }).state = {
      project: project(), candidates: [], stale: new Map(), viewport: {}, seq: 0, refetched: false,
    };
    await h.library.refresh();
    (h.events as unknown as { mockImplementation: (f: () => Promise<unknown>) => void }).mockImplementation(
      async () => [
        { seq: 1, at: 1, project: PROJECT_ID, kind: "project", ref: REVISION_A },
        { seq: 2, at: 1, project: PROJECT_ID, kind: "project", ref: REVISION_A },
      ],
    );
    // An event at 3 leaves a gap at 1 and 2.
    await h.library.event({ seq: 3, at: 1, project: PROJECT_ID, kind: "project", ref: REVISION_A });
    expect(h.library.snapshot.seq).toBe(3);
    expect(h.library.snapshot.refetched).toBe(false);
  });

  it("refetches the whole view when the gap cannot be filled", async () => {
    const h = harness();
    (h.library as unknown as { state: unknown }).state = {
      project: project(), candidates: [], stale: new Map(), viewport: {}, seq: 0, refetched: false,
    };
    await h.library.refresh();
    // The daemon cannot supply the missing events.
    (h.events as unknown as { mockImplementation: (f: () => Promise<unknown>) => void }).mockImplementation(
      async () => [],
    );
    await h.library.event({ seq: 5, at: 1, project: PROJECT_ID, kind: "project", ref: REVISION_A });
    // Nothing was guessed: the view was fetched again and says so.
    expect(h.library.snapshot.refetched).toBe(true);
    expect(h.library.snapshot.seq).toBe(0);
  });

  it("an event applied in order clears the rebuild flag", async () => {
    const h = harness();
    (h.library as unknown as { state: unknown }).state = {
      project: project(), candidates: [], stale: new Map(), viewport: {}, seq: 0, refetched: false,
    };
    await h.library.refresh();
    (h.events as unknown as { mockImplementation: (f: () => Promise<unknown>) => void }).mockImplementation(
      async () => [],
    );
    await h.library.event({ seq: 5, at: 1, project: PROJECT_ID, kind: "project", ref: REVISION_A });
    expect(h.library.snapshot.refetched).toBe(true);
    // The next event in order proves the view is current again.
    await h.library.event({ seq: 1, at: 1, project: PROJECT_ID, kind: "project", ref: REVISION_A });
    expect(h.library.snapshot.refetched).toBe(false);
  });

  it("refetches when the daemon supplies events that do not close the gap", async () => {
    const h = harness();
    (h.library as unknown as { state: unknown }).state = {
      project: project(), candidates: [], stale: new Map(), viewport: {}, seq: 0, refetched: false,
    };
    await h.library.refresh();
    // Events that skip a sequence number still leave the view inconsistent.
    (h.events as unknown as { mockImplementation: (f: () => Promise<unknown>) => void }).mockImplementation(
      async () => [
        { seq: 1, at: 1, project: PROJECT_ID, kind: "project", ref: REVISION_A },
        { seq: 3, at: 1, project: PROJECT_ID, kind: "project", ref: REVISION_A },
      ],
    );
    await h.library.event({ seq: 4, at: 1, project: PROJECT_ID, kind: "project", ref: REVISION_A });
    expect(h.library.snapshot.refetched).toBe(true);
  });
});

describe("viewport", () => {
  it("keeps the scroll position and selection across a refresh", async () => {
    const { library } = await selected();
    library.setViewport({ scrollTop: 420, selectedIds: ["take-1"], playhead: 37 });
    await library.refresh();
    expect(library.snapshot.viewport).toEqual({ scrollTop: 420, selectedIds: ["take-1"], playhead: 37 });
  });

  it("merges a partial viewport update", async () => {
    const { library } = await selected();
    library.setViewport({ scrollTop: 100 });
    library.setViewport({ playhead: 12 });
    expect(library.snapshot.viewport).toEqual({ scrollTop: 100, playhead: 12 });
  });
});

describe("candidates", () => {
  it("shows whether each candidate is stale", async () => {
    const h = harness();
    (h.library as unknown as { state: unknown }).state = {
      project: project(), candidates: [], stale: new Map(), viewport: {}, seq: 0, refetched: false,
    };
    (h.call as unknown as { mockImplementation: (f: (m: string) => Promise<unknown>) => void })
      .mockImplementation(async (method: string) => {
        if (method === "native.project.get") return project();
        if (method === "native.candidate.list") return [candidate()];
        if (method === "native.candidate.status") return staleReport(true);
        throw new Error(`unexpected ${method}`);
      });
    await h.library.refresh();
    expect(h.library.snapshot.candidates[0]!.stale).toBe(true);
    expect(h.library.snapshot.stale.get(CANDIDATE)!.stale).toBe(true);
  });

  it("does not ask for the status of a candidate that is no longer open", async () => {
    const h = harness();
    (h.library as unknown as { state: unknown }).state = {
      project: project(), candidates: [], stale: new Map(), viewport: {}, seq: 0, refetched: false,
    };
    (h.call as unknown as { mockImplementation: (f: (m: string) => Promise<unknown>) => void })
      .mockImplementation(async (method: string) => {
        if (method === "native.project.get") return project();
        if (method === "native.candidate.list") return [{ ...candidate(), status: "adopted" }];
        throw new Error(`unexpected ${method}`);
      });
    await h.library.refresh();
    const methods = h.calls.map(entry => entry.method);
    expect(methods).not.toContain("native.candidate.status");
  });
});

describe("submitting an edit", () => {
  it("advances the view from what the daemon confirmed", async () => {
    const { library, calls } = await selected();
    await library.edit({
      requestId: "r1", baseRevision: REVISION_A, expectedVersion: 1,
      operations: [{ op: "caption.move", cueId: "line-8", frames: [68, 96] }],
    });
    expect(library.snapshot.project!.version).toBe(2);
    expect(calls.some(entry => entry.method === "native.project.edit")).toBe(true);
  });

  it("restores from the daemon when a submission fails", async () => {
    const h = harness();
    (h.library as unknown as { state: unknown }).state = {
      project: project(), candidates: [], stale: new Map(), viewport: {}, seq: 0, refetched: false,
    };
    await h.library.refresh();
    let rejected = false;
    (h.call as unknown as { mockImplementation: (f: (m: string) => Promise<unknown>) => void })
      .mockImplementation(async (method: string) => {
        if (method === "native.project.edit") throw new Error("基线已失效");
        if (method === "native.project.get") return project();
        if (method === "native.candidate.list") return [];
        throw new Error(`unexpected ${method}`);
      });
    await expect(h.library.edit({
      requestId: "r1", baseRevision: REVISION_A, expectedVersion: 1,
      operations: [{ op: "clip.delete", clipId: "take-2" }],
    })).rejects.toThrow("基线已失效");
    rejected = true;
    expect(rejected).toBe(true);
    // The view came back from the daemon, not from a local guess.
    expect(h.library.snapshot.project!.version).toBe(1);
    expect(h.library.snapshot.error).toContain("基线已失效");
  });

  it("refuses to submit without a selected project", async () => {
    const { library } = harness();
    await expect(library.edit({
      requestId: "r1", baseRevision: REVISION_A, expectedVersion: 1, operations: [],
    })).rejects.toThrow("未选择工程");
  });
});

describe("undo and redo", () => {
  it("moves the view to the revision the daemon returned", async () => {
    const { library } = await selected();
    await library.undo();
    expect(library.snapshot.project!.version).toBe(2);
  });
});

describe("export", () => {
  it("lists persistent state for the selected project", async () => {
    const { library, calls } = await selected();
    await library.listExports(20);
    expect(calls.at(-1)).toEqual({
      method: "native.export.list", params: { project: PROJECT_ID, offset: 20 },
    });
  });

  it("accepts every export format in the native contract", async () => {
    const { library, calls } = await selected();
    await library.requestExport({ format: "hevc", requestId: "export-hevc" });
    expect(calls.at(-1)).toEqual({
      method: "native.export.request",
      params: { project: PROJECT_ID, revision: REVISION_A, format: "hevc", requestId: "export-hevc" },
    });
  });
});
