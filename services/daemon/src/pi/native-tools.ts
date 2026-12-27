/**
 * Pi tools for the native-only backend. Projects are edited through typed
 * operations on an isolated candidate, never through command strings.
 *
 * The rules the plan sets for Pi are enforced here, not in a prompt:
 *
 * - "plan only" mode may read but never writes a project or a candidate;
 * - Pi edits the candidate it was assigned and never the working version;
 * - Pi may report its own review verdict, and may not adopt a candidate;
 * - Pi may request a final export, and may not approve one.
 */
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { EditorError, editorFailure, type Prompt } from "@ave/contracts";
import { NativeOperationSchema } from "@ave/contracts";
import { z } from "zod";
import type { NativeProjectService } from "../native/service.js";
import type { Candidate } from "../native/candidates.js";
import {
  objectsOf,
  paginate,
  protectionsOf,
  TurnContextSchema,
  type Cursor,
} from "../native/context.js";
import { sequenceFrames } from "@ave/project-model";
import { scratchRoot, skillPath, type Scratch } from "./scratch.js";

/** Controlled native adapters, kept separate from the opt-in Scratch built-ins. */
export const NATIVE_TOOLS = ["native_inspect", "native_edit", "native_pixelweave"] as const;
export const NATIVE_BUILTIN_TOOLS = ["read", "bash", "edit", "write"] as const;
export const NATIVE_SESSION_TOOLS = [...NATIVE_BUILTIN_TOOLS, ...NATIVE_TOOLS] as const;

export interface NativeToolContext {
  readonly service: NativeProjectService;
  readonly projectId: string;
  readonly mode: Prompt["mode"];
  /** Production native sessions opt into the virtual /work filesystem. */
  readonly scratch?: Scratch;
  /** The candidate this turn was assigned. Pi may edit nothing else. */
  readonly candidateId: string;
  /** Monotonic version and head this turn last saw, used for checkpoint binding. */
  candidateVersion: number;
  candidateHead?: string;
  /** What the user asked for, as the turn began. */
  readonly goal?: string;
  /** Objects the user selected before the turn started. */
  readonly selection?: readonly string[];
  /** Opinions that have not been resolved yet. */
  readonly openNotes?: readonly { id: string; text: string; subject?: string; round: number }[];
  /** What this turn may still spend. */
  readonly budget?: { operations: number; renderSeconds: number; candidates: number; evidenceFrames: number };
  /** Changes a human made since the candidate was created. */
  manualChanges?: readonly { revision: string; label: string; at: number; objects: readonly string[] }[];
}

const text = (value: unknown) => ({ type: "text" as const, text: JSON.stringify(value) });
const info = (details: object) => ({ content: [text(details)], details });

const OperationList = z.array(NativeOperationSchema).min(1).max(4096);

const FrameRange = Type.Object({
  start: Type.Integer({ minimum: 0 }),
  end: Type.Integer({ minimum: 1 }),
});

const PixelRegion = Type.Object({
  x: Type.Integer({ minimum: 0, maximum: 1024 }),
  y: Type.Integer({ minimum: 0, maximum: 1024 }),
  width: Type.Integer({ minimum: 0, maximum: 1024 }),
  height: Type.Integer({ minimum: 0, maximum: 1024 }),
}, { additionalProperties: false });
const PixelBounds = Type.Object({
  x: Type.Integer({ minimum: 0, maximum: 1024 }),
  y: Type.Integer({ minimum: 0, maximum: 1024 }),
  width: Type.Integer({ minimum: 1, maximum: 1024 }),
  height: Type.Integer({ minimum: 1, maximum: 1024 }),
}, { additionalProperties: false });
const PixelObserve = Type.Object({
  crop: Type.Optional(Type.Array(Type.Integer({ minimum: 0, maximum: 1024 }), { minItems: 4, maxItems: 4 })),
  zoom: Type.Optional(Type.Number({ minimum: 1, maximum: 4 })),
  sampleMetrics: Type.Optional(Type.Boolean()),
  includePixels: Type.Optional(Type.Literal(false)),
  returnInlineImage: Type.Optional(Type.Literal(false)),
}, { additionalProperties: false });
const PixelChange = Type.Object({
  id: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$" }),
  kind: Type.Literal("vector"),
  guide: Type.Object({
    svg: Type.String({ minLength: 1, maxLength: 262144 }),
    opacity: Type.Number({ minimum: 0, maximum: 1 }),
    featherPx: Type.Optional(Type.Number({ minimum: 0, maximum: 32 })),
    matchCamera: Type.Optional(Type.Boolean()),
  }, { additionalProperties: false }),
}, { additionalProperties: false });
const pixelSha256 = { pattern: "^[a-f0-9]{64}$" } as const;
const pixelRequestId = { minLength: 1, maxLength: 96, pattern: "^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$" } as const;

/**
 * Register the native tools.
 *
 * The permission hook is installed alongside them, so a blocked call is
 * refused before the tool body runs rather than inside it.
 */
export function registerNativeTools(pi: ExtensionAPI, ctx: NativeToolContext) {
  if (ctx.scratch) {
    for (const tool of ctx.scratch.definitions()) pi.registerTool(tool);
    pi.on("before_agent_start", ({ systemPromptOptions: prompt }) => {
      prompt.cwd = scratchRoot;
      prompt.customPrompt = "You are AVE, editing a native candidate through controlled tools and private /work scratch.";
      prompt.skills = prompt.skills.map(skill => ({
        ...skill, baseDir: "/skills/" + skill.name, filePath: skillPath(skill.name),
      }));
    });
  }

  const builtin = (name: string) => (NATIVE_BUILTIN_TOOLS as readonly string[]).includes(name);
  /** Only observation is read-only within the Pixelweave adapter. */
  const readOnly = (name: string, input: unknown) =>
    name === "native_inspect" || name === "read" ||
    (name === "native_pixelweave" && (input as { action?: unknown })?.action === "observe");

  pi.on("tool_call", event => {
    try {
      if (!(NATIVE_SESSION_TOOLS as readonly string[]).includes(event.toolName)) {
        editorFailure("PERMISSION_DENIED", "工具未授权");
      }
      // "Plan only" mode reads and proposes. It never writes a project, a
      // candidate or a file, whatever the tool could otherwise do.
      if (ctx.mode === "plan" && !readOnly(event.toolName, event.input)) {
        editorFailure("PERMISSION_DENIED", "只出方案模式禁止修改工程、候选或文件");
      }
      if (builtin(event.toolName)) {
        if (!ctx.scratch) editorFailure("CAPABILITY_UNAVAILABLE", "原生会话没有隔离工作区");
        ctx.scratch.check(event.toolName, event.input);
      }
      // A native edit must name the assigned candidate. Pi cannot reach the
      // working version, another candidate, or a candidate it was not given.
      if (event.toolName === "native_edit" || event.toolName === "native_pixelweave") {
        const input = event.input as { candidate?: unknown };
        if (input.candidate !== ctx.candidateId) {
          editorFailure("PERMISSION_DENIED", "只能修改本轮被分配的候选");
        }
      }
    } catch (e) {
      return { block: true, reason: e instanceof EditorError ? e.message : "工具调用未获授权" };
    }
  });

  pi.registerTool({
    name: "native_inspect",
    label: "检查原生工程",
    description:
      "kind context (the bounded per-turn view: goal, version, manual changes, selection, protections, open notes, budget) | " +
      "state (working version: project, branches, head revision, undo/redo) | candidate (the assigned candidate and its own version) | " +
      "status (how the candidate compares with the working version now: stale or current, what each side changed, which objects both touched) | " +
      "objects (one page of every positioned object, with a cursor bound to the revision) | " +
      "revisions (the working revision chain) | pixelweave (read-only local PixelWeave capability probe). Read-only: it never changes anything. " +
      "A cursor from an older revision is refused: the project moved, so the page would no longer describe it.",
    parameters: Type.Object({
      kind: Type.String(),
      target: Type.Optional(Type.Union([Type.Literal("working"), Type.Literal("candidate")])),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
      cursor: Type.Optional(Type.Object({
        revision: Type.String(),
        offset: Type.Integer({ minimum: 0 }),
        scope: Type.String({ maxLength: 64 }),
      })),
      size: Type.Optional(Type.Integer({ minimum: 1, maximum: 4096 })),
    }, { additionalProperties: false }),
    async execute(_id, input) {
      const service = ctx.service;
      switch (input.kind) {
        case "context": {
          const view = await service.get(ctx.projectId);
          const snapshot = await service.snapshot(ctx.projectId, view.head.id);
          const candidate = service.getCandidate(ctx.projectId, ctx.candidateId);
          const status = await service.candidateStatus(ctx.projectId, ctx.candidateId);
          const objects = objectsOf(snapshot);
          // A turn without a goal cannot be given a context: there would be
          // nothing to judge the work against. Say so plainly rather than
          // letting the schema reject an empty string downstream.
          if (!ctx.goal) {
            editorFailure("INVALID_ARGUMENT", "本轮没有目标，无法给出工程上下文");
          }
          // The context is built as data and validated, so a turn cannot be
          // handed something that does not match the schema it was written for.
          const context = TurnContextSchema.parse({
            goal: { text: ctx.goal, mode: ctx.mode },
            project: {
              id: view.project.id,
              name: view.project.name,
              version: view.project.version,
              revision: view.head.id,
              frames: sequenceFrames(snapshot).toString(),
              fps: [snapshot.sequence.fps[0], snapshot.sequence.fps[1]],
              audioRate: snapshot.sequence.audioRate,
            },
            candidate: {
              id: candidate.id,
              version: candidate.version,
              head: candidate.head,
              baseRevision: candidate.baseRevision,
              stale: status.stale,
            },
            manualChanges: ctx.manualChanges ?? [],
            selection: ctx.selection ?? [],
            protections: protectionsOf(snapshot),
            openNotes: ctx.openNotes ?? [],
            budget: ctx.budget ?? { operations: 64, renderSeconds: 600, candidates: 1, evidenceFrames: 48 },
            objectCount: objects.length,
          });
          return info({
            ...context,
            next: "Use kind=objects with target=candidate to inspect your latest edits, or target=working for the user's version. "
              + "Everything here names where it came from; cite those ids rather than describing them.",
          });
        }
        case "objects": {
          const target = input.target ?? "working";
          const candidate = target === "candidate" ? service.getCandidate(ctx.projectId, ctx.candidateId) : undefined;
          const revision = candidate?.head ?? (await service.get(ctx.projectId)).head.id;
          const snapshot = candidate
            ? await service.candidateSnapshot(ctx.projectId, candidate.id)
            : await service.snapshot(ctx.projectId, revision);
          const page = paginate(
            objectsOf(snapshot), revision, candidate ? `objects:${candidate.id}` : "objects",
            input.cursor as Cursor | undefined, input.size ?? 64,
          );
          return info({
            items: page.items,
            total: page.total,
            revision: page.revision,
            target,
            ...(page.next ? { next: page.next } : {}),
            ...(page.next ? {} : { next: "This was the last page." }),
          });
        }
        case "state": {
          const view = await service.get(ctx.projectId);
          return info({
            project: { id: view.project.id, name: view.project.name, version: view.project.version },
            activeBranch: view.project.activeBranch,
            branches: view.branches.map(branch => ({ id: branch.id, name: branch.name, head: branch.head })),
            revision: {
              id: view.head.id, parent: view.head.parent,
              contentHash: view.head.contentHash, label: view.head.label,
            },
            canUndo: view.canUndo,
            canRedo: view.canRedo,
          });
        }
        case "candidate": {
          const candidate: Candidate = service.getCandidate(ctx.projectId, ctx.candidateId);
          return info({
            id: candidate.id,
            name: candidate.name,
            baseRevision: candidate.baseRevision,
            head: candidate.head,
            version: candidate.version,
            status: candidate.status,
          });
        }
        case "status": {
          // A stale candidate is reported, never merged. Pi sees the same
          // report the user would, so it cannot act on a stale assumption.
          const status = await service.candidateStatus(ctx.projectId, ctx.candidateId);
          return info({
            ...status,
            next: status.stale
              ? "The working version moved since this candidate was created. Report the conflicts; do not assume your candidate still applies."
              : "The working version has not moved. This candidate still applies to it.",
          });
        }
        case "revisions": {
          const view = await service.get(ctx.projectId);
          const chain: { id: string; parent: string | null; label: string }[] = [];
          let id: string | null = view.head.id;
          while (id && chain.length < 64) {
            const revision = service.revisionOf(ctx.projectId, id);
            chain.push({ id: revision.id, parent: revision.parent, label: revision.label });
            id = revision.parent;
          }
          return info({ revisions: chain });
        }
        case "pixelweave": {
          return info(await service.pixelweaveCapabilities());
        }
        default:
          editorFailure("INVALID_ARGUMENT", "未知的原生工程检查操作");
      }
    },
  });

  pi.registerTool({
    name: "native_edit",
    label: "编辑候选",
    description:
      "Apply one atomic batch of typed operations to the assigned candidate. The working version is never touched. " +
      "Provide either inline operations or batchFile, a relative JSON array inside the isolated /work scratch. " +
      "Operations: asset.bind | clip.place | clip.trim | clip.split | clip.move | clip.delete | clip.rippleDelete | clip.retime | " +
      "clip.transform | caption.add | caption.move | caption.edit | layer.place | layer.transform | audio.gain. " +
      "Each takes explicit ids and half-open [start, end) intervals. Any failure rejects the whole batch. " +
      "Check kind=status afterwards: the working version may have moved while you were editing.",
    parameters: Type.Object({
      candidate: Type.String(),
      requestId: Type.String({ maxLength: 128 }),
      label: Type.Optional(Type.String({ maxLength: 180 })),
      operations: Type.Optional(Type.Array(Type.Object({
        op: Type.String(),
        clipId: Type.Optional(Type.String()),
        cueId: Type.Optional(Type.String()),
        layerId: Type.Optional(Type.String()),
        assetId: Type.Optional(Type.String()),
        sha256: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
        videoTimeBase: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { minItems: 2, maxItems: 2 })),
        audioRate: Type.Optional(Type.Integer({ minimum: 1 })),
        audioChannels: Type.Optional(Type.Integer({ minimum: 1 })),
        geometry: Type.Optional(Type.Any()),
        color: Type.Optional(Type.Any()),
        trackId: Type.Optional(Type.String()),
        fontId: Type.Optional(Type.String()),
        text: Type.Optional(Type.String({ maxLength: 4096 })),
        sourcePts: Type.Optional(FrameRange),
        frames: Type.Optional(FrameRange),
        sourceRevision: Type.Optional(Type.String()),
        sourceFrame: Type.Optional(Type.Integer({ minimum: 0 })),
        sourceBounds: Type.Optional(Type.Array(Type.Integer({ minimum: 0 }), { minItems: 4, maxItems: 4 })),
        order: Type.Optional(Type.Integer()),
        atFrame: Type.Optional(Type.Integer({ minimum: 0 })),
        atSourcePts: Type.Optional(Type.Integer({ minimum: 0 })),
        speed: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
        scale: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
        opacity: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
        anchor: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
        gain: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
        reverse: Type.Optional(Type.Boolean()),
        headClipId: Type.Optional(Type.String()),
        tailClipId: Type.Optional(Type.String()),
      }), { minItems: 1, maxItems: 4096 })),
      batchFile: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    }, { additionalProperties: false }),
    async execute(_id, input, signal) {
      // The permission hook refuses a foreign candidate and plan mode before
      // the tool runs. The body checks again, because a tool body that trusts
      // its caller is one refactor away from being reachable directly.
      if (ctx.mode === "plan") {
        editorFailure("PERMISSION_DENIED", "只出方案模式禁止修改工程或候选");
      }
      if (input.candidate !== ctx.candidateId) {
        editorFailure("PERMISSION_DENIED", "只能修改本轮被分配的候选");
      }
      // A cancelled turn must not still write. Checking here means a batch
      // that was abandoned mid-flight leaves the candidate where it was.
      signal?.throwIfAborted();
      if ((input.batchFile === undefined) === (input.operations === undefined)) {
        editorFailure("INVALID_ARGUMENT", "请选择直接操作或 /work 中的操作文件之一");
      }
      let raw: unknown = input.operations;
      if (input.batchFile !== undefined) {
        if (!ctx.scratch) editorFailure("CAPABILITY_UNAVAILABLE", "原生会话没有隔离工作区");
        raw = await ctx.scratch.json(input.batchFile);
      }
      const operations = OperationList.parse(raw);
      // The budget belongs to the turn, not to the model's honesty. Refuse an
      // excess batch before the service can change the candidate version.
      if (ctx.budget) {
        if (operations.length > ctx.budget.operations) {
          editorFailure("RESOURCE_EXHAUSTED", `本轮操作预算不足：还剩 ${ctx.budget.operations}，本批需要 ${operations.length}`);
        }
        ctx.budget.operations -= operations.length;
      }
      const result = await ctx.service.editCandidate({
        project: ctx.projectId,
        candidate: ctx.candidateId,
        requestId: input.requestId,
        expectedVersion: ctx.candidateVersion,
        ...(input.label ? { label: input.label } : {}),
        operations,
        signal,
      });
      // The turn's view of the candidate moves with it, so the next batch is
      // based on what this one produced and checkpoints bind to that exact head.
      ctx.candidateVersion = result.candidate.version;
      ctx.candidateHead = result.candidate.head;
      const status = await ctx.service.candidateStatus(ctx.projectId, ctx.candidateId);
      return info({
        candidate: { id: result.candidate.id, version: result.candidate.version, head: result.candidate.head },
        diff: result.apply.diff,
        affected: result.apply.affected.map(range => ({
          start: range.start.toString(), end: range.end.toString(), reason: range.reason,
        })),
        created: result.apply.created,
        stale: status.stale,
        next: status.stale
          ? "The working version moved. Report the conflicts to the user; your candidate does not apply to it any more."
          : "Inspect the affected ranges, then report what you saw.",
      });
    },
  });

  pi.registerTool({
    name: "native_pixelweave",
    label: "PixelWeave 精修",
    description:
      "Controlled access to the private PixelWeave 0.4.1-ave.1 runtime; never accepts a host path or executable. " +
      "action=observe is read-only and allowed in plan mode. action=prepare creates an owner-approval digest without changing the candidate; Pi cannot commit. " +
      "action=convert converts a project PNG to lossless spans SVG and binds only the asset to the assigned candidate. " +
      "action=render renders a candidate SVG to PNG, audits it against an independent project PNG reference, and binds only the asset. " +
      "Edit prepare accepts one verified vector change batch on frame 0, with explicit authorized/protected regions, opacity, featherPx (0..32), and matchCamera. Maximum side: 1024. " +
      "Owner commit mandatory-runs verify and project audit; render mandatory-runs standalone audit. Reports are sanitized and bounded.",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("observe"), Type.Literal("prepare"),
        Type.Literal("convert"), Type.Literal("render"),
      ]),
      candidate: Type.String(),
      requestId: Type.Optional(Type.String(pixelRequestId)),
      sourceSha256: Type.String(pixelSha256),
      referenceSha256: Type.Optional(Type.String(pixelSha256)),
      observe: Type.Optional(PixelObserve),
      frame: Type.Optional(Type.Integer({ minimum: 0, maximum: 0 })),
      bounds: Type.Optional(PixelBounds),
      protect: Type.Optional(PixelRegion),
      frames: Type.Optional(Type.Array(Type.Integer({ minimum: 0 }), { minItems: 2, maxItems: 2 })),
      trackId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      intent: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
      changes: Type.Optional(Type.Array(PixelChange, { minItems: 1, maxItems: 16 })),
      precision: Type.Optional(Type.Literal("srgb8-derived")),
    }, { additionalProperties: false }),
    async execute(_id, input, signal) {
      const action = input.action;
      if (ctx.mode === "plan" && action !== "observe") {
        editorFailure("PERMISSION_DENIED", "只出方案模式只能 observe，禁止 PixelWeave 写操作");
      }
      if (input.candidate !== ctx.candidateId) {
        editorFailure("PERMISSION_DENIED", "只能操作本轮被分配的候选");
      }
      const common = ["action", "candidate", "sourceSha256"];
      const allowed = action === "observe" ? [...common, "observe"]
        : action === "prepare" ? [...common, "requestId", "observe", "frame", "bounds", "protect", "frames", "trackId", "intent", "changes", "precision"]
          : action === "convert" ? [...common, "requestId"]
            : [...common, "requestId", "referenceSha256"];
      if (Object.keys(input).some(key => !allowed.includes(key))) {
        editorFailure("INVALID_ARGUMENT", "该 PixelWeave 动作包含不适用的参数");
      }
      const required = (fields: readonly string[]) => {
        for (const field of fields) {
          if ((input as unknown as Record<string, unknown>)[field] === undefined) {
            editorFailure("INVALID_ARGUMENT", `PixelWeave ${action} 缺少 ${field}`);
          }
        }
      };
      if (action === "observe") required([]);
      else if (action === "prepare") {
        required(["requestId", "frame", "bounds", "protect", "frames", "trackId", "intent", "changes"]);
      } else if (action === "convert") required(["requestId"]);
      else if (action === "render") required(["requestId", "referenceSha256"]);
      else editorFailure("INVALID_ARGUMENT", "Pi 不能提交或执行未验收的 PixelWeave 动作");
      signal?.throwIfAborted();
      if (action !== "observe" && ctx.budget) {
        if (ctx.budget.operations < 1) editorFailure("RESOURCE_EXHAUSTED", "本轮 PixelWeave 操作预算不足");
        ctx.budget.operations -= 1;
      }
      const current = ctx.service.getCandidate(ctx.projectId, ctx.candidateId);
      const revision = ctx.candidateHead ?? current.head;
      const base = {
        project: ctx.projectId,
        candidate: ctx.candidateId,
        expectedVersion: ctx.candidateVersion,
        revision,
        sourceSha256: input.sourceSha256,
        actor: { device: "pi", role: "pi" as const },
        signal: signal ?? new AbortController().signal,
      };
      const candidateSummary = (candidate: { id: string; version: number; head: string }) => ({
        id: candidate.id, version: candidate.version, head: candidate.head,
      });

      if (action === "observe") {
        const result = await ctx.service.pixelweaveObserveCandidate({
          ...base,
          ...(input.observe ? { observe: input.observe } : {}),
        });
        return info({
          candidate: candidateSummary(result.candidate),
          observe: result.observe,
          isolated: result.isolated,
          next: "Read-only observation; the candidate, working version and CAS were not changed.",
        });
      }
      if (action === "prepare") {
        const result = await ctx.service.pixelweaveEditCandidate({
          ...base,
          requestId: input.requestId!,
          frame: input.frame!,
          bounds: input.bounds!,
          protect: input.protect!,
          frames: input.frames as [number, number],
          trackId: input.trackId!,
          intent: input.intent!,
          changes: input.changes!,
          ...(input.precision ? { precision: input.precision } : {}),
          ...(input.observe ? { observe: input.observe } : {}),
          stage: "prepare",
        });
        if (result.stage !== "prepare") editorFailure("WORKER_FAILED", "PixelWeave 返回了错误的准备阶段");
        return info({
          stage: result.stage,
          approvalDigest: result.approvalDigest,
          ...(result.preview ? { preview: result.preview } : {}),
          prepared: result.prepared,
          draft: result.draft,
          ...(result.observe !== undefined ? { observe: result.observe } : {}),
          isolated: result.isolated,
          next: "Pi cannot commit. The owner must approve the same digest through native.pixelweave.commit.",
        });
      }

      const result = await ctx.service.pixelweaveMediaTool({
        ...base,
        tool: action,
        requestId: input.requestId!,
        ...(action === "render" ? { referenceSha256: input.referenceSha256! } : {}),
      });
      ctx.candidateVersion = result.candidate.version;
      ctx.candidateHead = result.candidate.head;
      return info({
        tool: result.tool,
        candidate: candidateSummary(result.candidate),
        asset: result.asset,
        report: result.report,
        ...(result.audit !== undefined ? { audit: result.audit } : {}),
        ...(result.size ? { size: result.size } : {}),
        isolated: result.isolated,
        next: "Only the asset was bound to this candidate; no timeline layer was placed. Inspect it before any native_edit layer.place.",
      });
    },
  });
}
