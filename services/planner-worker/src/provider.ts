import { editorFailure } from "@ave/contracts";
import type { OpenAiToolDefinition } from "./tool-schemas.js";

export type AssistantPhase = "commentary" | "final_answer";

export type PlannerObservationImage = { mediaType: "image/jpeg"; data: string };

export type PlannerMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string; image?: PlannerObservationImage }
  | {
      role: "assistant";
      content: string | null;
      phase?: AssistantPhase;
      /** Opaque Responses replay key, used inside the worker only. */
      responseHistoryKey?: string;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
    }
  | { role: "tool"; tool_call_id: string; name: string; content: string; image?: PlannerObservationImage };

export function hasObservationImage(messages: PlannerMessage[]): boolean {
  return messages.some(m => "image" in m && !!m.image);
}

export interface PlannerToolCall {
  id: string;
  name: string;
  argumentsJson: string;
}

export interface PlannerUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
}

export function readPlannerUsage(input: unknown, output: unknown, cached?: unknown): PlannerUsage | undefined {
  const count = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (!count(input) || !count(output)) return undefined;
  return {
    inputTokens: input,
    outputTokens: output,
    ...(count(cached) && cached <= input ? { cachedInputTokens: cached } : {}),
  };
}

export interface PlannerCompletionResult {
  usage?: PlannerUsage;
  content: string | null;
  toolCalls: PlannerToolCall[];
  phase?: AssistantPhase;
  responseHistoryKey?: string;
}

export interface PlannerProvider {
  /** Report complete, explicitly public progress items. Final answers stay in the result. */
  complete(
    messages: PlannerMessage[],
    tools: readonly OpenAiToolDefinition[],
    signal: AbortSignal,
    onCommentary?: (text: string) => void,
  ): Promise<PlannerCompletionResult>;
}

// Bound the serialized request as well as individual tool results. Bytes are
// a conservative size guard, independent of the provider's token accounting.
export const MAX_PLANNER_REQUEST_BYTES = 160_000;

/**
 * Bound conversation context sent to the model provider so long multi-turn
 * runs keep complete tool groups and bounded text. Authorized JPEGs have a
 * separate per-call and per-turn budget and are dropped after one model turn.
 */
function observationDataBytes(messages: PlannerMessage[]): number {
  return messages.reduce((sum, message) =>
    sum + ("image" in message && message.image ? message.image.data.length : 0), 0);
}

function contextTextBytes(messages: PlannerMessage[]): number {
  return Buffer.byteLength(JSON.stringify(messages)) - observationDataBytes(messages);
}

export function enforceContextBudget(
  messages: PlannerMessage[],
  maxMessages = 32,
  maxToolResultChars = 16_000,
  maxBytes = MAX_PLANNER_REQUEST_BYTES,
): PlannerMessage[] {
  const head = messages.slice(0, 2);
  let remainingBytes = maxBytes - contextTextBytes(head);
  if (remainingBytes < 0) {
    editorFailure("RESOURCE_EXHAUSTED", "当前时间线和用户要求超出单次规划容量，请缩小编辑范围。");
  }

  const groups: PlannerMessage[][] = [];
  for (const message of messages.slice(2)) {
    if (message.role !== "tool") {
      groups.push([message]);
    } else if (groups.at(-1)?.[0]?.role === "assistant") {
      const result = message.content.length <= maxToolResultChars
        ? message.content
        : JSON.stringify({ truncated: true, preview: message.content.slice(0, maxToolResultChars) });
      groups.at(-1)!.push({ ...message, content: result });
    }
  }

  const retained: PlannerMessage[][] = [];
  let messageCount = head.length;
  for (let i = groups.length - 1; i >= 0; i--) {
    const group = groups[i]!;
    const bytes = contextTextBytes(group);
    if (messageCount + group.length > maxMessages || bytes > remainingBytes) {
      // Repeating the same request after dropping the newest tool result can
      // trap the model in a loop. Surface a size error instead.
      if (i === groups.length - 1 && group.length > 1) {
        editorFailure("RESOURCE_EXHAUSTED", "本轮工具结果超出规划容量，请减少单次读取量。");
      }
      break;
    }
    retained.unshift(group);
    remainingBytes -= bytes;
    messageCount += group.length;
  }
  return head.concat(retained.flat());
}

export function plannerRequestBody(payload: unknown, messages: PlannerMessage[] = []): string {
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body) - observationDataBytes(messages) > MAX_PLANNER_REQUEST_BYTES) {
    editorFailure("RESOURCE_EXHAUSTED", "模型请求超出规划容量，请缩小编辑范围或开始新的聊天。");
  }
  return body;
}

export interface OpenAiProviderOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  timeoutMs?: number;
}

interface ChatCompletionResponse {
  choices?: Array<{
    message?: {
      role?: string;
      phase?: string | null;
      content?: string | null;
      tool_calls?: Array<{
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
  error?: { message?: string };
}

// Chat Completions accepts images on user messages, not tool messages. Append
// the labeled sheets only after all parallel tool replies (before any steer).
function chatMessages(messages: PlannerMessage[]): unknown[] {
  const wire: unknown[] = [];
  const sheets: unknown[] = [];
  const imagePart = (image: PlannerObservationImage) => ({
    type: "image_url", image_url: { url: `data:${image.mediaType};base64,${image.data}` },
  });
  for (const message of messages) {
    if (message.role !== "tool" && sheets.length) {
      wire.push({ role: "user", content: sheets.splice(0) });
    }
    if (message.role === "tool" && message.image) {
      const { image, ...result } = message;
      wire.push(result);
      sheets.push(
        { type: "text", text: `AVE video observation for tool call ${message.tool_call_id} (tile numbers refer to its manifest).` },
        imagePart(image),
      );
    } else if (message.role === "user" && message.image) {
      wire.push({ role: "user", content: [{ type: "text", text: message.content }, imagePart(message.image)] });
    } else {
      wire.push(message);
    }
  }
  if (sheets.length) wire.push({ role: "user", content: sheets });
  return wire;
}

/**
 * Single strict JSON-Schema tool-calling provider client (OpenAI-compatible
 * `/v1/chat/completions` endpoint).
 */
export class OpenAiCompatibleProvider implements PlannerProvider {
  private readonly endpoint: string;
  private readonly apiKey?: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseMs: number;

  constructor(options: OpenAiProviderOptions & { maxRetries?: number; retryBaseMs?: number }) {
    const trimmed = options.baseUrl.replace(/\/+$/, "");
    this.endpoint = trimmed.endsWith("/chat/completions") ? trimmed : `${trimmed}/chat/completions`;
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxRetries = options.maxRetries ?? 2;
    this.retryBaseMs = options.retryBaseMs ?? 250;
  }

  async complete(
    messages: PlannerMessage[],
    tools: readonly OpenAiToolDefinition[],
    signal: AbortSignal,
  ): Promise<PlannerCompletionResult> {
    let attempt = 0;
    while (true) {
      try {
        return await this.completeOnce(messages, tools, signal);
      } catch (error) {
        const retryable =
          error instanceof Error &&
          error.name === "EditorError" &&
          "retryable" in error &&
          (error as { retryable?: boolean }).retryable === true;
        if (!retryable || signal.aborted || attempt >= this.maxRetries ||
            hasObservationImage(messages)) {
          throw error;
        }
        const delayMs = this.retryBaseMs * 2 ** attempt;
        attempt += 1;
        await waitWithAbort(delayMs, signal);
      }
    }
  }

  private async completeOnce(
    messages: PlannerMessage[],
    tools: readonly OpenAiToolDefinition[],
    signal: AbortSignal,
  ): Promise<PlannerCompletionResult> {
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), this.timeoutMs);
    const onAbort = () => timeoutController.abort();
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (this.apiKey) {
        headers.authorization = `Bearer ${this.apiKey}`;
      }
      const hasImages = hasObservationImage(messages);
      const res = await fetch(this.endpoint, {
        method: "POST",
        ...(hasImages && { redirect: "error" }),
        headers,
        body: plannerRequestBody({
          model: this.model,
          messages: chatMessages(messages),
          tools,
          tool_choice: "auto",
          temperature: 0,
        }, messages),
        signal: timeoutController.signal,
      });

      const body = (await res.json().catch((error: unknown) => {
        if (timeoutController.signal.aborted) throw error;
        return null;
      })) as ChatCompletionResponse | null;
      if (!res.ok) {
        // Some compatible gateways echo invalid input in their errors. Those
        // errors reach persisted job events; never propagate a visual request.
        const msg = hasImages ? `Provider rejected video observation (HTTP ${res.status})`
          : body?.error?.message ?? `Provider HTTP ${res.status}`;
        editorFailure("UPSTREAM_UNAVAILABLE", msg, res.status >= 500 || res.status === 429);
      }
      const msg = body?.choices?.[0]?.message;
      if (!msg) {
        editorFailure("WORKER_FAILED", "Model response did not include a choice message");
      }
      const toolCalls: PlannerToolCall[] = [];
      for (const tc of msg.tool_calls ?? []) {
        if (tc.type !== "function" || !tc.id || !tc.function?.name) {
          editorFailure("INVALID_ARGUMENT", "Malformed tool call in model response");
        }
        toolCalls.push({
          id: tc.id,
          name: tc.function.name,
          argumentsJson: tc.function.arguments ?? "{}",
        });
      }
      if ((msg.role && msg.role !== "assistant") || (msg.phase != null && msg.phase !== "commentary" && msg.phase !== "final_answer")) {
        editorFailure("WORKER_FAILED", "Model response did not include a public assistant message");
      }
      const usage = readPlannerUsage(
        body?.usage?.prompt_tokens,
        body?.usage?.completion_tokens,
        body?.usage?.prompt_tokens_details?.cached_tokens,
      );
      return {
        ...(usage ? { usage } : {}),
        content: typeof msg.content === "string" ? msg.content : null,
        toolCalls,
        ...(msg.phase ? { phase: msg.phase } : {}),
      };
    } catch (error) {
      if (signal.aborted) {
        editorFailure("CANCELLED", "Planning run aborted");
      }
      if (error instanceof Error && error.name === "EditorError") {
        throw error;
      }
      if (error instanceof Error && error.name === "AbortError") {
        editorFailure("UPSTREAM_UNAVAILABLE", "Model request timed out", true);
      }
      editorFailure(
        "UPSTREAM_UNAVAILABLE",
        error instanceof Error ? error.message : "Planner provider request failed",
        true,
      );
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }
}

async function waitWithAbort(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    editorFailure("CANCELLED", "Planning run aborted");
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("ABORTED"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  }).catch(() => {
    editorFailure("CANCELLED", "Planning run aborted");
  });
}
