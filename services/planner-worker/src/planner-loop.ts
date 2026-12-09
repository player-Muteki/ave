import { runAgentLoop, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
  type ToolCall,
  type UserMessage,
} from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import {
  describeEditorError,
  editorFailure,
  type EditorEvent,
} from "@ave/contracts";
import { sha256Hex, type VideoToolCall } from "./ipc.js";
import { VIDEO_PLANNER_PROMPT, videoPlannerPromptSignature } from "./prompt.js";
import { enforceContextBudget, MAX_PLANNER_REQUEST_BYTES, type PlannerCompletionResult, type PlannerMessage, type PlannerProvider, type PlannerToolCall } from "./provider.js";
import { PLANNER_OPENAI_TOOLS, validateModelToolCall } from "./tool-schemas.js";

export type PlannerLoopOutcome =
  | { status: "settled"; summary: string; planId?: string; planHash?: string }
  | { status: "interrupted"; reason: string }
  | { status: "failed"; error: { code: string; retryable: boolean; sanitizedDetail: string } };

export interface PlannerLoopOptions {
  projectId: string;
  runId: string;
  sessionId: string;
  promptSignature: string;
  provider: PlannerProvider;
  history?: Array<{ prompt: string; reply: string }>;
  maxTurns?: number;
  maxToolResultChars?: number;
  maxMessages?: number;
  callTool: (call: VideoToolCall, steerId?: string) => Promise<unknown>;
  onEvent: (event: EditorEvent) => void;
}

interface PlanningInstruction {
  id?: string;
  kind: "steer" | "followUp";
  text: string;
}

const CONTEXT_BYTES = MAX_PLANNER_REQUEST_BYTES - Buffer.byteLength(JSON.stringify(PLANNER_OPENAI_TOOLS)) - 8_192;

// Pi's model descriptor identifies the adapter. The AVE provider remains responsible
// for model selection, credentials, transport, strict tool schemas and retries.
const AVE_MODEL: Model<"ave"> = {
  id: "ave", name: "AVE planner provider", api: "ave", provider: "ave",
  baseUrl: "", input: ["text"], reasoning: false, contextWindow: 0, maxTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function userMessage(content: string): UserMessage {
  return { role: "user", content, timestamp: Date.now() };
}

function toolContent(value: unknown) {
  return [{ type: "text" as const, text: JSON.stringify(value ?? null) }];
}

function toPiToolCall(call: PlannerToolCall, id: string): ToolCall {
  // The untouched argument string is validated by AVE before calling the daemon.
  // Pi only needs an object here to dispatch the registered tool.
  return { type: "toolCall", name: call.name, arguments: {}, id };
}

/** Pi runs the model/tool cycle inside the isolated AVE worker process. */
export class PiPlannerLoop {
  private readonly steerQueue: PlanningInstruction[] = [];
  private readonly followUpQueue: PlanningInstruction[] = [];
  private readonly abortController = new AbortController();
  private seq = 0;

  constructor(private readonly options: PlannerLoopOptions) {}

  steer(text: string, id?: string): void {
    this.steerQueue.push({ kind: "steer", text, id });
  }

  followUp(text: string, id?: string): void {
    this.followUpQueue.push({ kind: "followUp", text, id });
  }

  abort(): void {
    this.abortController.abort();
  }

  private emit(type: string, payload: unknown, causationId?: string): void {
    this.seq += 1;
    this.options.onEvent({
      protocolVersion: "1",
      projectId: this.options.projectId,
      sessionId: this.options.sessionId,
      runId: this.options.runId,
      eventId: randomUUID(),
      seq: String(this.seq),
      ...(causationId ? { causationId } : {}),
      occurredAt: new Date().toISOString(),
      type: type.startsWith("agent.") ? type : `agent.${type}`,
      payload,
    });
  }

  private async fetchCanonicalSnapshot(tag: string, steerId?: string): Promise<unknown> {
    return this.options.callTool({
      protocolVersion: "1",
      toolCallId: sha256Hex(`${this.options.runId}:snapshot:${tag}:${this.seq}`),
      tool: "get_project_snapshot",
      args: { projectId: this.options.projectId },
    }, steerId);
  }

  private buildUserContext(prompt: string, snapshot: unknown, instructions: PlanningInstruction[]): string {
    const current = `The daemon bound this planning run to projectId "${this.options.projectId}".\n\n` +
      `Canonical project snapshot:\n${JSON.stringify(snapshot)}\n\n`;
    const request = `User edit request:\n${prompt}` + instructions.map(({ kind, text }) =>
      `\n\n[Operator ${kind === "steer" ? "steer" : "follow-up"}]: ${text}`).join("");
    const history = [...(this.options.history ?? [])];
    while (history.length) {
      // Keep older operator requests verbatim. Only the newest replies are
      // needed to resolve references such as "use the previous suggestion".
      const exchanges = history.map(({ prompt, reply }, index) =>
        index >= history.length - 4 ? { prompt, reply } : { prompt },
      );
      const context = current +
        `Earlier completed exchanges in this project (oldest first). Use them to resolve follow-ups. Consult the current snapshot and get_plan for the actual state of proposed edits:\n${JSON.stringify(exchanges)}\n\n` +
        request;
      const head = [{ role: "system", content: VIDEO_PLANNER_PROMPT }, { role: "user", content: context }];
      if (Buffer.byteLength(JSON.stringify(head)) <= CONTEXT_BYTES * 0.8) return context;
      history.shift();
    }
    return current + request;
  }

  async execute(userPrompt: string): Promise<PlannerLoopOutcome> {
    const maxTurns = this.options.maxTurns ?? 12;
    const signal = this.abortController.signal;
    const transcript: PlannerMessage[] = [];
    const instructions: PlanningInstruction[] = [];
    let confirmedInstructions = 0;
    let steerId: string | undefined;
    let snapshot: unknown;
    let staleRevision: string | undefined;
    const pending = new Map<string, PlannerToolCall>();
    const rejected = new Map<string, string>();
    let turn = 0;
    let latest: PlannerCompletionResult | undefined;
    let failure: Extract<PlannerLoopOutcome, { status: "failed" }>["error"] | undefined;
    type Submission = { planId?: string; planHash?: string };
    let submitted: Submission | undefined;

    const adopt = async (batch: PlanningInstruction[]) => {
      if (!batch.length) return [];
      const latestSteer = batch.findLast((instruction) => instruction.kind === "steer");
      if (latestSteer?.id) steerId = latestSteer.id;
      snapshot = await this.fetchCanonicalSnapshot(`instruction-${turn}`, steerId);
      staleRevision = undefined;
      instructions.push(...batch);
      return batch.map(({ kind, text }) =>
        userMessage(kind === "steer" ? `[Operator steer]: ${text}` : `[Operator follow-up]: ${text}`));
    };

    const tools: AgentTool[] = PLANNER_OPENAI_TOOLS.map(({ function: tool }) => ({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: { type: "object" },
      execute: async (id) => {
        const call = pending.get(id);
        if (!call || signal.aborted || submitted) {
          return { content: toolContent(null), details: undefined, isError: true };
        }

        let validated: VideoToolCall;
        try {
          let args: unknown;
          try {
            args = JSON.parse(call.argumentsJson);
          } catch {
            editorFailure("INVALID_ARGUMENT", "Tool arguments are not valid JSON");
          }
          validated = validateModelToolCall(call.name, call.id, args);
        } catch (error) {
          const detail = describeEditorError(error);
          rejected.set(id, detail.code);
          return {
            content: toolContent({ ok: false, error: { code: detail.code, message: detail.sanitizedDetail } }),
            details: { code: detail.code },
            isError: true,
          };
        }

        try {
          // A response from an earlier request may finish after the user steers.
          // The daemon also checks the instruction ID to close the IPC race.
          if (this.steerQueue.length && validated.tool === "submit_edit_plan") {
            return {
              content: toolContent({ ok: false, error: { code: "CANCELLED", message: "A new user instruction is pending" } }),
              details: { code: "CANCELLED" },
              isError: true,
            };
          }
          const output = await this.options.callTool(validated, steerId);
          if (validated.tool === "submit_edit_plan") {
            const { planId, planHash } = (output ?? {}) as Submission;
            submitted = { planId, planHash };
          }
          return { content: toolContent(output), details: undefined };
        } catch (error) {
          const detail = describeEditorError(error);
          if (detail.code === "REVISION_CONFLICT" &&
              (validated.tool === "validate_edit_plan" || validated.tool === "submit_edit_plan")) {
            staleRevision = detail.sanitizedDetail;
          }
          return {
            content: toolContent({ ok: false, error: { code: detail.code, message: detail.sanitizedDetail } }),
            details: { code: detail.code },
            isError: true,
          };
        }
      },
    }));
    const allowedNames = new Set(tools.map((tool) => tool.name));

    const stream: StreamFn = async () => {
      const response = createAssistantMessageEventStream();
      const message: AssistantMessage = {
        role: "assistant", content: [], api: AVE_MODEL.api, provider: AVE_MODEL.provider,
        model: AVE_MODEL.id, timestamp: Date.now(), stopReason: "stop",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      try {
        signal.throwIfAborted();
        if (++turn > maxTurns) editorFailure("RESOURCE_EXHAUSTED", `Planner exceeded maxTurns budget (${maxTurns})`);
        pending.clear();
        rejected.clear();
        let reportedCommentary = false;
        const report = (text: string) => {
          if (signal.aborted || !text.trim()) return;
          reportedCommentary = true;
          this.emit("agent.message", { text });
        };
        const userContext = this.buildUserContext(userPrompt, snapshot, instructions);
        const messages = enforceContextBudget(
          [{ role: "system", content: VIDEO_PLANNER_PROMPT }, { role: "user", content: userContext }, ...transcript],
          this.options.maxMessages ?? 32,
          this.options.maxToolResultChars ?? 16_000,
          CONTEXT_BYTES,
        );
        const startedAt = performance.now();
        latest = await this.options.provider.complete(
          messages,
          PLANNER_OPENAI_TOOLS,
          signal,
          report,
        );
        signal.throwIfAborted();
        const { content, phase, responseHistoryKey, toolCalls } = latest;
        for (const instruction of instructions.slice(confirmedInstructions)) {
          if (instruction.id) this.emit("agent.instruction_applied", { instructionId: instruction.id, turn });
        }
        confirmedInstructions = instructions.length;
        if (latest.usage) {
          const { inputTokens, outputTokens, cachedInputTokens = 0 } = latest.usage;
          message.usage.input = inputTokens - cachedInputTokens;
          message.usage.cacheRead = cachedInputTokens;
          message.usage.output = outputTokens;
          message.usage.totalTokens = inputTokens + outputTokens;
        }
        this.emit("agent.turn", {
          turn, hasContent: Boolean(content), toolCallCount: toolCalls.length,
          providerMs: Math.round(performance.now() - startedAt),
          contextBytes: Buffer.byteLength(JSON.stringify(messages)),
          ...(latest.usage ? { usage: latest.usage } : {}),
        });
        if (content && ((phase === "commentary" && !reportedCommentary) || (!phase && toolCalls.length > 0))) {
          report(content);
        }
        transcript.push({
          role: "assistant", content,
          ...(phase ? { phase } : {}),
          ...(responseHistoryKey ? { responseHistoryKey } : {}),
          ...(toolCalls.length ? { tool_calls: toolCalls.map((call) => ({
            id: call.id, type: "function" as const,
            function: { name: call.name, arguments: call.argumentsJson },
          })) } : {}),
        });
        if (content) message.content.push({ type: "text", text: content });
        for (const [index, call] of toolCalls.entries()) {
          const id = `${turn}:${index}`;
          pending.set(id, call);
          message.content.push(toPiToolCall(call, id));
        }
        message.stopReason = toolCalls.length ? "toolUse" : "stop";
        response.push({ type: "done", reason: message.stopReason, message });
      } catch (error) {
        failure = describeEditorError(error);
        message.stopReason = signal.aborted ? "aborted" : "error";
        message.errorMessage = failure.sanitizedDetail;
        response.push({ type: "error", reason: message.stopReason, error: message });
      }
      return response;
    };

    try {
      if (this.options.promptSignature !== videoPlannerPromptSignature()) {
        editorFailure("PERMISSION_DENIED", "VIDEO_PLANNER_PROMPT signature mismatch");
      }
      snapshot = await this.fetchCanonicalSnapshot("init");
      signal.throwIfAborted();
      let submittingId: string | undefined;
      await runAgentLoop([userMessage(userPrompt)], { messages: [], tools }, {
        model: AVE_MODEL,
        convertToLlm: (messages) => messages,
        toolExecution: "sequential",
        getSteeringMessages: async () => signal.aborted ? [] : adopt(this.steerQueue.splice(0)),
        getFollowUpMessages: async () => {
          if (signal.aborted || latest?.phase === "commentary") return [];
          const followUp = this.followUpQueue.shift();
          return followUp ? adopt([followUp]) : [];
        },
        finishTurn: () => {
          if (submitted || signal.aborted) return { action: "end" };
          if (latest?.phase === "commentary") return { action: "continue" };
        },
      }, async (event) => {
        if (event.type === "message_end" && event.message.role === "toolResult") {
          const call = pending.get(event.message.toolCallId);
          if (!call) return;
          const reason = allowedNames.has(call.name) ? undefined : "PERMISSION_DENIED";
          transcript.push({
            role: "tool",
            tool_call_id: call.id,
            name: call.name,
            content: reason
              ? JSON.stringify({ ok: false, error: { code: reason, message: "Tool is not in the planner allowlist" } })
              : event.message.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n"),
          });
        }
        if (event.type === "tool_execution_start" && !submitted && !signal.aborted) {
          const call = pending.get(event.toolCallId)!;
          this.emit("agent.tool_execution_start", { tool: call.name }, sha256Hex(call.id));
        }
        if (event.type === "tool_execution_end" && !signal.aborted && !submittingId) {
          const call = pending.get(event.toolCallId)!;
          const cause = sha256Hex(call.id);
          const reason = rejected.get(event.toolCallId) ?? (allowedNames.has(call.name) ? undefined : "PERMISSION_DENIED");
          if (reason) {
            this.emit("agent.tool_rejected", { tool: call.name, reason }, cause);
            return;
          }
          this.emit("agent.tool_execution_end", {
            tool: call.name, ok: !event.isError,
            ...(event.result.details?.code ? { code: event.result.details.code } : {}),
          }, cause);
          if (submitted) {
            submittingId = cause;
            this.emit("agent.plan_submitted", { planId: submitted.planId, planHash: submitted.planHash }, cause);
          }
        }
      }, signal, stream);

      if (submitted) {
        this.emit("agent.end", { turn, submitted: true }, submittingId);
        return {
          status: "settled", ...submitted,
          summary: (latest?.phase === "final_answer" && latest.content?.trim()) ||
            "已提交视频编辑，后台将按项目执行方式处理。",
        };
      }
      signal.throwIfAborted();
      if (failure) return { status: "failed", error: failure };
      if (staleRevision) editorFailure("REVISION_CONFLICT", staleRevision);
      this.emit("agent.end", { turn, submitted: false });
      return { status: "settled", summary: latest?.content ?? "Planning completed without plan submission" };
    } catch (error) {
      return signal.aborted
        ? { status: "interrupted", reason: "aborted by operator" }
        : { status: "failed", error: describeEditorError(error) };
    }
  }
}
