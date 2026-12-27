/**
 * P3 batch 3E: Pi's native tools.
 *
 * The plan sets these rules for Pi: plan-only mode writes nothing, Pi edits
 * only the candidate it was assigned, and Pi never touches the working
 * version or adopts its own work. They are enforced by a permission hook, not
 * by a prompt, so a test drives the hook directly.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import { NativeProjectService } from "../src/native/service.js";
import { NATIVE_TOOLS, registerNativeTools, type NativeToolContext } from "../src/pi/native-tools.js";
import { Scratch } from "../src/pi/scratch.js";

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

/** A minimal stand-in for the Pi extension API, capturing what is registered. */
function fakePi() {
  const tools = new Map<string, { execute: (id: string, input: any, signal?: AbortSignal) => Promise<any> }>();
  const hooks = new Map<string, (event: any) => any>();
  return {
    tools,
    hooks,
    registerTool(tool: { name: string; execute: (id: string, input: any, signal?: AbortSignal) => Promise<any> }) {
      tools.set(tool.name, tool);
    },
    on(event: string, handler: (payload: any) => any) {
      hooks.set(event, handler);
    },
  };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-pi-native-"));
  directories.push(root);
  cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
  opened = NativeProjectService.open(root, cas);
});

afterEach(async () => {
  opened.lease.release();
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

async function setup(mode: "plan" | "edit" = "edit", sandbox = false) {
  const view = await opened.service.create({ name: "Pi", snapshot: snapshot() });
  const { candidate } = await opened.service.createCandidate(view.project.id, 1, "节奏 A");
  const pi = fakePi();
  const ctx: NativeToolContext = {
    service: opened.service,
    projectId: view.project.id,
    mode,
    candidateId: candidate.id,
    candidateVersion: candidate.version,
    ...(sandbox ? { scratch: new Scratch([]) } : {}),
  };
  registerNativeTools(pi as never, ctx);
  return { view, candidate, pi, ctx };
}

const hookOf = (pi: ReturnType<typeof fakePi>) => pi.hooks.get("tool_call")!;
const call = async (pi: ReturnType<typeof fakePi>, name: string, input: unknown) => {
  const blocked = hookOf(pi)({ toolName: name, input });
  if (blocked?.block) throw new Error(`blocked: ${blocked.reason}`);
  return pi.tools.get(name)!.execute("call-1", input);
};

describe("registration", () => {
  it("registers exactly the declared native tools", async () => {
    const { pi } = await setup();
    expect([...pi.tools.keys()].sort()).toEqual([...NATIVE_TOOLS].sort());
  });

  it("refuses a tool that is not registered", async () => {
    const { pi } = await setup();
    expect(hookOf(pi)({ toolName: "ave_edit", input: {} })).toMatchObject({ block: true });
    expect(hookOf(pi)({ toolName: "bash", input: {} })).toMatchObject({ block: true });
  });

  it("registers the four Scratch tools with the controlled adapters when a sandbox is supplied", async () => {
    const { pi } = await setup("edit", true);
    expect([...pi.tools.keys()].sort()).toEqual([
      "bash", "edit", "native_edit", "native_inspect", "native_pixelweave", "read", "write",
    ]);
    const prompt = { cwd: "/host/candidate", skills: [] as { name: string }[] };
    pi.hooks.get("before_agent_start")!({ systemPromptOptions: prompt });
    expect(prompt.cwd).toBe("/work");
  });
});

describe("plan-only mode", () => {
  it("may read but never writes a candidate", async () => {
    const { pi, candidate, view } = await setup("plan");
    // Reading is allowed.
    const state = await call(pi, "native_inspect", { kind: "state" });
    expect(state.details.project.version).toBe(1);
    // Writing is refused before the tool runs.
    expect(hookOf(pi)({
      toolName: "native_edit",
      input: { candidate: candidate.id, requestId: "r1", operations: [{ op: "clip.delete", clipId: "take-2" }] },
    })).toMatchObject({ block: true });
    // Nothing was written.
    const after = await opened.service.get(view.project.id);
    expect(after.project.version).toBe(1);
    expect(opened.service.getCandidate(view.project.id, candidate.id).version).toBe(1);
  });

  it("allows only Pixelweave observe in plan mode and always pins the assigned candidate", async () => {
    const { pi, candidate } = await setup("plan");
    const observe = {
      action: "observe", candidate: candidate.id, sourceSha256: SHA,
      observe: { includePixels: false, returnInlineImage: false },
    };
    expect(hookOf(pi)({ toolName: "native_pixelweave", input: observe })).toBeUndefined();
    for (const action of ["prepare", "convert", "render", "commit"]) {
      expect(hookOf(pi)({
        toolName: "native_pixelweave",
        input: { ...observe, action, requestId: "plan-forbidden" },
      }), action).toMatchObject({ block: true });
    }
    expect(hookOf(pi)({
      toolName: "native_pixelweave", input: { ...observe, candidate: "foreign" },
    })).toMatchObject({ block: true });
    await expect(pi.tools.get("native_pixelweave")!.execute("call-1", {
      ...observe, action: "prepare", requestId: "plan-body-forbidden",
    })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("may read a candidate and its status", async () => {
    const { pi, candidate } = await setup("plan");
    const own = await call(pi, "native_inspect", { kind: "candidate" });
    expect(own.details.id).toBe(candidate.id);
    const status = await call(pi, "native_inspect", { kind: "status" });
    expect(status.details.stale).toBe(false);
  });

  it("allows reads but leaves scratch and both project versions untouched in plan mode", async () => {
    const { pi, ctx, candidate, view } = await setup("plan", true);
    expect(hookOf(pi)({ toolName: "read", input: { path: "notes.txt" } })).toBeUndefined();
    for (const [toolName, input] of [
      ["write", { path: "notes.txt", content: "forbidden" }],
      ["edit", { path: "notes.txt", edits: [] }],
      ["bash", { command: "echo forbidden > notes.txt" }],
      ["native_edit", {
        candidate: candidate.id, requestId: "plan-write",
        operations: [{ op: "caption.move", cueId: "line-8", frames: [68, 96] }],
      }],
    ] as const) {
      expect(hookOf(pi)({ toolName, input }), toolName).toMatchObject({ block: true });
    }
    const files: unknown[] = [];
    for await (const file of ctx.scratch!.snapshot()) files.push(file);
    expect(files).toEqual([]);
    expect(opened.service.getCandidate(view.project.id, candidate.id).version).toBe(1);
    expect((await opened.service.get(view.project.id)).project.version).toBe(1);
  });
});

describe("edit mode", () => {
  it("edits the assigned candidate and leaves the working version alone", async () => {
    const { pi, candidate, view, ctx } = await setup("edit");
    const result = await call(pi, "native_edit", {
      candidate: candidate.id,
      requestId: "r1",
      label: "移动字幕",
      operations: [{ op: "caption.move", cueId: "line-8", frames: [68, 96] }],
    });
    expect(result.details.candidate.version).toBe(2);
    // The turn's view advanced with the candidate.
    expect(ctx.candidateVersion).toBe(2);
    // The working version did not move.
    const working = await opened.service.get(view.project.id);
    expect(working.project.version).toBe(1);
    expect(working.head.id).toBe(view.head.id);
    const workingSnapshot = await opened.service.snapshot(view.project.id);
    expect(workingSnapshot.sequence.tracks.flatMap(t => (t.kind === "caption" ? t.cues : []))[0]!.frames).toEqual([45, 60]);
    // The candidate shows the edit.
    const candidateSnapshot = await opened.service.candidateSnapshot(view.project.id, candidate.id);
    expect(candidateSnapshot.sequence.tracks.flatMap(t => (t.kind === "caption" ? t.cues : []))[0]!.frames).toEqual([68, 96]);
  });

  it("executes replayable operations generated by a script inside Scratch", async () => {
    const { pi, candidate, view } = await setup("edit", true);
    await call(pi, "write", {
      path: "make-operations.js",
      content: "console.log(JSON.stringify([{op:\"caption.edit\",cueId:\"line-8\",text:\"脚本候选\"}]))",
    });
    await call(pi, "bash", { command: "js-exec make-operations.js > operations.json" });
    const result = await call(pi, "native_edit", {
      candidate: candidate.id, requestId: "script-batch", batchFile: "operations.json",
    });
    expect(result.details.candidate.version).toBe(2);
    const candidateSnapshot = await opened.service.candidateSnapshot(view.project.id, candidate.id);
    expect(candidateSnapshot.sequence.tracks.flatMap(track =>
      track.kind === "caption" ? track.cues : [])[0]!.text).toBe("脚本候选");
    expect((await opened.service.get(view.project.id)).head.id).toBe(view.head.id);
  });

  it("refuses a candidate it was not assigned", async () => {
    const { pi, view } = await setup("edit", true);
    const other = await opened.service.createCandidate(view.project.id, 1, "另一个候选");
    expect(hookOf(pi)({
      toolName: "native_edit",
      input: { candidate: other.candidate.id, requestId: "r1", operations: [{ op: "clip.delete", clipId: "take-2" }] },
    })).toMatchObject({ block: true });
    // The other candidate was not touched.
    expect(opened.service.getCandidate(view.project.id, other.candidate.id).version).toBe(1);
  });

  it("refuses an operation that is not typed", async () => {
    const { pi, candidate } = await setup("edit");
    await expect(call(pi, "native_edit", {
      candidate: candidate.id,
      requestId: "r1",
      operations: [{ op: "timeline.razor", clipId: "take-2", atFrame: 75 }],
    })).rejects.toThrow();
  });

  it("refuses an inverted frame interval", async () => {
    const { pi, candidate } = await setup("edit");
    await expect(call(pi, "native_edit", {
      candidate: candidate.id,
      requestId: "r1",
      operations: [{ op: "caption.move", cueId: "line-8", frames: [96, 68] }],
    })).rejects.toThrow();
  });

  it("a failing operation rejects the whole batch", async () => {
    const { pi, candidate, view } = await setup("edit");
    await expect(call(pi, "native_edit", {
      candidate: candidate.id,
      requestId: "r1",
      operations: [
        { op: "caption.move", cueId: "line-8", frames: [68, 96] },
        { op: "clip.delete", clipId: "missing" },
      ],
    })).rejects.toThrow();
    // The caption did not move.
    expect(opened.service.getCandidate(view.project.id, candidate.id).version).toBe(1);
  });

  it("reports a stale candidate instead of letting Pi assume it applies", async () => {
    const { pi, candidate, view } = await setup("edit");
    await call(pi, "native_edit", {
      candidate: candidate.id,
      requestId: "r1",
      operations: [{ op: "caption.move", cueId: "line-8", frames: [68, 96] }],
    });
    // The user edits the working version while Pi is working.
    await opened.service.edit({
      project: view.project.id,
      requestId: "manual",
      baseRevision: view.head.id,
      expectedVersion: 1,
      operations: [{ op: "clip.split", clipId: "take-2", atSourcePts: 35 }],
    });
    const status = await call(pi, "native_inspect", { kind: "status" });
    expect(status.details.stale).toBe(true);
    expect(status.details.next).toContain("do not assume");
  });

  it("a second batch builds on the first", async () => {
    const { pi, candidate, ctx } = await setup("edit");
    await call(pi, "native_edit", {
      candidate: candidate.id,
      requestId: "r1",
      operations: [{ op: "caption.move", cueId: "line-8", frames: [68, 96] }],
    });
    // The turn's view advanced, so the next batch is based on what the first
    // produced rather than on a stale version.
    expect(ctx.candidateVersion).toBe(2);
    const second = await call(pi, "native_edit", {
      candidate: candidate.id,
      requestId: "r2",
      operations: [{ op: "caption.move", cueId: "line-8", frames: [70, 98] }],
    });
    expect(second.details.candidate.version).toBe(3);
  });

  it("refuses a batch over the turn budget without advancing the candidate", async () => {
    const { pi, candidate, ctx } = await setup("edit");
    ctx.budget = { operations: 1, renderSeconds: 60, candidates: 1, evidenceFrames: 12 };
    await call(pi, "native_edit", {
      candidate: candidate.id,
      requestId: "r1",
      operations: [{ op: "caption.move", cueId: "line-8", frames: [68, 96] }],
    });
    expect(opened.service.getCandidate(candidate.project, candidate.id).version).toBe(2);
    await expect(call(pi, "native_edit", {
      candidate: candidate.id,
      requestId: "r2",
      operations: [{ op: "caption.move", cueId: "line-8", frames: [70, 98] }],
    })).rejects.toMatchObject({ code: "RESOURCE_EXHAUSTED" });
    expect(opened.service.getCandidate(candidate.project, candidate.id).version).toBe(2);
    const snapshot = await opened.service.candidateSnapshot(candidate.project, candidate.id);
    expect(snapshot.sequence.tracks.flatMap(track => track.kind === "caption" ? track.cues : [])[0]!.frames).toEqual([68, 96]);
  });

  it("a batch based on a stale candidate version is refused", async () => {
    const { pi, candidate, ctx } = await setup("edit");
    await call(pi, "native_edit", {
      candidate: candidate.id,
      requestId: "r1",
      operations: [{ op: "caption.move", cueId: "line-8", frames: [68, 96] }],
    });
    // Pretend the turn never saw the result of its own first batch.
    ctx.candidateVersion = 1;
    await expect(call(pi, "native_edit", {
      candidate: candidate.id,
      requestId: "r2",
      operations: [{ op: "caption.move", cueId: "line-8", frames: [70, 98] }],
    })).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    // The candidate is still at version 2, from the first batch only.
    expect(opened.service.getCandidate(candidate.project, candidate.id).version).toBe(2);
  });
});

describe("what Pi cannot do", () => {
  it("has no tool that adopts a candidate", async () => {
    const { pi } = await setup("edit");
    // Adoption is the user's decision. Pi may only report its own review.
    for (const name of pi.tools.keys()) {
      expect(name).not.toMatch(/adopt|approve|discard/);
    }
    expect(NATIVE_TOOLS).not.toContain("native_candidate_adopt");
  });

  it("has no tool that edits the working version", async () => {
    const { pi } = await setup("edit");
    // Every write tool takes a candidate id and the hook checks it.
    const edit = pi.tools.get("native_edit")!;
    await expect(edit.execute("call", {
      candidate: "not-the-assigned-one",
      requestId: "r1",
      operations: [{ op: "clip.delete", clipId: "take-2" }],
    })).rejects.toThrow();
  });
});
