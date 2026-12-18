import { randomUUID } from "node:crypto";
import type { LocalWorkspace } from "../workspace.js";
import { sendVideo, type VideoLink } from "./video-link.js";
import { Type } from "typebox";
import { CritiqueSchema, IdSchema, WorkRequestSchema, type Review, type Turn } from "@ave/contracts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  BatchSchema, DocumentCommandSchema, EditorError, ExportOptionsSchema, RangeSchema, editorFailure,
  type Job, type Project, type Prompt,
} from "@ave/contracts";
import { ObservationSchema } from "../observe.js";
import { policy } from "../command-policy.js";
import { pixelweave } from "../pixelweave.js";
import type { Studio } from "../studio.js";
import { scratchRoot, skillPath, type Scratch } from "./scratch.js";

export const activeTools = [
  "read", "bash", "edit", "write", "send_video", "media_inspect", "filmcraft_inspect", "filmcraft_run", "python_execute", "vision_gen", "pixelweave",
];
const frameRange = Type.Object({ start: Type.Integer({ minimum: 0 }), end: Type.Integer({ minimum: 1 }) });
const numbers = Type.Array(Type.Integer({ minimum: 0 }));
const commands = Type.Array(Type.Object({ id: Type.String(), params: Type.Optional(Type.Record(Type.String(), Type.Unknown())) }));
const text = (value: unknown) => ({ type: "text" as const, text: JSON.stringify(value) });
const image = (data: Buffer, mimeType: string) => ({ type: "image" as const, data: data.toString("base64"), mimeType });
const info = (details: object) => ({ content: [text(details)], details });

export interface ToolContext {
  studio: Studio;
  project: Project;
  mode: Prompt["mode"];
  userRequest?: string;
  scratch: Scratch;
  workspace?: LocalWorkspace;
  turn: Turn;
  vision: boolean;
  readonly needsReview: boolean;
  evidence?: Review;
  attachVideo(link: VideoLink): void;
  report(review: Review): void;
  wait(job: Job, signal?: AbortSignal): Promise<Job>;
}

export function registerTools(pi: ExtensionAPI, ctx: ToolContext) {
  const { scratch, studio } = ctx;
  for (const tool of scratch.definitions()) pi.registerTool(tool);
  // SessionManager still owns the real session directory. Model requests
  // describe the virtual filesystem exposed by the four tool operations.
  pi.on("before_agent_start", ({ systemPromptOptions: prompt }) => {
    prompt.cwd = scratchRoot;
    prompt.customPrompt = "You are AVE, a video editor running in Pi. Use the provided tools and inspect evidence before editing.";
    prompt.skills = prompt.skills.map(skill => ({
      ...skill, baseDir: "/skills/" + skill.name, filePath: skillPath(skill.name),
    }));
  });
  let generation = 0;
  let shownAt = -1;
  let reminder = "";
  pi.on("turn_start", () => { generation++; });
  pi.on("agent_end", event => {
    const last = event.messages.at(-1);
    if (!ctx.needsReview || last?.role !== "assistant" || last.stopReason !== "stop") return;
    const key = ctx.project.revision + ":" + ctx.evidence?.verdict;
    // One reminder per state. Pi owns continuations and tool scheduling. An
    // unchanged state fails closed instead of generating repeated prompts.
    if (key === reminder) return;
    reminder = key;
    pi.sendUserMessage(ctx.project.selfReview === "refine"
      ? "本轮回看未通过。依照问题清单精修，重新渲染并复查。"
      : "本轮改动还没有通过回看。请检查实际渲染并提交 critique，无法判断则说明原因。",
      { deliverAs: "followUp", expandPromptTemplates: false });
  });
  async function watch(range?: { start: number; end: number }, frames?: number[], signal?: AbortSignal, offset = 0) {
    const p = ctx.project;
    const page = offset && ctx.evidence?.revision === p.revision ? ctx.evidence.range : undefined;
    const window = range ?? page ?? studio.review.window(ctx.turn, p, frames);
    const job = await ctx.wait(await studio.preview(p.id, p.version, window), signal);
    const observed = await studio.review.watch(ctx.turn, p, job, frames, signal, offset);
    const { review, sheet, audio } = observed;
    ctx.evidence = review;
    shownAt = generation;
    const details = {
      ...review, sheet, audio, changes: p.changes, qa: job.result?.qa,
      remaining: observed.remaining, remainingCount: observed.remainingCount,
      next: observed.remainingCount
        ? "Preview the uncovered frame ranges in remaining. Critique the latest round after reviewing all changes."
        : "Inspect this evidence, then call filmcraft_inspect kind=critique, round, verdict=pass|refine and notes.",
    };
    return { content: [text(details), image(observed.image, "image/jpeg")], details };
  }

  pi.on("tool_call", event => {
    try {
      if (!activeTools.includes(event.toolName)) editorFailure("PERMISSION_DENIED", "工具未授权");
      const inspection = event.toolName === "pixelweave" ? pixelweave.readOnly(event.input.operation)
        : event.toolName === "vision_gen" && (event.input.task === "inspect" || event.input.task === "capabilities");
      if (ctx.mode === "plan" && !inspection && ["write", "edit", "bash", "filmcraft_run", "python_execute", "vision_gen", "pixelweave"].includes(event.toolName))
        editorFailure("PERMISSION_DENIED", "只出方案模式禁止修改工程、写文件或调用生成工具");
      if (["filmcraft_run", "python_execute"].includes(event.toolName) && !ctx.vision)
        editorFailure("PERMISSION_DENIED", "需要支持图像输入的模型才能修改并回看工程");
      scratch.check(event.toolName, event.input);
    } catch (e) {
      return { block: true, reason: e instanceof EditorError ? e.message : "工具调用未获授权" };
    }
  });

  pi.registerTool({
    name: "send_video", label: "发送视频",
    description: "Attach an AVE sidebar video to your chat reply. action list returns available jobs and source assets. " +
      "action send uses target latest (most recent video), export (latest approved video export), preview (latest full preview), " +
      "current (render or reuse current timeline), job (specific listed job id), or source (original asset id). " +
      "Use the conversation to resolve pronouns and indirect requests. Multiple calls can attach multiple videos. " +
      "Queued renders become clickable when ready. This never creates a public URL or uploads a file.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("list"),Type.Literal("send")]),
      target: Type.Optional(Type.Union([Type.Literal("latest"),Type.Literal("export"),Type.Literal("preview"),
        Type.Literal("current"),Type.Literal("job"),Type.Literal("source")])),
      id: Type.Optional(Type.String({maxLength:128})), offset: Type.Optional(Type.Integer({minimum:0})),
    }, {additionalProperties:false}),
    async execute(_id,input,signal) { return info(await sendVideo(ctx,input,signal)); },
  });

  pi.registerTool({
    name: "media_inspect", label: "观察素材", description:
      "kind workspace lists local folder media, including files not yet imported (optional offset). " +
      "Use returned W1/... keys instead of UUID for info, frames, audio, timing or cuts without changing the project. For SRT/VTT use kind captions with offset. " +
      "In edit mode kind import takes asset=W1/... and optional place=true to append to timeline. Returns project asset UUID. " +
      "kind save takes asset=verified worker or approved export job ID, or asset=new .srt/.vtt/.txt filename and content, to create a new file in W1 without overwriting. " +
      "Inspect a project asset by UUID. kind info | timing (decoded frame numbers, integer PTS, time base and keyframes, optional range and offset) | cuts (threshold and offset) | frames (explicit indexes or [start,end) range, stride, longest side width, next offset; sourceWidth/sourceHeight give display pixels for anchors) | audio (start and end in seconds, offset for onsets and silence) | transcript (timestamped words, optional language and offset). Use next as offset for the following page. Frame timestamps come from decoding.",
    parameters: Type.Object({
      kind: Type.String(), asset: Type.Optional(Type.String()), place: Type.Optional(Type.Boolean()),
      content: Type.Optional(Type.String({ maxLength: 64000 })), frames: Type.Optional(numbers), range: Type.Optional(frameRange),
      stride: Type.Optional(Type.Integer()), offset: Type.Optional(Type.Integer()), width: Type.Optional(Type.Integer()),
      threshold: Type.Optional(Type.Number()), start: Type.Optional(Type.Number()), end: Type.Optional(Type.Number()),
      silenceDb: Type.Optional(Type.Number()), language: Type.Optional(Type.String()),
    }),
    executionMode: "sequential",
    async execute(_id, input, signal) {
      const { id, revision } = ctx.project;
      const workspace = ctx.workspace;
      if (input.kind === "workspace") return info(workspace
        ? await workspace.list(Math.max(0, input.offset ?? 0)) : { folders: [], files: [] });
      if (!input.asset) editorFailure("INVALID_ARGUMENT", "请指定素材");
      if (input.kind === "save" || input.kind === "import" || /^W[0-9]+\//.test(input.asset)) {
        if (!workspace) editorFailure("PERMISSION_DENIED", "当前会话没有本地工作区");
        if (ctx.mode !== "edit" && ["save", "import"].includes(input.kind))
          editorFailure("PERMISSION_DENIED", "只出方案模式不能导入或写入文件");
        signal?.throwIfAborted();
        if (input.kind === "save") {
          try {
            if (input.content !== undefined) {
              return info({ workspaceFile: await workspace.writeText(input.asset, input.content) });
            }
            const job = studio.job(input.asset);
            if (job.project !== id || job.branch !== ctx.turn.branch) editorFailure("PERMISSION_DENIED", "仅允许本会话产物");
            return info({ workspaceFile: await workspace.save(job) });
          } catch { return info({error: "保存失败，请检查授权、文件重名或产物审批状态"}); }
        }
        const { name, source } = await workspace.source(input.asset);
        signal?.throwIfAborted();
        if (input.kind === "captions") return info(await workspace.captions(source, Math.max(0, input.offset ?? 0)));
        if (input.kind === "import") {
          const existing = ctx.project.assets.find(a => a.source.sha256 === source.sha256);
          if (existing && !input.place) return info({ asset: existing, reused: true });
          if (input.place && ctx.needsReview) editorFailure("WORKFLOW_STATE", "请先回看当前版本");
          if (input.place && !ctx.vision) editorFailure("PERMISSION_DENIED", "需要视觉模型才能修改时间线");
          ctx.project = await studio.addAsset(id, ctx.project.version, name, !!input.place, async () => source);
          ctx.evidence = undefined;
          return info({ revision: ctx.project.revision, asset: ctx.project.assets.find(a => a.source.sha256 === source.sha256) });
        }
        const query = ObservationSchema.parse({ ...input, asset: randomUUID() });
        const result = await studio.observeSource(name, source, query, signal);
        return { content: [text(result.details), ...(result.image ? [image(result.image, "image/jpeg")] : [])], details: result.details };
      }
      if (input.kind === "transcript") {
        const request = WorkRequestSchema.parse({ task: "transcribe", asset: input.asset, language: input.language });
        const job = await ctx.wait(await studio.processMedia(id, ctx.project.version, request), signal);
        if (job.status !== "succeeded") return info({ status: job.status, error: job.error });
        return info({ job: job.id, ...await studio.workers.transcript(job.id, Math.max(0, input.offset ?? 0)) });
      }
      const result = await studio.observe(id, revision, ObservationSchema.parse(input), signal);
      return { content: [text(result.details), ...(result.image ? [image(result.image, "image/jpeg")] : [])], details: result.details };
    },
  });

  pi.registerTool({
    name: "filmcraft_inspect", label: "检查工程", description:
      "kind versions (project video nodes, active parents and drafts; page via offset), state (current timeline, clip/track IDs, locks, selection, Diff), commands (filter by query, offset), query (read-only commands marked inspect such as masks.list or captions.list, use offset for next page), frame (zero-based index), preview (default next unreviewed change, optional range or absolute frames, repeat with sheet.next as offset for more), critique (review current round with verdict pass or refine and five notes).",
    parameters: Type.Object({
      kind: Type.String(), query: Type.Optional(Type.String()), offset: Type.Optional(Type.Integer({ minimum: 0 })),
      commands: Type.Optional(commands),
      frame: Type.Optional(Type.Integer({ minimum: 0 })), range: Type.Optional(frameRange), frames: Type.Optional(numbers),
      round: Type.Optional(Type.Integer()), verdict: Type.Optional(Type.String()),
      notes: Type.Optional(Type.Object({ rhythm: Type.String(), continuity: Type.String(), light: Type.String(),
        captions: Type.String(), audio: Type.String() })),
    }),
    async execute(_id, input, signal) {
      const p = ctx.project;
      switch (input.kind) {
        case "versions": return info(studio.versions(p.id, input.offset));
        case "commands": {
          const query = input.query?.toLowerCase() ?? "";
          const commands = (await studio.commands()).filter(d => (d.id + " " + d.label).toLowerCase().includes(query));
          const offset = input.offset ?? 0;
          return info({ total: commands.length, commands: commands.slice(offset, offset + 30) });
        }
        case "query":
        case "state": {
          const result = input.kind === "state" ? p :
            await studio.inspect(p.id, p.version, BatchSchema.parse(input.commands), signal);
          const json = JSON.stringify(result);
          const offset = input.offset ?? 0;
          const max = 24_000;
          if (!offset && json.length <= max) return info(result);
          if (offset >= json.length) editorFailure("INVALID_ARGUMENT", "没有更多内容");
          const end = Math.min(json.length, offset + max);
          return info({ json: json.slice(offset, end), offset, next: end < json.length ? end : null });
        }
        case "frame": {
          const frame = input.frame ?? p.cursor.frame;
          const png = await studio.renderFrame(p.id, p.revision, frame, signal);
          return { content: [text({ frame }), image(png, "image/png")], details: { frames: [frame] } };
        }
        case "preview": {
          return watch(RangeSchema.optional().parse(input.range), input.frames, signal, input.offset);
        }
        case "critique": {
          if (!ctx.vision || !ctx.evidence || shownAt === generation)
            editorFailure("WORKFLOW_STATE", "必须先回看已渲染的画面");
          const verdict = CritiqueSchema.parse({ round: input.round, verdict: input.verdict, notes: input.notes });
          ctx.evidence = studio.review.critique(ctx.evidence.id, ctx.turn, verdict);
          ctx.project = studio.project(p.id);
          ctx.report(ctx.evidence);
          return info({ ...ctx.evidence, next: ctx.needsReview ? "Refine with filmcraft_run and inspect again" : "Ready for human review" });
        }
        default: return editorFailure("INVALID_ARGUMENT", "未知的工程检查操作");
      }
    },
  });

  pi.registerTool({
    name: "python_execute", label: "执行 Python",
    description: "On Apple Silicon, run inline Python 3.12 for custom frame effects, analysis or generation. NumPy, PIL and av (PyAV) available. inputs is a list of read-only original asset paths in assets ID order, not rendered timeline frames. Print short results or write a complete MP4 to variable output (512 MiB, 90 CPU seconds). Include required audio. Video replaces the timeline as an undoable draft and triggers preview. No network, subprocesses, installs or other writes. Use checkout/merge first to select version parents. Never commit without user request.",
    parameters: Type.Object({ code: Type.String(), assets: Type.Optional(Type.Array(Type.String(), { maxItems: 8 })) }),
    executionMode: "sequential",
    async execute(_id, input, signal) {
      if (ctx.mode !== "edit" || !ctx.vision) editorFailure("PERMISSION_DENIED", "需要视觉模型和编辑权限");
      const p = ctx.project;
      const result = await studio.python(p.id, p.version, input.code, input.assets ?? [], signal);
      if (!result.project) return info({ stdout: result.stdout, video: false });
      ctx.project = result.project;
      ctx.evidence = undefined;
      const preview = await watch(undefined, undefined, signal);
      return { ...preview, content: [text({ stdout: result.stdout }), ...preview.content] };
    },
  });

  pi.registerTool({
    name: "filmcraft_run", label: "执行剪辑", description:
      "Use versionAction alone with nodes for checkout (one node) or merge (ordered nodes), both restore existing drafts. " +
      "Edits autosave as drafts. Use versionAction commit only on an explicit request to save a version, quoting the current user instruction in saveRequest. Never commit automatically or on export. " +
      "Execute an atomic FilmCraft batch. Auto-preview follows frames or range, defaulting to the next affected interval. Check remaining for earlier rejected shots. Provide either commands with id and params or batchFile (a relative JSON array file in your isolated branch). A single file.exportMedia requires approval and accepts format, quality, range, loudnessLufs, burnCaptions (visible captions are embedded by default for video, false requests a clean master), and captionSidecar (srt or vtt for a separate copy of the first caption track in the same range). For a full-resolution still, submit file.exportFrame alone with {frame, depth?: 8|16} for approval (PNG, visible captions, 16-bit default). Use captions.import with inline {format: 'srt'|'vtt', text, name?, language?}. Use file.import with only {job} to add a verified worker result to the project bin. Submit other approval commands individually (e.g. file.exportInterchange, captions.export, markers.exportCsv or lumetri.exportCube). Interchange documents link ../media/ and do not include source media. Report conversion warnings. Never supply host filesystem paths.",
    parameters: Type.Object({
      versionAction: Type.Optional(Type.String()), nodes: Type.Optional(Type.Array(Type.String())),
      saveRequest: Type.Optional(Type.String()),
      commands: Type.Optional(commands), batchFile: Type.Optional(Type.String()),
      label: Type.Optional(Type.String()), range: Type.Optional(frameRange), frames: Type.Optional(numbers),
    }),
    executionMode: "sequential",
    async execute(_id, input, signal) {
      if (ctx.mode !== "edit") editorFailure("PERMISSION_DENIED", "只出方案");
      if (input.versionAction !== undefined) {
        const p = ctx.project;
        const nodes = (input.nodes ?? []).map(node => IdSchema.parse(node));
        if (input.commands || input.batchFile !== undefined || ctx.needsReview)
          editorFailure("WORKFLOW_STATE", "请先完成当前剪辑复查，版本操作须单独提交");
        if (input.versionAction === "commit" && !nodes.length) {
          const request = input.saveRequest?.trim();
          const intent = /暂存|存档|留一版|存一版|保存.{0,6}(版本|一版|草稿)|checkpoint|commit|save.{0,10}version/i;
          const denied = /(?:不|别|禁止|无需|取消|不要|don't|never|not).{0,8}(?:存|留一版|commit|save|checkpoint)/i;
          if (!request || !ctx.userRequest?.includes(request) || !intent.test(request) || denied.test(ctx.userRequest))
            editorFailure("PERMISSION_DENIED", "需要本轮用户明确要求暂存版本");
          ctx.project = await studio.commitVersion(p.id, p.version, input.label);
        } else if ((input.versionAction === "checkout" && nodes.length === 1) ||
                   (input.versionAction === "merge" && nodes.length >= 2)) {
          ctx.project = await studio.checkoutVersion(p.id, p.version, nodes, signal);
        } else editorFailure("INVALID_ARGUMENT", "版本操作或节点数量不匹配");
        ctx.evidence = undefined;
        return info(studio.versions(p.id));
      }
      if ((input.batchFile === undefined) === (input.commands === undefined))
        editorFailure("INVALID_ARGUMENT", "请选择直接命令或分支命令文件之一");
      const batch = BatchSchema.parse(input.batchFile === undefined ? input.commands : await scratch.json(input.batchFile));
      const p = ctx.project;
      if (batch.some(c => policy(c.id) === "approval")) {
        if (batch.length !== 1 || ctx.needsReview) editorFailure("PERMISSION_DENIED", "回看通过后再单独提交导出审批");
        if (!["file.exportMedia", "file.exportFrame", "export.quick"].includes(batch[0].id)) {
          const command = DocumentCommandSchema.parse({ id: batch[0].id, params: batch[0].params ?? {} });
          return info(await ctx.wait(studio.exportDocument(p.id, p.version, command), signal));
        }
        const frame = batch[0].id === "file.exportFrame";
        const options = ExportOptionsSchema.parse({ format: frame ? "png" : "h264", ...batch[0].params });
        if (frame !== (options.format === "png")) editorFailure("INVALID_ARGUMENT", "导出命令和格式不一致");
        const job = studio.exportFilm(p.id, p.version, options);
        const result = await ctx.wait(job, signal);
        if (ctx.workspace && result.status === "succeeded") {
          const workspaceFile = await ctx.workspace.save(result).catch(() => null);
          return info({ ...result, workspaceFile, ...(!workspaceFile && { warning: "导出已完成，但工作区副本保存失败" }) });
        }
        return info(result);
      }
      const range = RangeSchema.optional().parse(input.range);
      if (p.selfReview === "watch") editorFailure("WORKFLOW_STATE", "请先用 filmcraft_inspect 的 preview 回看当前版本，再提交 critique");
      if (batch.length === 1 && batch[0].id === "file.import") {
        const args = batch[0].params ?? {};
        if (Object.keys(args).length !== 1) editorFailure("PERMISSION_DENIED", "仅可导入已验证任务产物");
        ctx.project = await studio.attachResult(p.id, p.version, IdSchema.parse(args.job));
        ctx.evidence = undefined;
        return info({ revision: ctx.project.revision, asset: ctx.project.assets.at(-1) });
      }
      ctx.project = await studio.edit(p.id, p.version, batch, input.label, "pi");
      ctx.evidence = undefined;
      if (ctx.project.selfReview === "refine") return info({
        revision: ctx.project.revision, next: "The rendered edit did not change. Address the rejected shot before reviewing again.",
      });
      if (ctx.needsReview) return watch(range, input.frames, signal);
      return info({ revision: ctx.project.revision, changes: ctx.project.changes, timeline: ctx.project.timeline });
    },
  });

  pi.registerTool({
    name: "vision_gen", label: "视觉与音频模型", description:
      "task capabilities | inspect (existing job, absolute source frames or range, optional stride, width and offset; returns tracked mask overlays or before/after without inference) | segment (anchors in source pixels, absolute frame IDs or subject) | generate | relight (exact range, maskJob, prompt, optional reference assets and target frames) | enhance | separate (stem vocals or accompaniment). Cloud jobs require approval. Use filmcraft_run file.import {job} for validated audio or video.",
    parameters: Type.Object({
      task: Type.String(), asset: Type.Optional(Type.String()), worker: Type.Optional(Type.String()),
      job: Type.Optional(Type.String()), frames: Type.Optional(numbers), offset: Type.Optional(Type.Integer()),
      width: Type.Optional(Type.Integer()), stride: Type.Optional(Type.Integer()),
      range: Type.Optional(frameRange), subject: Type.Optional(Type.String()), prompt: Type.Optional(Type.String()),
      maskJob: Type.Optional(Type.String()), seed: Type.Optional(Type.Integer()), stem: Type.Optional(Type.String()),
      anchors: Type.Optional(Type.Array(Type.Object({
        frame: Type.Integer(), points: Type.Array(Type.Object({ x: Type.Number(), y: Type.Number(), foreground: Type.Boolean() })),
      }))),
      references: Type.Optional(Type.Array(Type.Object({ frame: Type.Integer(), asset: Type.String() }))),
    }),
    executionMode: "sequential",
    async execute(_id, input, signal) {
      if (input.task === "capabilities") return info({ workers: studio.workers.catalog() });
      const p = ctx.project;
      if (input.task === "inspect") {
        if (!ctx.vision) editorFailure("CAPABILITY_UNAVAILABLE", "当前模型不支持图像输入");
        const { task, job, ...options } = input;
        const { details, images } = await studio.workers.inspect(p, { job: IdSchema.parse(job), ...options }, signal);
        return { content: [text(details), ...images.map(bytes => image(bytes, "image/jpeg"))], details };
      }
      if (ctx.mode !== "edit") editorFailure("PERMISSION_DENIED", "只出方案");
      const request = WorkRequestSchema.parse(input);
      const job = await ctx.wait(await studio.processMedia(p.id, p.version, request), signal);
      if (job.status !== "succeeded") return info({ job: job.id, status: job.status, error: job.error });
      const preview = await studio.workers.thumbnail(job);
      const details = { job: job.id, task: request.task, result: job.result,
        ...("range" in request ? { range: request.range, next: "Check tracking or protected results with task inspect before proceeding." } : {}),
        ...(request.task === "segment" && preview ? { frames: [request.anchors?.[0].frame ?? request.range.start] } : {}),
      };
      return { content: [text(details), ...(preview ? [image(preview, "image/jpeg")] : [])], details };
    },
  });
  pi.registerTool({
    name: "pixelweave", label: "PixelWeave", description: "Optional PixelWeave adapter. Only operation=capabilities is available.",
    parameters: Type.Object({ operation: Type.String() }, { additionalProperties: false }),
    async execute(_id, { operation }) { return info(pixelweave.execute(operation)); },
  });
}
