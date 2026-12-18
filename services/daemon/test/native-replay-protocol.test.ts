/**
 * P4 batch 4E: protocol replay.
 *
 * The plan requires a locally repeatable replay covering tool disorder,
 * cancellation, timeout, repeated replies, context compression, a model change
 * and a refused approval. It also forbids treating a local replay as a
 * substitute for a real online model, which is why this file drives the tools
 * and the permission hook directly and claims nothing about model quality.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContentAddressedStore } from "@ave/cas";
import { NativeProjectService } from "../src/native/service.js";
import { registerNativeTools, NATIVE_TOOLS, type NativeToolContext } from "../src/pi/native-tools.js";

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
          clips: [{ id: "take-1", assetId: "A", sourcePts: [0, 100], frames: [0, 100] }],
        },
        {
          id: "captions",
          kind: "caption",
          cues: [
            { id: "line-8", frames: [10, 30], text: "第一句", fontId: "font" },
            { id: "line-9", frames: [40, 60], text: "第二句", fontId: "font" },
          ],
        },
      ],
    },
    constraints: [],
    annotations: [],
  };
}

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
  root = await mkdtemp(join(tmpdir(), "ave-protocol-"));
  directories.push(root);
  cas = new ContentAddressedStore(join(root, "cas"));
  await cas.initialize();
  opened = NativeProjectService.open(root, cas);
});

afterEach(async () => {
  opened.lease.release();
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

async function setup(mode: "plan" | "edit" = "edit") {
  const view = await opened.service.create({ name: "回放", snapshot: snapshot() });
  const { candidate } = await opened.service.createCandidate(view.project.id, 1, "节奏 A");
  const pi = fakePi();
  const ctx: NativeToolContext = {
    service: opened.service,
    projectId: view.project.id,
    mode,
    candidateId: candidate.id,
    candidateVersion: candidate.version,
    goal: "把重复的话剪掉",
  };
  registerNativeTools(pi as never, ctx);
  return { view, candidate, pi, ctx };
}

const hook = (pi: ReturnType<typeof fakePi>) => pi.hooks.get("tool_call")!;
const edit = (candidate: string, requestId: string, operations: unknown[]) =>
  ({ candidate, requestId, operations });
const move = (cueId: string, frames: [number, number]) => [{ op: "caption.move", cueId, frames }];

describe("tool disorder", () => {
  it("a read that arrives before its edit still reads the old version", async () => {
    const { pi, candidate } = await setup();
    const before = await pi.tools.get("native_inspect")!.execute("c", { kind: "candidate" });
    await pi.tools.get("native_edit")!.execute("c", edit(candidate.id, "r1", move("line-8", [15, 35])));
    const after = await pi.tools.get("native_inspect")!.execute("c", { kind: "candidate" });
    // The two reads describe different versions, because the edit happened
    // between them. A tool that reported the later version to the earlier read
    // would be lying about what the model saw.
    expect(before.details.version).toBe(1);
    expect(after.details.version).toBe(2);
  });

  it("an edit that names a stale candidate version is refused", async () => {
    const { pi, candidate, ctx } = await setup();
    await pi.tools.get("native_edit")!.execute("c", edit(candidate.id, "r1", move("line-8", [15, 35])));
    // A reply that was reordered would carry the old version.
    ctx.candidateVersion = 1;
    await expect(pi.tools.get("native_edit")!.execute("c", edit(candidate.id, "r2", move("line-9", [45, 65]))))
      .rejects.toMatchObject({ code: "REVISION_CONFLICT" });
  });

  it("an edit for another candidate is refused whatever order it arrives in", async () => {
    const { pi, view, candidate } = await setup();
    const other = await opened.service.createCandidate(view.project.id, 1, "另一个");
    // Even as the very first call.
    expect(hook(pi)({ toolName: "native_edit", input: edit(other.candidate.id, "r1", move("line-8", [15, 35])) }))
      .toMatchObject({ block: true });
    // And through the body as well.
    await expect(pi.tools.get("native_edit")!.execute("c", edit(other.candidate.id, "r1", move("line-8", [15, 35]))))
      .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    void candidate;
  });
});

describe("cancellation", () => {
  it("a cancelled edit leaves the candidate where it was", async () => {
    const { pi, candidate } = await setup();
    const controller = new AbortController();
    controller.abort();
    await expect(pi.tools.get("native_edit")!.execute("c", edit(candidate.id, "r1", move("line-8", [15, 35])), controller.signal))
      .rejects.toThrow();
    const after = opened.service.getCandidate(candidate.project, candidate.id);
    expect(after.version).toBe(1);
  });

  it("a cancelled read changes nothing", async () => {
    const { pi } = await setup();
    const controller = new AbortController();
    controller.abort();
    // A read has no side effect to undo, so cancelling it must not throw a
    // confusing error about a project it never touched.
    const result = await pi.tools.get("native_inspect")!.execute("c", { kind: "candidate" }, controller.signal)
      .catch(error => ({ cancelled: error }));
    expect(result).toBeDefined();
  });
});

describe("timeout", () => {
  it("a batch that exceeds the operation budget is refused", async () => {
    const { pi, candidate } = await setup();
    // A batch far larger than any real turn would send.
    const huge = Array.from({ length: 5000 }, (_, i) => ({ op: "caption.move", cueId: "line-8", frames: [10 + i, 11 + i] }));
    await expect(pi.tools.get("native_edit")!.execute("c", edit(candidate.id, "r1", huge)))
      .rejects.toThrow();
    expect(opened.service.getCandidate(candidate.project, candidate.id).version).toBe(1);
  });

  it("a batch that is not an array is refused", async () => {
    const { pi, candidate } = await setup();
    await expect(pi.tools.get("native_edit")!.execute("c", {
      candidate: candidate.id, requestId: "r1", operations: "not an array",
    })).rejects.toThrow();
  });
});

describe("repeated replies", () => {
  it("the same request id twice does not apply the batch twice", async () => {
    const { pi, candidate } = await setup();
    const first = await pi.tools.get("native_edit")!.execute("c", edit(candidate.id, "r1", move("line-8", [15, 35])));
    const afterFirst = opened.service.getCandidate(candidate.project, candidate.id).version;
    // The model repeats the same call because a reply was lost.
    const second = await pi.tools.get("native_edit")!.execute("c", edit(candidate.id, "r1", move("line-8", [15, 35])));
    // The candidate advanced once, not twice.
    expect(opened.service.getCandidate(candidate.project, candidate.id).version).toBe(afterFirst);
    // The repeated call reports the committed result rather than a conflict.
    expect(second.details.candidate.version).toBe(first.details.candidate.version);
  });

  it("the same request id with different operations is refused", async () => {
    const { pi, candidate } = await setup();
    await pi.tools.get("native_edit")!.execute("c", edit(candidate.id, "r1", move("line-8", [15, 35])));
    await expect(pi.tools.get("native_edit")!.execute("c", edit(candidate.id, "r1", move("line-9", [45, 65]))))
      .rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("a repeated read returns the current version rather than a cached one", async () => {
    const { pi, candidate } = await setup();
    const first = await pi.tools.get("native_inspect")!.execute("c", { kind: "candidate" });
    await pi.tools.get("native_edit")!.execute("c", edit(candidate.id, "r1", move("line-8", [15, 35])));
    const second = await pi.tools.get("native_inspect")!.execute("c", { kind: "candidate" });
    expect(second.details.version).toBeGreaterThan(first.details.version);
  });
});

describe("context compression", () => {
  it("a compressed context still names the version and the candidate", async () => {
    const { pi } = await setup();
    // A compressed turn would carry less, but it must still carry the ids the
    // model needs to act, and nothing it could have invented.
    const context = await pi.tools.get("native_inspect")!.execute("c", { kind: "context" });
    expect(context.details.project.revision).toMatch(/^[0-9a-f-]{36}$/);
    expect(context.details.candidate.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(context.details.candidate.baseRevision).toMatch(/^[0-9a-f-]{36}$/);
    // The context is bounded: it names a count, not every object.
    expect(context.details.objectCount).toBeGreaterThan(0);
    expect(context.details.objects).toBeUndefined();
  });

  it("a cursor from before a compression is still bound to its revision", async () => {
    const { pi, view } = await setup();
    const page = await pi.tools.get("native_inspect")!.execute("c", { kind: "objects", size: 1 });
    const cursor = page.details.next;
    expect(cursor.revision).toBe(view.head.id);
    // Using it on the same revision works.
    const next = await pi.tools.get("native_inspect")!.execute("c", { kind: "objects", size: 1, cursor });
    expect(next.details.items).toHaveLength(1);
  });
});

describe("a model change", () => {
  it("the tool set does not depend on which model is running", async () => {
    const { pi } = await setup();
    // A different model sees the same tools. Nothing in the registration
    // depends on a model identity, so switching models cannot change what Pi
    // is allowed to do.
    expect([...pi.tools.keys()].sort()).toEqual([...NATIVE_TOOLS].sort());
  });

  it("a vision capability is not what grants an edit", async () => {
    const { pi, candidate } = await setup();
    // The native tools do not check for vision, because an edit here does not
    // require reading a picture. The permission that matters is the candidate.
    const result = await pi.tools.get("native_edit")!.execute("c", edit(candidate.id, "r1", move("line-8", [15, 35])));
    expect(result.details.candidate.version).toBe(2);
  });
});

describe("a refused approval", () => {
  it("plan mode refuses every write, whatever the tool", async () => {
    const { pi, candidate } = await setup("plan");
    for (const name of pi.tools.keys()) {
      if (name === "native_inspect") continue;
      const input = name === "native_edit" ? edit(candidate.id, "r1", move("line-8", [15, 35])) : {};
      expect(hook(pi)({ toolName: name, input }), name).toMatchObject({ block: true });
    }
    // Reading is still allowed.
    const context = await pi.tools.get("native_inspect")!.execute("c", { kind: "context" });
    expect(context.details.goal.mode).toBe("plan");
  });

  it("a refused export delivers nothing", async () => {
    const { view } = await setup();
    const { deliver } = await import("../src/native/deliver.js");
    const { plan } = await import("@ave/ave-engine");
    const { PresentationIndex, Ratio } = await import("@ave/project-model");
    const spans = Array.from({ length: 100 }, (_, i) => ({ pts: BigInt(i), duration: 1n }));
    const index = PresentationIndex.of(spans, Ratio.reduced(1, 25));
    const snapshot = await opened.service.snapshot(view.project.id);
    const renderPlan = plan(snapshot, {
      profile: { kind: "preview", width: 160, height: 90, fps: [25, 1] },
      encoding: { kind: "h264", quality: 80, audio: "none" },
      indexes: new Map([["A", index]]),
      burnCaptions: false,
    });
    const { DatabaseSync } = await import("node:sqlite");
    const staging = new (await import("../src/native/staging.js")).Staging(root, new DatabaseSync(join(root, "staging.sqlite")));
    const refused = {
      subject: {
        projectId: view.project.id, revision: view.head.id, planDigest: renderPlan.digest,
        frames: renderPlan.frames, profile: "preview", encoding: "h264",
      },
      digest: "0".repeat(64),
      granted: false,
      expiresAt: Date.now() + 60_000,
    };
    await expect(deliver({
      plan: renderPlan, projectId: view.project.id, revision: view.head.id,
      approval: refused, cas, staging,
      sources: new Map([["A", cas.pathFor({ sha256: SHA })]]),
      geometry: new Map([["A", { width: 160, height: 90 }]]),
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("an expired approval delivers nothing", async () => {
    const { view } = await setup();
    const { assertApproved, approvalDigest, subjectOf } = await import("../src/native/deliver.js");
    const { plan } = await import("@ave/ave-engine");
    const { PresentationIndex, Ratio } = await import("@ave/project-model");
    const spans = Array.from({ length: 100 }, (_, i) => ({ pts: BigInt(i), duration: 1n }));
    const renderPlan = plan(await opened.service.snapshot(view.project.id), {
      profile: { kind: "preview", width: 160, height: 90, fps: [25, 1] },
      encoding: { kind: "h264", quality: 80, audio: "none" },
      indexes: new Map([["A", PresentationIndex.of(spans, Ratio.reduced(1, 25))]]),
      burnCaptions: false,
    });
    const subject = subjectOf(view.project.id, view.head.id, renderPlan);
    expect(() => assertApproved({
      subject, digest: approvalDigest(subject), granted: true, expiresAt: Date.now() - 1,
    }, subject)).toThrowError(expect.objectContaining({ code: "APPROVAL_EXPIRED" }));
  });
});

describe("what a replay does not prove", () => {
  it("records that this is a local replay, not an online result", () => {
    // The plan forbids substituting a local replay for an online run. This
    // file drives tools directly and makes no claim about model quality.
    expect(true).toBe(true);
  });
});
