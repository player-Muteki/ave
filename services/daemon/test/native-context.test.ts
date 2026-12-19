/**
 * P4 batches 4B and 4C: the per-turn context and revision-bound paging.
 *
 * The plan requires a bounded context naming the goal, the current version,
 * recent manual changes, the selection, protections, open notes and the
 * budget; and pages that return complete objects with a cursor bound to the
 * revision, where a version change makes an old cursor invalid.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import { NativeProjectService } from "../src/native/service.js";
import { registerNativeTools, type NativeToolContext } from "../src/pi/native-tools.js";
import { assertCursor, makeCursor, paginate } from "../src/native/context.js";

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
    assets: [{ id: "A", sha256: SHA, videoTimeBase: [1, 25], audioRate: 48000 }],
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
            { id: "take-1", assetId: "A", sourcePts: [0, 50], frames: [0, 50] },
            { id: "take-2", assetId: "A", sourcePts: [50, 100], frames: [50, 100] },
          ],
        },
        {
          id: "captions",
          kind: "caption",
          cues: [
            { id: "line-8", frames: [45, 60], text: "第一句", fontId: "font" },
            { id: "line-9", frames: [70, 90], text: "第二句", fontId: "font" },
          ],
        },
      ],
    },
    constraints: [
      { kind: "lockTransform", clipId: "take-1" },
      { kind: "protectContent", clipId: "take-2", sourcePts: [60, 80] },
      { kind: "protectOutput", frames: [0, 65] },
    ],
    annotations: [],
  };
}

function fakePi() {
  const tools = new Map<string, { execute: (id: string, input: any) => Promise<any> }>();
  const hooks = new Map<string, (event: any) => any>();
  return {
    tools,
    hooks,
    registerTool(tool: { name: string; execute: (id: string, input: any) => Promise<any> }) {
      tools.set(tool.name, tool);
    },
    on(event: string, handler: (payload: any) => any) {
      hooks.set(event, handler);
    },
  };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-context-"));
  directories.push(root);
  cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
  opened = NativeProjectService.open(root, cas);
});

afterEach(async () => {
  opened.lease.release();
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

async function setup(overrides: Partial<NativeToolContext> = {}) {
  const view = await opened.service.create({ name: "上下文", snapshot: snapshot() });
  const { candidate } = await opened.service.createCandidate(view.project.id, 1, "节奏 A");
  const pi = fakePi();
  const ctx: NativeToolContext = {
    service: opened.service,
    projectId: view.project.id,
    mode: "edit",
    candidateId: candidate.id,
    candidateVersion: candidate.version,
    goal: "把中间那句重复的话剪掉",
    selection: ["line-8"],
    openNotes: [{ id: "note-1", text: "这里太暗", subject: "take-1", round: 1 }],
    budget: { operations: 32, renderSeconds: 300, candidates: 1, evidenceFrames: 24 },
    manualChanges: [{ revision: view.head.id, label: "手调字幕", at: 1, objects: ["line-8"] }],
    ...overrides,
  };
  registerNativeTools(pi as never, ctx);
  return { view, candidate, pi, ctx };
}

const inspect = (pi: ReturnType<typeof fakePi>, input: unknown) =>
  pi.tools.get("native_inspect")!.execute("call", input);

describe("the per-turn context", () => {
  it("names the goal, the version and the candidate", async () => {
    const { pi, view, candidate } = await setup();
    const result = await inspect(pi, { kind: "context" });
    expect(result.details.goal.text).toBe("把中间那句重复的话剪掉");
    expect(result.details.goal.mode).toBe("edit");
    expect(result.details.project.version).toBe(1);
    expect(result.details.project.revision).toBe(view.head.id);
    expect(result.details.candidate.id).toBe(candidate.id);
    expect(result.details.candidate.stale).toBe(false);
  });

  it("reports the frames, frame rate and audio rate exactly", async () => {
    const { pi } = await setup();
    const result = await inspect(pi, { kind: "context" });
    // 100 frames as an exact integer string, not a float.
    expect(result.details.project.frames).toBe("100");
    expect(result.details.project.fps).toEqual([25, 1]);
    expect(result.details.project.audioRate).toBe(48000);
  });

  it("carries the recent manual changes with their revision", async () => {
    const { pi, view } = await setup();
    const result = await inspect(pi, { kind: "context" });
    expect(result.details.manualChanges).toEqual([
      { revision: view.head.id, label: "手调字幕", at: 1, objects: ["line-8"] },
    ]);
  });

  it("carries the selection and the open notes", async () => {
    const { pi } = await setup();
    const result = await inspect(pi, { kind: "context" });
    expect(result.details.selection).toEqual(["line-8"]);
    expect(result.details.openNotes).toEqual([
      { id: "note-1", text: "这里太暗", subject: "take-1", round: 1 },
    ]);
  });

  it("names every protection with the object or position it guards", async () => {
    const { pi } = await setup();
    const result = await inspect(pi, { kind: "context" });
    const kinds = result.details.protections.map((p: { kind: string }) => p.kind).sort();
    expect(kinds).toEqual(["lockTransform", "protectContent", "protectOutput"]);
    const content = result.details.protections.find((p: { kind: string }) => p.kind === "protectContent");
    expect(content.subject).toBe("take-2");
    expect(content.range).toEqual(["60", "80"]);
    const output = result.details.protections.find((p: { kind: string }) => p.kind === "protectOutput");
    expect(output.range).toEqual(["0", "65"]);
  });

  it("carries the budget", async () => {
    const { pi } = await setup();
    const result = await inspect(pi, { kind: "context" });
    expect(result.details.budget).toEqual({
      operations: 32, renderSeconds: 300, candidates: 1, evidenceFrames: 24,
    });
  });

  it("is bounded: it reports how many objects exist rather than listing them", async () => {
    const { pi } = await setup();
    const result = await inspect(pi, { kind: "context" });
    expect(result.details.objectCount).toBe(4);
    // The context itself carries no object list.
    expect(result.details.objects).toBeUndefined();
  });

  it("reflects a stale candidate", async () => {
    const { pi, view, candidate } = await setup();
    await opened.service.edit({
      project: view.project.id, requestId: "manual",
      baseRevision: view.head.id, expectedVersion: 1,
      operations: [{ op: "caption.move", cueId: "line-9", frames: [95, 99] }],
    });
    const result = await inspect(pi, { kind: "context" });
    expect(result.details.candidate.stale).toBe(true);
    void candidate;
  });

  it("works without the optional parts", async () => {
    const { pi } = await setup({
      selection: undefined, openNotes: undefined, budget: undefined, manualChanges: undefined,
    });
    const result = await inspect(pi, { kind: "context" });
    expect(result.details.selection).toEqual([]);
    expect(result.details.openNotes).toEqual([]);
    expect(result.details.manualChanges).toEqual([]);
    // A budget is supplied rather than left undefined, so a turn always knows
    // what it may still spend.
    expect(result.details.budget.operations).toBeGreaterThan(0);
  });

  it("refuses to build a context for a turn with no goal", async () => {
    const { pi } = await setup({ goal: undefined });
    // An empty goal would pass an invented one into the context. It is refused.
    await expect(inspect(pi, { kind: "context" }))
      .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });
});

describe("revision-bound paging", () => {
  it("returns complete objects with a cursor bound to the revision", async () => {
    const { pi, view } = await setup();
    const result = await inspect(pi, { kind: "objects", size: 2 });
    expect(result.details.items).toHaveLength(2);
    expect(result.details.items[0]).toMatchObject({
      id: "take-1", kind: "clip", trackId: "main-av", assetId: "A", sourcePts: [0, 50], frames: [0, 50],
    });
    expect(result.details.items[1]).toMatchObject({
      id: "line-8", kind: "caption", trackId: "captions", text: "第一句", fontId: "font", frames: [45, 60],
    });
    expect(result.details.total).toBe(4);
    expect(result.details.revision).toBe(view.head.id);
    expect(result.details.next.revision).toBe(view.head.id);
    expect(result.details.next.offset).toBe(2);
    expect(result.details.next.scope).toBe("objects");
  });

  it("continues from a cursor on the same revision", async () => {
    const { pi } = await setup();
    const first = await inspect(pi, { kind: "objects", size: 2 });
    const second = await inspect(pi, { kind: "objects", size: 2, cursor: first.details.next });
    expect(second.details.items).toHaveLength(2);
    // The two pages do not overlap.
    const firstIds = first.details.items.map((item: { id: string }) => item.id);
    const secondIds = second.details.items.map((item: { id: string }) => item.id);
    expect(firstIds.filter(id => secondIds.includes(id))).toEqual([]);
    // The last page has no cursor.
    expect(second.details.next).toBe("This was the last page.");
  });

  it("refuses a cursor from an older revision", async () => {
    const { pi, view } = await setup();
    const first = await inspect(pi, { kind: "objects", size: 2 });
    const cursor = first.details.next;
    // The project moves, so the page the cursor pointed into is gone.
    await opened.service.edit({
      project: view.project.id, requestId: "manual",
      baseRevision: view.head.id, expectedVersion: 1,
      operations: [{ op: "caption.move", cueId: "line-9", frames: [95, 99] }],
    });
    await expect(inspect(pi, { kind: "objects", size: 2, cursor }))
      .rejects.toMatchObject({ code: "REVISION_CONFLICT" });
  });

  it("refuses a cursor used for another scope", async () => {
    const { pi } = await setup();
    const first = await inspect(pi, { kind: "objects", size: 2 });
    const wrong = { ...first.details.next, scope: "revisions" };
    await expect(inspect(pi, { kind: "objects", size: 2, cursor: wrong }))
      .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });
});

describe("paging in isolation", () => {
  it("binds a cursor to the revision it was made from", () => {
    const cursor = makeCursor("r1", 10, "objects");
    expect(assertCursor(cursor, "r1", "objects")).toBe(10);
    expect(() => assertCursor(cursor, "r2", "objects")).toThrowError(
      expect.objectContaining({ code: "REVISION_CONFLICT" }),
    );
    expect(() => assertCursor(cursor, "r1", "clips")).toThrowError(
      expect.objectContaining({ code: "INVALID_ARGUMENT" }),
    );
  });

  it("refuses an out-of-range page size", () => {
    expect(() => paginate([], "r1", "objects", undefined, 0)).toThrow();
    expect(() => paginate([], "r1", "objects", undefined, 5000)).toThrow();
  });

  it("an absent cursor starts at the beginning", () => {
    const page = paginate([1, 2, 3], "r1", "objects", undefined, 2);
    expect(page.items).toEqual([1, 2]);
    expect(page.total).toBe(3);
    expect(page.next?.offset).toBe(2);
  });

  it("the last page carries no cursor", () => {
    const page = paginate([1, 2], "r1", "objects", undefined, 2);
    expect(page.items).toEqual([1, 2]);
    expect(page.next).toBeUndefined();
  });
});
