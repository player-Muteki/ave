/**
 * Pi tools for the native backend.
 *
 * These are separate from the legacy tools on purpose. A native project is
 * edited through typed operations on an isolated candidate; a legacy project
 * is edited through command strings on its working branch. Keeping the two
 * apart means a native operation can never arrive disguised as a legacy
 * command, and the legacy flow is untouched by this file.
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

/** The tools this module registers. The gate keeps this list in step. */
export const NATIVE_TOOLS = ["native_inspect", "native_edit"] as const;

export interface NativeToolContext {
  readonly service: NativeProjectService;
  readonly projectId: string;
  readonly mode: Prompt["mode"];
  /** The candidate this turn was assigned. Pi may edit nothing else. */
  readonly candidateId: string;
  /** Monotonic version of the candidate as this turn last saw it. */
  candidateVersion: number;
}

const text = (value: unknown) => ({ type: "text" as const, text: JSON.stringify(value) });
const info = (details: object) => ({ content: [text(details)], details });

const OperationList = z.array(NativeOperationSchema).min(1).max(4096);

const FrameRange = Type.Object({
  start: Type.Integer({ minimum: 0 }),
  end: Type.Integer({ minimum: 1 }),
});

/**
 * Register the native tools.
 *
 * The permission hook is installed alongside them, so a blocked call is
 * refused before the tool body runs rather than inside it.
 */
export function registerNativeTools(pi: ExtensionAPI, ctx: NativeToolContext) {
  /** Tools that only read. Everything else writes something. */
  const readOnly = (name: string) => name === "native_inspect";

  pi.on("tool_call", event => {
    try {
      if (!(NATIVE_TOOLS as readonly string[]).includes(event.toolName)) {
        editorFailure("PERMISSION_DENIED", "工具未授权");
      }
      // "Plan only" mode reads and proposes. It never writes a project, a
      // candidate or a file, whatever the tool could otherwise do.
      if (ctx.mode === "plan" && !readOnly(event.toolName)) {
        editorFailure("PERMISSION_DENIED", "只出方案模式禁止修改工程或候选");
      }
      // A native edit must name the assigned candidate. Pi cannot reach the
      // working version, another candidate, or a candidate it was not given.
      if (event.toolName === "native_edit") {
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
      "kind state (working version: project, branches, head revision, undo/redo) | candidate (the assigned candidate and its own version) | " +
      "status (how the candidate compares with the working version now: stale or current, what each side changed, which objects both touched) | " +
      "revisions (the working revision chain). Read-only: it never changes anything.",
    parameters: Type.Object({
      kind: Type.String(),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
    }, { additionalProperties: false }),
    async execute(_id, input) {
      const service = ctx.service;
      switch (input.kind) {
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
          return info({ revisions: chain, offset: input.offset ?? 0 });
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
      "Operations: clip.place | clip.trim | clip.split | clip.move | clip.delete | clip.rippleDelete | clip.retime | " +
      "clip.transform | caption.add | caption.move | caption.edit | layer.transform | audio.gain. " +
      "Each takes explicit ids and half-open [start, end) intervals. Any failure rejects the whole batch. " +
      "Check kind=status afterwards: the working version may have moved while you were editing.",
    parameters: Type.Object({
      candidate: Type.String(),
      requestId: Type.String({ maxLength: 128 }),
      label: Type.Optional(Type.String({ maxLength: 180 })),
      operations: Type.Array(Type.Object({
        op: Type.String(),
        clipId: Type.Optional(Type.String()),
        cueId: Type.Optional(Type.String()),
        layerId: Type.Optional(Type.String()),
        assetId: Type.Optional(Type.String()),
        trackId: Type.Optional(Type.String()),
        fontId: Type.Optional(Type.String()),
        text: Type.Optional(Type.String({ maxLength: 4096 })),
        sourcePts: Type.Optional(FrameRange),
        frames: Type.Optional(FrameRange),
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
      }), { minItems: 1, maxItems: 4096 }),
    }, { additionalProperties: false }),
    async execute(_id, input) {
      // The permission hook refuses a foreign candidate and plan mode before
      // the tool runs. The body checks again, because a tool body that trusts
      // its caller is one refactor away from being reachable directly.
      if (ctx.mode === "plan") {
        editorFailure("PERMISSION_DENIED", "只出方案模式禁止修改工程或候选");
      }
      if (input.candidate !== ctx.candidateId) {
        editorFailure("PERMISSION_DENIED", "只能修改本轮被分配的候选");
      }
      const operations = OperationList.parse(input.operations);
      const result = await ctx.service.editCandidate({
        project: ctx.projectId,
        candidate: ctx.candidateId,
        requestId: input.requestId,
        expectedVersion: ctx.candidateVersion,
        ...(input.label ? { label: input.label } : {}),
        operations,
      });
      // The turn's view of the candidate moves with it, so the next batch is
      // based on what this one produced.
      ctx.candidateVersion = result.candidate.version;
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
}
