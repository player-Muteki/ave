import { toolInput, toolOutput } from "./tool-trace.js";
import { mkdir } from "node:fs/promises";
import type { ContentAddressedStore } from "@ave/cas";
import { NativeCheckpoints } from "./checkpoints.js";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  createAgentSession, DefaultResourceLoader, SettingsManager, type AgentSession,
} from "@earendil-works/pi-coding-agent";
import {
  EditorError, PromptSchema, editorFailure, type ChatMessage, type Prompt, type Turn,
} from "@ave/contracts";
import type { Studio } from "../studio.js";
import type { Store } from "../store.js";
import { Conversations } from "./conversations.js";
import { PiModels, type ModelOptions } from "./models.js";
import { Scratch } from "./scratch.js";
import { NATIVE_SESSION_TOOLS, registerNativeTools, type NativeToolContext } from "./native-tools.js";
import { repository } from "../runtime.js";

const skillRoot = join(repository, "services", "daemon", "skills");
const skillFiles = ["shot-review", "story-cut"].map(name => join(skillRoot, name, "SKILL.md"));

type Running = {
  turn: Turn;
  abort: AbortController;
  session?: AgentSession;
  done?: Promise<Turn>;
};

function accessible(text: string) {
  return text.replace(/\b(?:Bearer\s+|sk-(?:proj-)?|eyJ)[a-z0-9._-]{12,}/gi, "[已隐藏]")
    .replace(/(?:access_token|api_key|refresh_token)[=\s:"]+[^"\s]+/gi, "[已隐藏]").slice(0, 96_000);
}

export class Assistant {
  readonly models: PiModels;
  readonly nativeLog: Conversations;
  private readonly running = new Map<string, Running>();
  private readonly nativeCheckpoints: NativeCheckpoints;

  constructor(private readonly studio: Studio, store: Store, cas: ContentAddressedStore, options?: ModelOptions) {
    this.nativeCheckpoints = new NativeCheckpoints(store, cas);
    this.nativeLog = new Conversations(store);
    this.models = new PiModels(studio.root, options, store);
  }

  private paths(project: string, branch: string) {
    const base = join(this.studio.root, "pi", project, branch);
    return { cwd: join(base, "scratch"), dir: join(base, "sessions"), agentDir: join(base, "config") };
  }

  /** Run a Pi turn against a native project's isolated candidate using native_inspect / native_edit. */
  askNative(params: {
    readonly projectId: string;
    readonly candidateId: string;
    readonly candidateVersion: number;
    readonly prompt: Prompt;
    readonly selection?: readonly string[];
    readonly openNotes?: NativeToolContext["openNotes"];
    readonly budget?: NativeToolContext["budget"];
    readonly manualChanges?: NativeToolContext["manualChanges"];
  }) {
    const input = PromptSchema.parse(params.prompt);
    const key = `native:${params.projectId}:${params.candidateId}`;
    if (this.running.has(key)) editorFailure("WORKER_BUSY", "原生候选会话正在运行，请使用插话或暂停");
    const candidate = this.studio.native.listCandidates(params.projectId).find(item => item.id === params.candidateId);
    if (!candidate) editorFailure("NOT_FOUND", "没有这个候选");
    if (candidate.status !== "open" || candidate.version !== params.candidateVersion) {
      editorFailure("REVISION_CONFLICT", "候选已更新，请重新同步后继续");
    }
    const turn = this.nativeLog.begin(params.projectId, candidate.id, input);
    const run: Running = { turn, abort: new AbortController() };
    this.running.set(key, run);
    run.done = this.promptNative(run, params, input).finally(() => this.running.delete(key));
    return turn;
  }

  private locateTurn(id: string) {
    const turn = this.nativeLog.get(id);
    return { turn, key: `native:${turn.project}:${turn.branch}` };
  }

  async wait(id: string) {
    const { turn, key } = this.locateTurn(id);
    const run = this.running.get(key);
    return run?.turn.id === id && run.done ? run.done : turn;
  }

  async steer(id: string, text: string) {
    const { turn, key } = this.locateTurn(id);
    const run = this.running.get(key);
    if (!run?.session || run.turn.id !== id) editorFailure("WORKFLOW_STATE", "当前会话没有运行");
    const input = PromptSchema.parse({ text, mode: run.turn.mode });
    await run.session.steer(input.text);
    return this.nativeLog.message(turn, { kind: "user", text: input.text });
  }

  async stop(id: string) {
    const run = this.running.get(this.locateTurn(id).key);
    if (run?.turn.id === id) {
      run.abort.abort();
      await run.session?.abort();
    }
    return this.wait(id);
  }

  async close() {
    this.models.cancelLogin();
    await Promise.all([...this.running.values()].map(run => this.stop(run.turn.id)));
  }

  private async promptNative(
    run: Running,
    params: {
      readonly projectId: string;
      readonly candidateId: string;
      readonly candidateVersion: number;
      readonly selection?: readonly string[];
      readonly openNotes?: NativeToolContext["openNotes"];
      readonly budget?: NativeToolContext["budget"];
      readonly manualChanges?: NativeToolContext["manualChanges"];
    },
    input: Prompt,
  ): Promise<Turn> {
    const { turn, abort } = run;
    try {
      const { cwd, dir, agentDir } = this.paths(params.projectId, `candidate-${params.candidateId}`);
      const scratch = new Scratch(skillFiles);
      const nativeContext: NativeToolContext = {
        service: this.studio.native,
        projectId: params.projectId,
        mode: input.mode,
        scratch,
        candidateId: params.candidateId,
        candidateVersion: params.candidateVersion,
        goal: input.text,
        selection: params.selection,
        openNotes: params.openNotes,
        budget: params.budget ?? { operations: 64, renderSeconds: 600, candidates: 1, evidenceFrames: 48 },
        manualChanges: params.manualChanges,
      };
      const models = await this.models.resolve(input.model);
      await mkdir(cwd, { recursive: true, mode: 0o700 });
      const candidate = this.studio.native.getCandidate(params.projectId, params.candidateId);
      if (candidate.status !== "open" || candidate.version !== params.candidateVersion) {
        editorFailure("REVISION_CONFLICT", "候选已更新，请重新同步后继续");
      }
      nativeContext.candidateVersion = candidate.version;
      nativeContext.candidateHead = candidate.head;
      const identity = { projectId: params.projectId, candidateId: params.candidateId, head: candidate.head };
      const recovery = await this.nativeCheckpoints.restore(identity, scratch, { cwd, dir });
      if (recovery.status === "rebuilt") {
        this.nativeLog.message(turn, { kind: "notice",
          text: `未找到候选当前 head ${candidate.head} 的精确检查点（${recovery.reason}）；已从当前原生视图重建，未附加旧脚本或会话叶子。` });
      }
      const settingsManager = SettingsManager.inMemory({
        transport: "sse", enableSkillCommands: false, retry: { enabled: false },
      });
      const resourceLoader = new DefaultResourceLoader({
        cwd, agentDir, settingsManager, noExtensions: true, noContextFiles: true, noSkills: true,
        noThemes: true, noPromptTemplates: true, additionalSkillPaths: skillFiles,
        extensionFactories: [pi => registerNativeTools(pi, nativeContext)],
        appendSystemPrompt: [
          "You edit a native AVE project on an isolated candidate branch. " +
          "Bash and relative paths use private /work scratch, never host candidate directories. " +
          "Always start with native_inspect kind=context, and page objects with kind=objects and the returned revision-bound cursor. " +
          "Edit only the assigned candidate via native_edit or native_pixelweave. Pi may observe/prepare/convert/render but never commit, adopt a candidate or approve an export. " +
          "Mode: " + input.mode + ". Candidate: " + params.candidateId + "." +
          (recovery.status === "restored"
            ? ` Exact checkpoint restored for head ${candidate.head}; /work matches that revision.`
            : ` No exact checkpoint for head ${candidate.head}; a new session and empty /work were rebuilt from the current native view (${recovery.reason}).`),
        ],
      });
      await resourceLoader.reload();
      if (resourceLoader.getExtensions().errors.length) {
        editorFailure("CAPABILITY_UNAVAILABLE", "Pi 原生安全扩展加载失败");
      }
      const sessionManager = recovery.manager;
      const { session } = await createAgentSession({
        cwd, agentDir, ...models, sessionManager, resourceLoader, settingsManager,
        tools: [...NATIVE_SESSION_TOOLS],
        thinkingLevel: input.thinking,
      });
      run.session = session;
      await session.bindExtensions({});
      if (session.getActiveToolNames().sort().join() !== [...NATIVE_SESSION_TOOLS].sort().join()) {
        editorFailure("CAPABILITY_UNAVAILABLE", "Pi 原生工具集不匹配");
      }
      this.observeSession(turn, session, this.nativeLog);
      abort.signal.throwIfAborted();
      try {
        await session.prompt(input.text, { expandPromptTemplates: false });
      } finally {
        const current = this.studio.native.getCandidate(params.projectId, params.candidateId);
        if (current.head !== nativeContext.candidateHead || current.version !== nativeContext.candidateVersion) {
          editorFailure("REVISION_CONFLICT", "候选在会话外更新，未把旧脚本检查点附加到新 head");
        }
        await this.nativeCheckpoints.save({
          projectId: params.projectId, candidateId: params.candidateId, head: current.head,
        }, sessionManager, scratch);
      }
      abort.signal.throwIfAborted();
      const last = session.messages.at(-1);
      if (last?.role === "assistant" && (last.stopReason === "error" || last.stopReason === "aborted")) {
        editorFailure("UPSTREAM_UNAVAILABLE", "模型响应失败，请检查本机登录与模型配置");
      }
      return this.nativeLog.set({ ...turn, status: "succeeded" });
    } catch (error) {
      if (abort.signal.aborted) return this.nativeLog.set({ ...turn, status: "cancelled" });
      return this.nativeLog.set({
        ...turn,
        status: "failed",
        error: error instanceof EditorError ? error.message : "Pi 原生会话失败，请检查本机模型和引擎配置",
      });
    } finally {
      run.session?.dispose();
    }
  }

  private observeSession(turn: Turn, session: AgentSession, log = this.nativeLog) {
    const tools = new Map<string, ChatMessage>();
    let stream: ChatMessage | undefined;
    let reply: ChatMessage | undefined;
    let lastUpdate = 0;
    session.subscribe(event => {
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
        stream ??= { kind: "assistant", id: randomUUID(), at: Date.now(), text: "", turn: turn.id };
        stream.text += event.assistantMessageEvent.delta;
        if (Date.now() - lastUpdate > 75) {
          log.message(turn, { ...stream, text: accessible(stream.text), status: "running" });
          lastUpdate = Date.now();
        }
      } else if (event.type === "message_end" && event.message.role === "assistant") {
        const text = event.message.content.filter(part => part.type === "text").map(part => part.text).join("");
        if (text || stream) reply = log.message(turn, {
          ...stream, kind: "assistant", text: accessible(text || stream?.text || ""),
          status: event.message.stopReason === "aborted" ? "cancelled" :
            event.message.stopReason === "error" ? "failed" : "succeeded",
        });
        stream = undefined;
      } else if (event.type === "tool_execution_start") {
        const summary = event.toolName === "native_edit" && Array.isArray(event.args?.operations)
          ? event.args.operations.map((o: { op?: string }) => o?.op).filter((op: unknown) => typeof op === "string").join(" · ")
          : event.toolName;
        const message = log.message(turn, {
          kind: "tool", tool: event.toolName, trace: toolInput(event.toolName, event.args), text: accessible(summary).slice(0, 1000), status: "running",
        });
        tools.set(event.toolCallId, message);
      } else if (event.type === "tool_execution_end") {
        const entry = tools.get(event.toolCallId);
        if (entry) {
          const frames = event.result?.details?.frames;
          log.message(turn, { ...entry, trace: { ...entry.trace, output: toolOutput(entry.tool, event.result?.content, event.isError) }, status: event.isError ? "failed" : "succeeded",
            elapsedMs: Math.round(event.durationMs ?? Date.now() - entry.at),
            frames: Array.isArray(frames) ? frames.filter((n: unknown) => Number.isSafeInteger(n)) : undefined,
          });
        }
        reply = undefined;
        tools.delete(event.toolCallId);
      }
    });
    return () => reply;
  }
}
