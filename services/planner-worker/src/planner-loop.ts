import { randomUUID } from "node:crypto";
import {
  describeEditorError,
  editorFailure,
  type EditorEvent,
} from "@ave/contracts";
import { MAX_PLANNER_SHEETS_PER_TURN, sha256Hex, type RequestedObservation, type VideoToolCall } from "./ipc.js";
import { MAX_OBSERVATION_BYTES_PER_TURN, readObservationSheet, type ObservationReceipt } from "./observation.js";
import { VIDEO_PLANNER_PROMPT, videoPlannerPromptSignature } from "./prompt.js";
import { enforceContextBudget, type PlannerMessage, type PlannerProvider } from "./provider.js";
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
  requestedObservation?: RequestedObservation;
  maxTurns?: number;
  maxToolResultChars?: number;
  maxMessages?: number;
  callTool: (call: VideoToolCall) => Promise<unknown>;
  authorizeObservations?: (toolCallIds: string[]) => Promise<void>;
  onEvent: (event: EditorEvent) => void;
}

/**
 * Native AVE planning state loop replacing the external Pi SDK.
 * Fetches a bounded canonical project snapshot, iterates model tool calls
 * through daemon-verified tools, supports steer/followUp/abort, and terminates
 * cleanly upon `submit_edit_plan` without ever approving or rendering.
 */
export class NativePlannerLoop {
  private readonly steerQueue: string[] = [];
  private readonly followUpQueue: string[] = [];
  private readonly abortController = new AbortController();
  private seq = 0;

  constructor(private readonly options: PlannerLoopOptions) {}

  steer(text: string): void {
    this.steerQueue.push(text);
  }

  followUp(text: string): void {
    this.followUpQueue.push(text);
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

  private async fetchCanonicalSnapshot(tag: string): Promise<unknown> {
    return this.options.callTool({
      protocolVersion: "1",
      toolCallId: sha256Hex(`${this.options.runId}:snapshot:${tag}:${this.seq}`),
      tool: "get_project_snapshot",
      args: { projectId: this.options.projectId },
    });
  }

  async execute(userPrompt: string): Promise<PlannerLoopOutcome> {
    const maxTurns = this.options.maxTurns ?? 12;
    const maxMessages = this.options.maxMessages ?? 32;
    const maxToolResultChars = this.options.maxToolResultChars ?? 16_000;

    try {
      if (this.options.promptSignature !== videoPlannerPromptSignature()) {
        editorFailure("PERMISSION_DENIED", "VIDEO_PLANNER_PROMPT signature mismatch");
      }

      const initialSnapshot = await this.fetchCanonicalSnapshot("init");
      if (this.abortController.signal.aborted) {
        return { status: "interrupted", reason: "aborted before first model turn" };
      }

      const userMessage: Extract<PlannerMessage, { role: "user" }> = {
        role: "user",
        content:
          `The daemon bound this planning run to projectId "${this.options.projectId}".\n\n` +
          `Canonical project snapshot:\n${JSON.stringify(initialSnapshot)}\n\n` +
          (this.options.history?.length
            ? `Earlier completed exchanges in this project (oldest first). Use them to resolve follow-ups. Consult the current snapshot and get_plan for the actual state of proposed edits:\n${JSON.stringify(this.options.history)}\n\n`
            : ""),
      };
      const messages: PlannerMessage[] = [{ role: "system", content: VIDEO_PLANNER_PROMPT }, userMessage];
      const pendingSheets = new Map<Extract<PlannerMessage, { role: "user" | "tool" }>, {
        toolCallId: string; receipt: ObservationReceipt;
      }>();
      if (this.options.requestedObservation) {
        const call = {
          protocolVersion: "1", tool: "get_contact_sheet", args: this.options.requestedObservation,
          toolCallId: sha256Hex(`${this.options.runId}:user-requested-overview`),
        } as const;
        const event = { tool: call.tool, source: "user" };
        this.emit("agent.tool_execution_start", event, call.toolCallId);
        try {
          const output = await this.options.callTool(call);
          const sheet = readObservationSheet(call, output, MAX_OBSERVATION_BYTES_PER_TURN, maxToolResultChars);
          if (!sheet) editorFailure("CAPABILITY_UNAVAILABLE", "所选素材范围内没有可供模型查看的画面。");
          userMessage.content += `User-requested source frame manifest:\n${sheet.content}\n\n`;
          userMessage.image = sheet.image;
          pendingSheets.set(userMessage, { toolCallId: call.toolCallId, receipt: sheet.receipt });
          this.emit("agent.tool_execution_end", {
            ...event, ok: true, summary: `已提取 ${sheet.receipt.frames.length} 帧，尚无模型接收回执`,
          }, call.toolCallId);
        } catch (error) {
          this.emit("agent.tool_execution_end", { ...event, ok: false, code: describeEditorError(error).code }, call.toolCallId);
          throw error;
        }
      }

      userMessage.content += `User edit request:\n${userPrompt}`;
      for (let turn = 1; turn <= maxTurns; turn += 1) {
        if (this.abortController.signal.aborted) {
          return { status: "interrupted", reason: "aborted by operator" };
        }

        while (this.steerQueue.length > 0) {
          const text = this.steerQueue.shift()!;
          messages.push({ role: "user", content: `[Operator steer]: ${text}` });
        }

        const bounded = enforceContextBudget(messages, maxMessages, maxToolResultChars);
        const delivering = [...pendingSheets].filter(([message]) => bounded.includes(message));
        if (userMessage.image && !bounded.includes(userMessage))
          editorFailure("RESOURCE_EXHAUSTED", "所选画面超过本轮模型上下文限制。");
        if (delivering.length) {
          if (!this.options.authorizeObservations)
            editorFailure("PERMISSION_DENIED", "Video observation delivery requires authorization");
          await this.options.authorizeObservations(delivering.map(([, sheet]) => sheet.toolCallId));
          if (this.abortController.signal.aborted) return { status: "interrupted", reason: "aborted before image delivery" };
        }
        let reportedCommentary = false;
        const report = (text: string) => {
          if (this.abortController.signal.aborted || !text.trim()) return;
          reportedCommentary = true;
          this.emit("agent.message", { text });
        };
        const completion = await this.options.provider.complete(
          bounded,
          PLANNER_OPENAI_TOOLS,
          this.abortController.signal,
          report,
        );
        for (const [message, { receipt, toolCallId }] of pendingSheets) {
          if (bounded.includes(message)) {
            this.emit("agent.observation_delivered", {
              delivery: "images_attached", ...(message.role === "user" && { source: "user" }), ...receipt,
            }, toolCallId);
          }
          // Future turns retain source/frame references, never image bytes.
          delete message.image;
        }
        pendingSheets.clear();
        if (this.abortController.signal.aborted) return { status: "interrupted", reason: "aborted during model turn" };

        this.emit("agent.turn", {
          turn,
          hasContent: Boolean(completion.content),
          toolCallCount: completion.toolCalls.length,
        });

        if (completion.content && (
          (completion.phase === "commentary" && !reportedCommentary) ||
          (!completion.phase && completion.toolCalls.length > 0)
        )) report(completion.content);
        messages.push({
          role: "assistant",
          content: completion.content,
          ...(completion.phase ? { phase: completion.phase } : {}),
          ...(completion.responseHistoryKey ? { responseHistoryKey: completion.responseHistoryKey } : {}),
          ...(completion.toolCalls.length > 0
            ? {
                tool_calls: completion.toolCalls.map((tc) => ({
                  id: tc.id,
                  type: "function" as const,
                  function: { name: tc.name, arguments: tc.argumentsJson },
                })),
              }
            : {}),
        });

        if (completion.toolCalls.length === 0) {
          if (completion.phase === "commentary") continue;
          if (this.followUpQueue.length > 0) {
            const followUpText = this.followUpQueue.shift()!;
            const refreshed = await this.fetchCanonicalSnapshot(`followup-${turn}`);
            messages.push({
              role: "user",
              content:
                `[Operator follow-up]: ${followUpText}\n\n` +
                `Canonical project snapshot:\n${JSON.stringify(refreshed)}`,
            });
            continue;
          }
          const summary = completion.content ?? "Planning completed without plan submission";
          this.emit("agent.end", { turn, submitted: false });
          return { status: "settled", summary };
        }

        let observationBudget = MAX_OBSERVATION_BYTES_PER_TURN;
        for (const tc of completion.toolCalls) {
          if (this.abortController.signal.aborted) {
            return { status: "interrupted", reason: "aborted during tool loop" };
          }
          const causationId = sha256Hex(tc.id);
          this.emit("agent.tool_execution_start", { tool: tc.name }, causationId);

          let rawArgs: unknown;
          try {
            rawArgs = JSON.parse(tc.argumentsJson);
          } catch {
            const err = { code: "INVALID_ARGUMENT", message: "Tool arguments are not valid JSON" };
            this.emit("agent.tool_rejected", { tool: tc.name, reason: err.code }, causationId);
            messages.push({
              role: "tool",
              tool_call_id: tc.id,
              name: tc.name,
              content: JSON.stringify({ ok: false, error: err }),
            });
            continue;
          }

          let validated: VideoToolCall;
          try {
            validated = validateModelToolCall(tc.name, tc.id, rawArgs);
          } catch (error) {
            const detail = describeEditorError(error);
            this.emit("agent.tool_rejected", { tool: tc.name, reason: detail.code }, causationId);
            messages.push({
              role: "tool",
              tool_call_id: tc.id,
              name: tc.name,
              content: JSON.stringify({
                ok: false,
                error: { code: detail.code, message: detail.sanitizedDetail },
              }),
            });
            continue;
          }

          try {
            if (validated.tool === "get_contact_sheet" && validated.args.observation &&
                (pendingSheets.size >= MAX_PLANNER_SHEETS_PER_TURN || observationBudget <= 0))
              editorFailure("RESOURCE_EXHAUSTED", "Request additional video observations in a separate turn");
            const output = await this.options.callTool(validated);
            const sheet = validated.tool === "get_contact_sheet"
              ? readObservationSheet(validated, output, observationBudget, maxToolResultChars)
              : undefined;
            const message: Extract<PlannerMessage, { role: "tool" }> = {
              role: "tool", tool_call_id: tc.id, name: validated.tool,
              content: sheet?.content ?? JSON.stringify(output),
            };
            if (sheet) {
              message.image = sheet.image;
              observationBudget -= sheet.byteLength;
              pendingSheets.set(message, { toolCallId: validated.toolCallId, receipt: sheet.receipt });
            }
            const preview = validated.tool === "get_contact_sheet"
              ? sheet ? `已提取 ${sheet.receipt.frames.length} 帧，尚无模型接收回执`
                : validated.args.observation ? "本次未返回可发送的画面" : "已读取视频流和索引信息"
              : undefined;
            this.emit("agent.tool_execution_end", {
              tool: validated.tool, ok: true, ...(preview && { summary: preview }),
            }, causationId);
            messages.push(message);

            if (validated.tool === "submit_edit_plan") {
              const submitted = (output ?? {}) as { planId?: string; planHash?: string };
              this.emit(
                "agent.plan_submitted",
                { planId: submitted.planId, planHash: submitted.planHash },
                causationId,
              );
              this.emit("agent.end", { turn, submitted: true }, causationId);
              return {
                status: "settled",
                summary: (completion.phase === "final_answer" && completion.content?.trim()) || "已提交视频编辑，后台将按项目执行方式处理。",
                planId: submitted.planId,
                planHash: submitted.planHash,
              };
            }
          } catch (error) {
            if (this.abortController.signal.aborted) {
              return { status: "interrupted", reason: "aborted waiting for tool call" };
            }
            const detail = describeEditorError(error);
            this.emit(
              "agent.tool_execution_end",
              { tool: validated.tool, ok: false, code: detail.code },
              causationId,
            );
            messages.push({
              role: "tool",
              tool_call_id: tc.id,
              name: validated.tool,
              content: JSON.stringify({
                ok: false,
                error: { code: detail.code, message: detail.sanitizedDetail },
              }),
            });
          }
        }
      }

      return {
        status: "failed",
        error: {
          code: "RESOURCE_EXHAUSTED",
          retryable: false,
          sanitizedDetail: `Planner exceeded maxTurns budget (${maxTurns})`,
        },
      };
    } catch (error) {
      if (this.abortController.signal.aborted) {
        return { status: "interrupted", reason: "aborted by operator" };
      }
      return {
        status: "failed",
        error: describeEditorError(error),
      };
    }
  }
}
