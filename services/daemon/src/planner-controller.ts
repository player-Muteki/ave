import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CHATGPT_PLANNER_ORIGIN,
  describeEditorError,
  editorFailure,
  type EditorPrincipal,
  type PlanningRunStatus,
  type StartPlanningRunInput,
  type SteerPlanningRunInput,
  type SteerPlanningRunWithEditingInput,
} from "@ave/contracts";
import {
  DaemonToWorkerSchema,
  IpcChannel,
  WorkerToDaemonSchema,
  type DaemonToWorker,
  type ProviderConfig,
  type RequestedObservation,
  type WorkerToDaemon,
  videoPlannerPromptSignature,
} from "@ave/planner-worker";
import type { AveStore } from "@ave/sqlite";
import type { PlannerControllerHook } from "./rpc-registry.js";
import type { DaemonQueries } from "./store-queries.js";
import { AveToolBroker } from "./tool-broker.js";
import { sha256Json } from "@ave/domain";
import { freezeEditingContext, type FrozenEditingContext } from "./editing-planning.js";
import { isPeopleRemovalIntent } from "./people-removal-intent.js";
import { videoObservationIntent } from "./video-observation-intent.js";
import { isLoopbackPlanner, observationFrameLimit, observationScope } from "./planner-observation.js";
import { observeVideo } from "./video-observation.js";
import type { ContentAddressedStore } from "@ave/cas";

export interface PlannerDefaults {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  maxTurns?: number;
  timeoutMs?: number;
}

export interface AvePlannerControllerOptions {
  store: AveStore;
  cas: ContentAddressedStore;
  ffmpeg: string;
  mediaWorkerDir?: string;
  queries: DaemonQueries;
  onProjectEvent: (projectId: string) => void;
  providerDefaults?: PlannerDefaults;
  workerEntryPath?: string;
  onJobsReady?: () => void;
}

interface RunHandle {
  chatgpt:boolean;
  observationAbort: AbortController;
  observationsForbidden: boolean;
  projectId: string;
  runId: string;
  sessionId: string;
  principal: EditorPrincipal;
  child: ChildProcess;
  closed: Promise<void>;
  channel: IpcChannel<WorkerToDaemon, DaemonToWorker>;
  broker: AveToolBroker;
  prompt: string;
  steerId?: string;
  pendingInstructions: Map<string, { kind: "steer" | "follow_up"; text: string }>;
  providerScope: string;
  state: PlanningRunStatus["state"];
  planCommitted?: boolean;
  workerPid?: number;
}

export function resolvePlannerWorkerEntry(override?: string): string {
  if (override) return override;
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../planner-worker/dist/worker-main.js");
}

/**
 * Daemon-side controller managing isolated native `@ave/planner-worker` child
 * processes. Owns project authorization, tool execution via AveToolBroker, and
 * durable run/agent event persistence in SQLite.
 */
export class AvePlannerController implements PlannerControllerHook {
  private readonly runs = new Map<string, RunHandle>();
  private readonly store: AveStore;
  private readonly queries: DaemonQueries;
  private readonly onProjectEvent: (projectId: string) => void;
  private readonly onJobsReady: () => void;
  private readonly providerDefaults: PlannerDefaults;
  private readonly workerEntryPath: string;

  constructor(private readonly options: AvePlannerControllerOptions) {
    this.store = options.store;
    this.queries = options.queries;
    this.onProjectEvent = options.onProjectEvent;
    this.providerDefaults = options.providerDefaults ?? {};
    this.onJobsReady = options.onJobsReady ?? (() => {});
    this.workerEntryPath = resolvePlannerWorkerEntry(options.workerEntryPath);
  }

  private resolveProviderConfig(modelOverride?: { provider: string; id: string }): ProviderConfig {
    const baseUrl = this.providerDefaults.baseUrl ?? process.env.AVE_PLANNER_BASE_URL;
    if (!baseUrl) {
      editorFailure(
        "CAPABILITY_UNAVAILABLE",
        "Planner provider endpoint is not configured (set AVE_PLANNER_BASE_URL or daemon planner.baseUrl)",
      );
    }
    if (!URL.canParse(baseUrl)) editorFailure("INVALID_ARGUMENT", "Invalid planner provider URL");
    const apiKey = this.providerDefaults.apiKey ?? process.env.AVE_PLANNER_API_KEY;
    const model =
      modelOverride?.id ??
      this.providerDefaults.model ??
      process.env.AVE_PLANNER_MODEL ??
      "ave-planner-default";
    return {
      baseUrl,
      ...(apiKey ? { apiKey } : {}),
      model,
      maxTurns: this.providerDefaults.maxTurns ?? 12,
      // A local VLM may need more than 30 s to process the tool schemas on its first turn.
      timeoutMs: this.providerDefaults.timeoutMs ?? (isLoopbackPlanner(new URL(baseUrl)) ? 120_000 : 30_000),
    };
  }

  async startRun(
    input: StartPlanningRunInput,
    principal: EditorPrincipal,
    desktopAccess?: () => Promise<string>,
  ): Promise<PlanningRunStatus> {
    this.store.devices.authorizeProject(input.projectId, principal, "operator");
    if (input.conversationId) this.store.projects.requireConversation(input.projectId, input.conversationId, principal);
    const viewCommand = /^\/看画面(?:\s+|$)/u.exec(input.prompt.trim());
    if (viewCommand && !input.objectEditScope) editorFailure("INVALID_ARGUMENT", "请先选择要查看的视频素材和时间范围");
    if (!viewCommand && isPeopleRemovalIntent(input.prompt)) {
      if (input.editing?.baseVersion || input.editing?.scope.range || input.editing?.scope.clipIds.length)
        editorFailure("CAPABILITY_UNAVAILABLE", "人物移除需要单独的对象审片流程，当前剪辑版本保留");
      const scope = input.objectEditScope;
      if (!scope) editorFailure("INVALID_ARGUMENT", "请先选择要分析的视频素材和时间范围");
      const projectId = input.projectId;
      const result = this.store.coordinator.mutate({
        projectId,
        requestId: input.requestId,
        payload: { method: "start_planning_run", scope, prompt: input.prompt, principalId: principal.principalId },
        execute: (): PlanningRunStatus => {
          const scopedRequestId = sha256Json([projectId, input.requestId, "people-removal"]);
          const workflow = this.store.objectEdits.openObjectEdit({
            ...scope, projectId, requestId: scopedRequestId, actor: principal, automatic: true,
          });
          const runId = scopedRequestId;
          const detail = "已启动人物分析。请选择画面中要移除和保留的人物。";
          this.store.jobs.recordExternalEvent(projectId, "run.running", {
            runId, requestId: input.requestId, prompt: input.prompt, scope, kind: "object", conversationId: input.conversationId,
          }, principal);
          this.store.jobs.recordExternalEvent(projectId, "run.settled", {
            runId, detail, objectWorkflowId: workflow.workflowId,
          }, principal);
          return { projectId, runId, state: "settled", objectWorkflowId: workflow.workflowId };
        },
      });
      this.onJobsReady();
      this.onProjectEvent(projectId);
      return result;
    }

    // Requests carrying workbench context require its configured planning model.
    if (input.objectEditScope && !input.model) {
      editorFailure("CAPABILITY_UNAVAILABLE", "请先配置可用的规划模型");
    }
    const chatgpt = input.model?.provider === "chatgpt";
    const checkCloud = () => {
      if (!desktopAccess || !input.model || !this.store.projects.cloudModelsAllowed(input.projectId) ||
          !this.store.plans.modelAllowed(input.projectId, "planning", input.model, principal)) {
        editorFailure("PERMISSION_DENIED", "请在本机桌面为此项目启用所选 ChatGPT 云模型");
      }
    };
    let provider: ProviderConfig;
    if (chatgpt) {
      checkCloud();
      const token = await desktopAccess!();
      checkCloud();
      provider = { transport:"chatgpt-responses", baseUrl:CHATGPT_PLANNER_ORIGIN + "/v1", model:input.model!.id,
        apiKey:token, timeoutMs:120000, maxTurns:12 };
    } else {
      provider = this.resolveProviderConfig(input.model);
    }

    if (!existsSync(this.workerEntryPath)) {
      editorFailure(
        "CAPABILITY_UNAVAILABLE",
        `Compiled planner worker entry not found at ${this.workerEntryPath}`,
      );
    }

    let editing: FrozenEditingContext | undefined;
    let prompt = input.prompt;
    let requestedObservation: RequestedObservation | undefined;
    const providerScope = (chatgpt ? "chatgpt" : createHash("sha256").update(provider.baseUrl).digest("hex")) + (input.conversationId ? `:${input.conversationId}` : "");
    const history = this.store.jobs.recentPlanningHistory(input.projectId, principal, providerScope);
    const imageIntent = videoObservationIntent(input.prompt, history);
    const availableAssets = new Map<string, string>();
    const { receipt, created } = this.store.coordinator.runInTransaction(() => {
      const selected = input.objectEditScope;
      const project = selected ? this.store.projects.getProjectSnapshot(input.projectId, principal) : undefined;
      if (selected && project) {
        if (project.revision !== selected.expectedRevision)
          editorFailure("REVISION_CONFLICT", "项目版本已变化，请刷新后重新选择编辑对象");
        const asset = project.assets.find(a => a.assetId === selected.assetId);
        if (!asset) editorFailure("ASSET_NOT_FOUND", "编辑对象不属于当前项目");
        const videoStreams = asset.streams.filter(s => s.kind === "video" && !s.disposition.attached_pic);
        const identity = { assetId: asset.assetId, contentHash: asset.original.sha256 };
        const contactSheetArgs = videoStreams.length === 1
          ? { ...identity, observation: { mode: "overview", streamUid: videoStreams[0]!.streamUid } }
          : identity;
        const stream = videoStreams.find(s => s.disposition.default) ?? videoStreams[0];
        if (viewCommand && !stream) editorFailure("CAPABILITY_UNAVAILABLE", "所选素材没有可观察的视频流");
        if (imageIntent === "requested" && stream) {
          requestedObservation = { ...identity, observation: { mode: "overview", streamUid: stream.streamUid } };
          if (viewCommand) prompt = input.prompt.trim().slice(viewCommand[0].length) || "请描述当前选区中实际可见的画面。";
        } else {
          prompt = [
            `当前选中素材 ID：${asset.assetId}`,
            `当前选中时间区间（有理数秒）：${JSON.stringify(selected.sourceRange)}`,
            imageIntent === "forbidden" ? "本轮只使用文字信息。" :
              `需要观察这个选区时可直接调用 get_contact_sheet，参数为 ${JSON.stringify(contactSheetArgs)}`,
            "", input.prompt,
          ].join("\n");
        }
      }
      const reservation = this.store.jobs.reservePlanningRun(
        input.projectId, input.requestId, input.prompt, principal, input.model,
        input.objectEditScope, input.conversationId, input.editing,
      );
      if (reservation.created) {
        editing = freezeEditingContext(this.store, input, principal);
        const assets = editing?.assets ?? (project ?? this.store.projects.getProjectSnapshot(input.projectId, principal))
          .assets.map(a => ({ assetId: a.assetId, contentHash: a.original.sha256 }));
        for (const asset of assets) availableAssets.set(asset.assetId, asset.contentHash);
      }
      return reservation;
    });
    if (!created) {
      return {
        projectId: input.projectId,
        runId: receipt.runId,
        sessionId: receipt.sessionId,
        state: receipt.state,
      };
    }

    const { runId, sessionId } = receipt;
    const child = spawn(process.execPath, [this.workerEntryPath], {
      stdio: ["pipe", "pipe", "ignore"],
      env: {
        PATH: process.env.PATH ?? "",
        NODE_ENV: process.env.NODE_ENV ?? "production",
        ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
      },
    });
    const closed = new Promise<void>((resolve) => {
      child.once("close", () => resolve());
    });

    const observationAbort = new AbortController();
    const handle: RunHandle = {
      observationAbort,
      observationsForbidden: imageIntent === "forbidden",
      chatgpt,
      projectId: input.projectId,
      runId,
      sessionId,
      principal,
      child,
      closed,
      channel: undefined as never,
      broker: new AveToolBroker(this.store, this.queries, {
        editing,
        projectId: input.projectId,
        runId,
        principal,
        checkObservationGrant: () => {
          if (observationAbort.signal.aborted) editorFailure("CANCELLED", "视频观察已停止");
          if (handle.observationsForbidden) editorFailure("PERMISSION_DENIED", "已按本轮要求关闭画面读取");
          return observationFrameLimit(this.store, input.projectId, principal, input.model, provider.baseUrl);
        },
        observe: (asset, observation) => {
          if (availableAssets.get(asset.assetId) !== asset.original.sha256)
            editorFailure("PERMISSION_DENIED", "素材不属于发起请求时的项目版本");
          return observeVideo({
            cas: this.options.cas, ffmpeg: this.options.ffmpeg, asset, observation,
            binding: runId, allowedRange: observationScope(asset, observation, input.objectEditScope, handle.broker.editing),
            signal: observationAbort.signal, workerDir: this.options.mediaWorkerDir,
          });
        },
      }),
      prompt,
      providerScope,
      pendingInstructions: new Map(),
      state: "running",
    };

    const channel = new IpcChannel<WorkerToDaemon, DaemonToWorker>(
      child.stdout!,
      child.stdin!,
      WorkerToDaemonSchema,
    );
    handle.channel = channel;
    channel.setHandler((message) => void this.onWorkerMessage(handle, message));

    child.on("error", () => {
      /* terminal failure is recorded in the close handler */
    });
    child.stdin!.on("error", () => {
      /* stdin EPIPE when worker exits */
    });
    child.once("close", (code) => {
      observationAbort.abort();
      if (handle.planCommitted) handle.state = "settled";
      if (handle.state === "running" || handle.state === "awaiting_input") {
        handle.state = "failed";
        this.store.jobs.recordExternalEvent(
          handle.projectId,
          "run.failed",
          { runId, sessionId, exitCode: code },
          handle.principal,
        );
        this.onProjectEvent(handle.projectId);
      }
      this.runs.delete(runId);
    });

    channel.sendValidated(
      {
        kind: "init",
        protocolVersion: "1",
        projectId: input.projectId,
        runId,
        sessionId,
        promptSignature: videoPlannerPromptSignature(),
        provider,
        history,
        ...(requestedObservation && { requestedObservation }),
      },
      DaemonToWorkerSchema,
    );

    this.runs.set(runId, handle);
    this.onProjectEvent(input.projectId);
    return {
      runId,
      projectId: input.projectId,
      sessionId,
      state: "running",
    };
  }

  private async onWorkerMessage(handle: RunHandle, message: WorkerToDaemon): Promise<void> {
    if (handle.state === "interrupted" || handle.state === "failed" || handle.state === "settled") {
      return;
    }

    switch (message.kind) {
      case "hello":
        if (
          handle.workerPid !== undefined ||
          message.runId !== handle.runId ||
          message.sessionId !== handle.sessionId ||
          handle.state !== "running"
        ) {
          break;
        }
        handle.workerPid = message.workerPid;
        handle.channel.sendValidated(
          { kind: "prompt", text: handle.prompt },
          DaemonToWorkerSchema,
        );
        break;

      case "authorize_observations":
      case "tool_call": {
        try {
          const result = message.kind === "authorize_observations"
            ? handle.broker.consumeObservations(message.toolCallIds)
            : await this.invokeTool(handle, message);
          if (handle.observationAbort.signal.aborted) break;
          handle.channel.sendValidated(
            { kind: "tool_result", requestId: message.requestId, ok: true, result },
            DaemonToWorkerSchema,
          );
          this.onProjectEvent(handle.projectId);
        } catch (error) {
          if (handle.observationAbort.signal.aborted) break;
          const detail = describeEditorError(error);
          handle.channel.sendValidated(
            {
              kind: "tool_result",
              requestId: message.requestId,
              ok: false,
              error: { code: detail.code, message: detail.sanitizedDetail },
            },
            DaemonToWorkerSchema,
          );
        }
        break;
      }

      case "event": {
        if (message.event.type === "agent.instruction_applied") {
          const { instructionId } = message.event.payload as { instructionId?: string };
          const instruction = instructionId ? handle.pendingInstructions.get(instructionId) : undefined;
          if (instruction && instructionId) {
            handle.prompt += `\n\n用户${instruction.kind === "steer" ? "补充" : "追问"}：${instruction.text}`;
            handle.pendingInstructions.delete(instructionId);
          }
        }
        this.store.jobs.recordPlannerEvent(
          { projectId: handle.projectId, runId: handle.runId, sessionId: handle.sessionId },
          message.event,
          handle.principal,
        );
        this.onProjectEvent(handle.projectId);
        break;
      }

      case "run_state":
        handle.state = handle.planCommitted ? "settled" : message.state;
        const result = {
          runId: handle.runId,
          sessionId: handle.sessionId,
          ...(message.detail ? { detail: message.detail } : {}),
          ...(message.planId ? { planId: message.planId } : {}),
          ...(message.planHash ? { planHash: message.planHash } : {}),
          ...(message.error ? { error: message.error } : {}),
        };
        if (!handle.planCommitted) {
          if (message.state === "settled") {
            this.store.jobs.recordSettledPlanningTurn(
              handle.projectId, handle.principal, handle.providerScope, handle.prompt, result,
            );
          } else {
            this.store.jobs.recordExternalEvent(handle.projectId, `run.${message.state}`, result, handle.principal);
          }
        }
        this.onProjectEvent(handle.projectId);
        if (
          message.state === "settled" ||
          message.state === "failed" ||
          message.state === "interrupted"
        ) {
          await this.closeWorker(handle);
        }
        break;
    }
  }

  private async invokeTool(handle: RunHandle, message: Extract<WorkerToDaemon, { kind: "tool_call" }>) {
    if (message.call.tool !== "submit_edit_plan") return handle.broker.invoke(message.call);
    if (handle.planCommitted) editorFailure("REVISION_CONFLICT", "本轮已提交方案");
    if (message.steerId !== handle.steerId)
      editorFailure("CANCELLED", "新指令尚未交给模型，请按最新指令重新规划。");
    const result = this.store.coordinator.runInTransaction(() => {
      const plan = handle.broker.submitPlan(message.call);
      // Save the outcome in the same transaction as the plan. A worker exit
      // between the IPC reply and its final event must not turn it into a retry.
      this.store.jobs.recordSettledPlanningTurn(
        handle.projectId, handle.principal, handle.providerScope, handle.prompt,
        { runId: handle.runId, sessionId: handle.sessionId,
          detail: "已提交视频编辑，后台将按项目执行方式处理。",
          planId: plan.planId, planHash: plan.planHash },
      );
      return plan;
    });
    handle.planCommitted = true;
    return result;
  }

  private getActiveRun(runId: string, projectId: string): RunHandle {
    const handle = this.runs.get(runId);
    if (!handle || handle.projectId !== projectId) {
      editorFailure("NOT_FOUND", "No active planning run with this runId");
    }
    return handle;
  }

  private sendInstruction(
    input: SteerPlanningRunWithEditingInput,
    principal: EditorPrincipal,
    kind: "steer" | "follow_up",
  ): PlanningRunStatus {
    this.store.devices.authorizeProject(input.projectId, principal, "operator");
    let deliver: (() => void) | undefined;
    const status = this.store.coordinator.mutate({
      projectId: input.projectId,
      requestId: input.requestId,
      payload: { method: kind, input, principalId: principal.principalId },
      execute: (): PlanningRunStatus => {
        const handle = this.getActiveRun(input.runId, input.projectId);
        if (handle.planCommitted || (handle.state !== "running" && handle.state !== "awaiting_input"))
          editorFailure("REVISION_CONFLICT", "本轮已结束，请作为新的消息发送。");
        const frozen = handle.broker.editing;
        let updated: FrozenEditingContext | undefined;
        if (input.editing) {
          if (handle.principal.principalId !== principal.principalId)
            editorFailure("PERMISSION_DENIED", "只有本轮发起人可以更改其时间线选区");
          if (!frozen) editorFailure("INVALID_ARGUMENT", "本轮规划未绑定共享时间线");
          const { clipIds, range } = frozen.scope;
          // An empty selection caused by deleting a clip must never broaden a scoped run.
          if ((clipIds.length || range) && !input.editing.scope.clipIds.length && !input.editing.scope.range) {
            editorFailure("INVALID_ARGUMENT", "请先选择本轮要调整的片段或时间范围。");
          }
          updated = freezeEditingContext(this.store, {
            projectId: input.projectId,
            conversationId: frozen.conversationId,
            requestId: input.requestId,
            prompt: input.text,
            editing: input.editing,
          }, principal);
        }
        if (handle.pendingInstructions.size >= 32)
          editorFailure("RESOURCE_EXHAUSTED", "待处理指令已满，请等待规划更新后再发送。");
        this.store.jobs.recordExternalEvent(input.projectId, "run.instruction", {
          runId: input.runId, kind, text: input.text, instructionId: input.requestId,
          ...(input.editing ? { editing: input.editing } : {}),
        }, principal);
        deliver = () => {
          // Only deliver after the durable event commits. The worker sees the
          // new binding and instruction ID before its next tool request.
          handle.pendingInstructions.set(input.requestId, { kind, text: input.text });
          if (kind === "steer") handle.steerId = input.requestId;
          if (videoObservationIntent(input.text) === "forbidden") handle.observationsForbidden = true;
          if (updated) handle.broker.updateEditing(updated);
          handle.channel.sendValidated({ kind, text: input.text, instructionId: input.requestId }, DaemonToWorkerSchema);
        };
        return { runId: input.runId, projectId: input.projectId, sessionId: handle.sessionId, state: handle.state };
      },
    });
    deliver?.();
    this.onProjectEvent(input.projectId);
    return status;
  }

  async steerRun(input: SteerPlanningRunWithEditingInput, principal: EditorPrincipal): Promise<PlanningRunStatus> {
    return this.sendInstruction(input, principal, "steer");
  }

  async followUpRun(input: SteerPlanningRunInput, principal: EditorPrincipal): Promise<PlanningRunStatus> {
    return this.sendInstruction(input, principal, "follow_up");
  }

  async stopDesktopRuns() {
    await Promise.allSettled([...this.runs.values()].filter(h=>h.chatgpt).map(h=>this.stopRun(h.projectId,h.runId,h.principal)));
  }

  async stopRun(
    projectId: string,
    runId: string,
    principal: EditorPrincipal,
  ): Promise<PlanningRunStatus> {
    this.store.devices.authorizeProject(projectId, principal, "operator");
    const handle = this.runs.get(runId);
    if (!handle || handle.projectId !== projectId) {
      return this.store.jobs.planningRunStatus(projectId, runId, principal);
    }
    if (handle.planCommitted) handle.state = "settled";
    if (handle.state === "running" || handle.state === "awaiting_input") {
      handle.state = "interrupted";
      handle.channel.sendValidated({ kind: "abort" }, DaemonToWorkerSchema);
      this.store.jobs.recordExternalEvent(
        projectId,
        "run.interrupted",
        { runId, sessionId: handle.sessionId, reason: "stopped by operator" },
        principal,
      );
      this.onProjectEvent(projectId);
    }
    await this.closeWorker(handle);
    return {
      runId,
      projectId,
      sessionId: handle.sessionId,
      state: handle.state,
    };
  }

  status(projectId: string, runId: string, principal: EditorPrincipal): PlanningRunStatus {
    const handle = this.runs.get(runId);
    if (!handle || handle.projectId !== projectId) {
      return this.store.jobs.planningRunStatus(projectId, runId, principal);
    }
    this.store.devices.authorizeProject(projectId, principal, "viewer");
    return {
      runId,
      projectId,
      sessionId: handle.sessionId,
      state: handle.state,
      ...(handle.workerPid ? { workerPid: handle.workerPid } : {}),
    };
  }

  private async closeWorker(handle: RunHandle): Promise<void> {
    handle.observationAbort.abort();
    try {
      handle.channel.sendValidated({ kind: "dispose" }, DaemonToWorkerSchema);
    } catch {
      /* channel may already be closed */
    }
    handle.child.stdin?.end();
    const timer = setTimeout(() => handle.child.kill("SIGKILL"), 3000);
    try {
      await handle.closed;
    } finally {
      clearTimeout(timer);
    }
  }

  async disposeAll(): Promise<void> {
    await Promise.all(
      [...this.runs.values()].map(async (handle) => {
        if (handle.state === "running" || handle.state === "awaiting_input") {
          await this.stopRun(handle.projectId, handle.runId, handle.principal);
        } else {
          await this.closeWorker(handle);
        }
      }),
    );
  }
}
