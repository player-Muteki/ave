/**
 * P3 batch 3F: the Android review view of a native project.
 *
 * The plan requires the phone to show the version, the difference, the
 * evidence and whether a candidate is stale, and forbids original media paths,
 * signing credentials and account details from reaching a conversation card, a
 * phone or a log.
 */
import { describe, expect, it, vi } from "vitest";
import { NativeReview, safeForDisplay, type NativeCall } from "../src/native.js";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const REV_A = "22222222-2222-4222-8222-222222222222";
const REV_B = "33333333-3333-4333-8333-333333333333";
const CANDIDATE = "44444444-4444-4444-8444-444444444444";

function project(overrides: Record<string, unknown> = {}) {
  return {
    id: PROJECT, name: "基准 A", version: 1, activeBranch: "b",
    branches: [{ id: "b", name: "主线", head: REV_A, fork: null }],
    revision: { id: REV_A, parent: null, contentHash: "a".repeat(64), label: "创建", createdAt: 1, actor: "owner" },
    canUndo: false, canRedo: false,
    ...overrides,
  };
}

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    id: CANDIDATE, name: "节奏 A", baseRevision: REV_A, head: REV_A,
    version: 1, status: "open", adoptedAs: null, ...overrides,
  };
}

function staleReport(stale: boolean) {
  return {
    stale, baseRevision: REV_A, workingRevision: stale ? REV_B : REV_A,
    workingChanges: stale ? [{ id: "take-2", frames: [50, 125] as [number, number] }] : [],
    candidateChanges: [{ id: "line-8", frames: [68, 96] as [number, number] }],
    conflicts: stale ? ["line-8"] : [],
  };
}

function harness(role: "viewer" | "operator" = "viewer", overrides: Record<string, unknown> = {}, seq = 0) {
  const calls: { method: string; params: unknown }[] = [];
  const call = vi.fn(async (method: string, params: unknown) => {
    calls.push({ method, params });
    if (method === "native.project.get") {
      const id = (params as { project?: string })?.project;
      if (id && id !== PROJECT) throw new Error("NOT_FOUND");
      return project();
    }
    if (method === "native.candidate.list") return [candidate()];
    if (method === "native.candidate.status") return staleReport(false);
    throw new Error(`unexpected ${method}`);
  }) as unknown as NativeCall;
  const review = new NativeReview(call, role, seq);
  (review as unknown as { state: unknown }).state = {
    project: project(), candidates: [], stale: new Map(), rebuilt: false,
  };
  (review as unknown as { selected: string }).selected = PROJECT;
  return { review, call, calls };
}

describe("what a phone shows", () => {
  it("shows the version and the candidate status", async () => {
    const { review } = harness();
    await review.refresh();
    expect(review.snapshot.project!.version).toBe(1);
    expect(review.snapshot.candidates[0]!.id).toBe(CANDIDATE);
  });

  it("marks a candidate as stale when the working version moved", async () => {
    const h = harness();
    (h.call as unknown as { mockImplementation: (f: (m: string) => Promise<unknown>) => void })
      .mockImplementation(async (method: string) => {
        if (method === "native.project.get") return project();
        if (method === "native.candidate.list") return [candidate()];
        if (method === "native.candidate.status") return staleReport(true);
        throw new Error(`unexpected ${method}`);
      });
    await h.review.refresh();
    expect(h.review.snapshot.candidates[0]!.stale).toBe(true);
  });

  it("reports the difference between the working version and a candidate", async () => {
    const h = harness();
    (h.call as unknown as { mockImplementation: (f: (m: string) => Promise<unknown>) => void })
      .mockImplementation(async (method: string) => {
        if (method === "native.project.get") return project();
        if (method === "native.candidate.list") return [candidate()];
        if (method === "native.candidate.status") return staleReport(true);
        throw new Error(`unexpected ${method}`);
      });
    await h.review.refresh();
    const difference = await h.review.difference(CANDIDATE);
    expect(difference!.from).toBe(REV_B);
    expect(difference!.to).toBe(REV_A);
    // The conflicting object is named, so the user knows what to look at.
    expect(difference!.changed.some(entry => entry.kind === "conflict")).toBe(true);
  });
});

describe("what a phone may not do", () => {
  it("a viewer never sends an editing method", async () => {
    const { review, calls } = harness("viewer");
    await review.refresh();
    // Only read methods were sent.
    for (const entry of calls) {
      expect(entry.method).toMatch(/^(native\.project\.(get|list|snapshot|revisions)|native\.candidate\.(list|status))$/);
    }
    // An editing method is refused before it is sent.
    const before = calls.length;
    await expect((review as unknown as { invoke: (m: string, p: unknown) => Promise<unknown> })
      .invoke("native.project.edit", { project: PROJECT, requestId: "r", baseRevision: REV_A, expectedVersion: 1, operations: [] }))
      .rejects.toThrow("仅可审片");
    expect(calls.length).toBe(before);
  });

  it("an operator is still only a reviewer for native projects", async () => {
    const { review } = harness("operator");
    await expect((review as unknown as { invoke: (m: string, p: unknown) => Promise<unknown> })
      .invoke("native.project.edit", { project: PROJECT, requestId: "r", baseRevision: REV_A, expectedVersion: 1, operations: [] }))
      .rejects.toThrow("仅可审片");
  });

  it("no role may adopt a candidate from a phone", async () => {
    for (const role of ["viewer", "operator"] as const) {
      const { review } = harness(role);
      await expect((review as unknown as { invoke: (m: string, p: unknown) => Promise<unknown> })
        .invoke("native.candidate.adopt", { project: PROJECT, candidate: CANDIDATE, version: 1, requestId: "r" }))
        .rejects.toThrow();
    }
  });
});

describe("nothing sensitive reaches the phone", () => {
  it("filters a path, a token and a credential out of the view", async () => {
    const h = harness();
    (h.call as unknown as { mockImplementation: (f: (m: string) => Promise<unknown>) => void })
      .mockImplementation(async (method: string) => {
        if (method === "native.project.get") {
          return project({
            sourcePath: "/home/user/movies/a.mov",
            token: "secret-token",
            credential: "signing-key",
            nested: { outputPath: "/tmp/out.mp4", safe: "kept" },
          });
        }
        if (method === "native.candidate.list") return [candidate()];
        if (method === "native.candidate.status") return staleReport(false);
        throw new Error(`unexpected ${method}`);
      });
    await h.review.refresh();
    const text = JSON.stringify(h.review.snapshot);
    expect(text).not.toContain("/home/user");
    expect(text).not.toContain("secret-token");
    expect(text).not.toContain("signing-key");
    expect(text).not.toContain("/tmp/out.mp4");
    // A field that is not sensitive survives.
    expect(text).toContain("kept");
  });

  it("filters a nested host directory out of the view", async () => {
    const h = harness();
    (h.call as unknown as { mockImplementation: (f: (m: string) => Promise<unknown>) => void })
      .mockImplementation(async (method: string) => {
        if (method === "native.project.get") {
          return project({
            backup: { directory: "/home/user/ave/backups/legacy", media: 3 },
            history: [{ directory: "/var/lib/ave/migrations" }, { safe: "kept" }],
          });
        }
        if (method === "native.candidate.list") return [candidate()];
        if (method === "native.candidate.status") return staleReport(false);
        throw new Error(`unexpected ${method}`);
      });
    await h.review.refresh();
    const text = JSON.stringify(h.review.snapshot);
    expect(text).not.toContain("/home/user");
    expect(text).not.toContain("/var/lib");
    // Non-sensitive siblings survive the filter.
    expect(text).toContain("kept");
    expect(text).toContain('"media":3');
  });

  it("the display projection carries no sensitive field at all", async () => {
    const h = harness();
    await h.review.refresh();
    const shown = safeForDisplay(h.review.snapshot);
    const text = JSON.stringify(shown);
    for (const forbidden of ["path", "token", "secret", "credential", "key", "origin", "url"]) {
      expect(text.toLowerCase()).not.toContain(forbidden);
    }
    // It still shows what a reviewer needs.
    expect(shown.project!.version).toBe(1);
    expect(shown.candidates[0]!.status).toBe("open");
  });
});

describe("selecting", () => {
  it("P3-04 discards delayed results after closing the native project", async () => {
    let finish!: (value: ReturnType<typeof project>) => void;
    const pending = new Promise<ReturnType<typeof project>>(resolve => { finish = resolve; });
    const review = new NativeReview((async (method: string) => {
      if (method === "native.project.get") return pending;
      if (method === "native.candidate.list") return [];
      throw new Error(`unexpected ${method}`);
    }) as NativeCall, "viewer");
    const selecting = review.select(PROJECT);
    await review.select(undefined);
    finish(project());
    await selecting;
    expect(review.snapshot.project).toBeUndefined();
  });

  it("clears the view when another project is selected", async () => {
    const { review } = harness();
    await review.refresh();
    await review.select("99999999-9999-4999-8999-999999999999");
    expect(review.snapshot.project).toBeUndefined();
    expect(review.snapshot.candidates).toEqual([]);
  });

  it("keeps the view when the same project is selected again", async () => {
    const { review } = harness();
    await review.refresh();
    const before = review.snapshot.project;
    await review.select(PROJECT);
    expect(review.snapshot.project).toBe(before);
  });
});

describe("export requests on the phone", () => {
  const DIGEST = "a".repeat(64);
  function exportItem(state: string, extra: Record<string, unknown> = {}) {
    return {
      digest: DIGEST, summary: "导出 h264 · 修订 22222222 · 帧 0–47",
      planDigest: "b".repeat(64), revision: REV_A, frames: [0, 48], expiresAt: 9_999_999_999_999,
      state,
      ...(state === "approved" ? { result: {
        blob: { sha256: DIGEST, bytes: "28", mediaType: "video/mp4" },
        qa: { decodedFrames: 48, video: true, audio: true, duration: 1.92 },
      } } : {}),
      ...extra,
    };
  }
  function exportHarness(role: "viewer" | "operator", items: unknown[]) {
    const calls: { method: string; params: unknown }[] = [];
    const call = vi.fn(async (method: string, params: unknown) => {
      calls.push({ method, params });
      if (method === "native.project.get") return project();
      if (method === "native.candidate.list") return [candidate()];
      if (method === "native.candidate.status") return staleReport(false);
      if (method === "native.export.list") return items;
      throw new Error(`unexpected ${method}`);
    }) as unknown as NativeCall;
    const review = new NativeReview(call, role);
    return { review, call, calls };
  }

  it("restores export state from the daemon on select, not from local memory", async () => {
    const { review } = exportHarness("operator", [exportItem("pending")]);
    await review.select(PROJECT);
    expect(review.snapshot.exports).toHaveLength(1);
    expect(review.snapshot.exports[0]!.state).toBe("pending");
    expect(review.snapshot.exports[0]!.digest).toBe(DIGEST);
  });

  it("refreshes export state when a project event arrives, without polling", async () => {
    const items = [exportItem("pending")];
    const { review, calls } = exportHarness("operator", items);
    await review.select(PROJECT);
    expect(review.snapshot.exports[0]!.state).toBe("pending");
    // The daemon approved the export and emitted an ordinary project event.
    items[0] = exportItem("approved");
    const before = calls.length;
    await review.event(1, PROJECT);
    expect(calls.length).toBeGreaterThan(before);
    expect(review.snapshot.exports[0]!.state).toBe("approved");
  });

  it("a viewer never fetches the export list", async () => {
    const { review, calls } = exportHarness("viewer", [exportItem("pending")]);
    await review.select(PROJECT);
    expect(calls.some(entry => entry.method === "native.export.list")).toBe(false);
    expect(review.snapshot.exports).toEqual([]);
    expect(review.snapshot.error).toBeUndefined();
  });

  it("filters sensitive fields out of export entries and projects them for display", async () => {
    const item = exportItem("approved", { backup: { directory: "/home/user/ave" } });
    const { review } = exportHarness("operator", [item]);
    await review.select(PROJECT);
    expect(JSON.stringify(review.snapshot)).not.toContain("/home/user");
    const shown = safeForDisplay(review.snapshot);
    expect(shown.exports[0]!.state).toBe("approved");
    expect(shown.exports[0]!.digest).toBe(DIGEST);
    expect(shown.exports[0]!.result?.mediaType).toBe("video/mp4");
  });
});

describe("event stream", () => {
  const OTHER = "55555555-5555-4555-8555-555555555555";

  it("applies a contiguous event once and ignores redeliveries and older events", async () => {
    const { review, calls } = harness("viewer", {}, 4);
    const baseline = calls.length;
    await review.event(5, PROJECT);
    expect(calls.length).toBeGreaterThan(baseline);
    expect(review.snapshot.rebuilt).toBe(false);
    const afterFirst = calls.length;
    await review.event(5, PROJECT); // redelivery
    await review.event(3, PROJECT); // older, out of order
    expect(calls.length).toBe(afterFirst);
  });

  it("flags a gap, re-fetches the whole view, and clears the flag on the next in-order event", async () => {
    const { review, calls } = harness("viewer", {}, 4);
    const baseline = calls.length;
    await review.event(7, PROJECT); // 5 and 6 are missing
    expect(review.snapshot.rebuilt).toBe(true);
    expect(calls.length).toBeGreaterThan(baseline);
    const afterGap = calls.length;
    await review.event(8, PROJECT); // contiguous again
    expect(review.snapshot.rebuilt).toBe(false);
    expect(calls.length).toBeGreaterThan(afterGap);
  });

  it("advances the cursor on other projects' events without refreshing or flagging a false gap", async () => {
    const { review, calls } = harness("viewer", {}, 4);
    const baseline = calls.length;
    await review.event(5, OTHER);
    expect(calls.length).toBe(baseline);
    expect(review.snapshot.rebuilt).toBe(false);
    await review.event(6, PROJECT); // contiguous relative to the global cursor
    expect(review.snapshot.rebuilt).toBe(false);
    expect(calls.length).toBeGreaterThan(baseline);
  });

  it("does not reset the cursor when the selected project changes", async () => {
    const { review } = harness("viewer", {}, 4);
    await review.event(5, PROJECT);
    await review.select(OTHER);
    await review.event(6, OTHER); // contiguous, not a gap
    expect(review.snapshot.rebuilt).toBe(false);
  });

  it("treats events at or below the restored cursor as redeliveries after a restart", async () => {
    const { review, calls } = harness("viewer", {}, 10);
    const baseline = calls.length;
    await review.event(10, PROJECT); // already applied before the restart
    expect(calls.length).toBe(baseline);
    await review.event(11, PROJECT); // first new event: contiguous, no false gap
    expect(review.snapshot.rebuilt).toBe(false);
    expect(calls.length).toBeGreaterThan(baseline);
  });
});
