import { editorFailure } from "@ave/contracts";
import {
  plannerRequestBody,
  readPlannerUsage,
  type PlannerCompletionResult,
  type PlannerMessage,
  type PlannerProvider,
  type PlannerUsage,
} from "./provider.js";
import type { OpenAiToolDefinition } from "./tool-schemas.js";

interface OutputItem {
  type: string;
  id?: string;
  role?: string;
  status?: string;
  phase?: string | null;
  name?: string;
  namespace?: string;
  arguments?: string;
  call_id?: string;
  content?: Array<{ type?: string; text?: string; refusal?: string }>;
}

class IncompleteResponsesStreamError extends Error {}

function messageText(item: OutputItem): string {
  if (
    item.type !== "message" ||
    (item.role && item.role !== "assistant") ||
    (item.status && item.status !== "completed")
  )
    return "";
  const parts = Array.isArray(item.content) ? item.content : [];
  return parts
    .map((part) => {
      // Untyped text parts occur on older compatible endpoints.
      if (part.type === "output_text" || part.type == null)
        return typeof part.text === "string" ? part.text : "";
      if (part.type === "refusal" && typeof part.refusal === "string")
        return part.refusal;
      return "";
    })
    .join("");
}

// Only a completed response can dispatch tools. Its output contains the assembled
// arguments, even when individual SSE deltas split a UTF-8 character.
export async function completedOutput(
  response: Response,
  onCommentary?: (text: string) => void,
  onUsage?: (usage: PlannerUsage | undefined) => void,
): Promise<OutputItem[]> {
  if (!response.body) throw new Error("模型响应缺少事件流");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let size = 0;
  const reported = new Set<string>();
  const reportItem = (item: OutputItem, index?: number) => {
    if (item?.phase !== "commentary" || !onCommentary) return;
    const text = messageText(item);
    if (!text.trim()) return;
    const keys = [
      ...(typeof item.id === "string" ? ["id:" + item.id] : []),
      ...(typeof index === "number" ? ["index:" + index] : []),
    ];
    if (!keys.length || keys.some((key) => reported.has(key))) return;
    for (const key of keys) reported.add(key);
    onCommentary(text);
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += value ?? "";
      size += value?.length ?? 0;
      if (size > 16_000_000) throw new Error("模型响应超过限制");
      if (done) buffer += "\n\n";
      let separator;
      while ((separator = /\r?\n\r?\n/.exec(buffer))) {
        const block = buffer.slice(0, separator.index);
        buffer = buffer.slice(separator.index + separator[0].length);
        const data = block
          .split(/\r?\n/)
          .filter((s) => s.startsWith("data:"))
          .map((s) => s.slice(5).trimStart())
          .join("\n");
        if (!data || data === "[DONE]") continue;
        const event = JSON.parse(data);
        if (event.type === "response.output_item.done")
          reportItem(event.item, event.output_index);
        if (
          event.type === "response.completed" &&
          Array.isArray(event.response?.output)
        ) {
          const items: OutputItem[] = event.response.output;
          items.forEach(reportItem);
          const usage = event.response.usage;
          onUsage?.(readPlannerUsage(usage?.input_tokens, usage?.output_tokens, usage?.input_tokens_details?.cached_tokens));
          return items;
        }
        if (
          ["response.failed", "response.incomplete", "error"].includes(
            event.type,
          )
        )
          throw new Error("模型未完成本轮响应");
      }
      if (done) throw new IncompleteResponsesStreamError("模型连接在响应完成前中断");
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export class ChatGptResponses implements PlannerProvider {
  private readonly history = new Map<string, OutputItem[]>();
  private readonly executed = new Set<string>();
  private turn = 0;
  private readonly endpoint: string;
  private readonly maxRetries: number;
  private readonly retryBaseMs: number;
  constructor(
    private token: string,
    private model: string,
    private timeout: number,
    options: { baseUrl?: string; maxRetries?: number; retryBaseMs?: number } = {},
  ) {
    const base = (options.baseUrl ?? "https://api.openai.com/v1/responses").replace(/\/+$/, "");
    this.endpoint = base.endsWith("/responses") ? base : `${base}/responses`;
    this.maxRetries = options.maxRetries ?? 2;
    this.retryBaseMs = options.retryBaseMs ?? 250;
  }
  async complete(
    messages: PlannerMessage[],
    tools: readonly OpenAiToolDefinition[],
    signal: AbortSignal,
    onCommentary?: (text: string) => void,
  ): Promise<PlannerCompletionResult> {
    let attempt = 0;
    let publishedProgress = false;
    const report = onCommentary && ((text: string) => {
      publishedProgress = true;
      onCommentary(text);
    });
    while (true) {
      try {
        return await this.completeOnce(messages, tools, signal, report);
      } catch (error) {
        if (signal.aborted) editorFailure("CANCELLED", "Planning run aborted");
        const interrupted = error instanceof IncompleteResponsesStreamError ||
          error instanceof TypeError ||
          (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"));
        const retryable = interrupted || (
          error instanceof Error && error.name === "EditorError" &&
          "retryable" in error && error.retryable === true
        );
        if (!retryable || publishedProgress || attempt >= this.maxRetries) {
          if (interrupted) editorFailure("UPSTREAM_UNAVAILABLE", "模型连接中断，请重试。", true);
          throw error;
        }
        const delayMs = this.retryBaseMs * 2 ** attempt;
        attempt += 1;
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
          if (signal.aborted) onAbort();
        }).catch(() => {
          editorFailure("CANCELLED", "Planning run aborted");
        });
      }
    }
  }
  private async completeOnce(
    messages: PlannerMessage[],
    tools: readonly OpenAiToolDefinition[],
    signal: AbortSignal,
    onCommentary?: (text: string) => void,
  ): Promise<PlannerCompletionResult> {
    const input: unknown[] = [];
    let instructions = "";
    const retained = new Set<string>();
    for (const m of messages) {
      if (m.role === "system") instructions += m.content + "\n";
      else if (m.role === "tool")
        input.push({
          type: "function_call_output",
          call_id: m.tool_call_id,
          output: m.content,
        });
      else if (
        m.role === "assistant" &&
        (m.responseHistoryKey || m.tool_calls?.length)
      ) {
        const key = m.responseHistoryKey ?? "tool:" + m.tool_calls![0].id;
        const items = this.history.get(key);
        retained.add(key);
        if (!items) throw new Error("缺少上一轮模型响应记录");
        input.push(...items);
      } else if (m.content) input.push({ role: m.role, content: m.content });
    }
    const res = await fetch(this.endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: "Bearer " + this.token,
        "content-type": "application/json",
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeout)]),
      body: plannerRequestBody({
        model: this.model,
        instructions,
        input,
        store: false,
        stream: true,
        include: ["reasoning.encrypted_content"],
        tools: [
          {
            type: "namespace",
            name: "ave",
            description: "AVE project inspection and edit proposals",
            tools: tools.map((t) => ({ type: "function", ...t.function })),
          },
        ],
      }),
    });
    if (!res.ok) {
      const detail =
        res.status === 429
          ? "ChatGPT 用量或频率已达上限"
          : res.status === 401
            ? "请重新登录 ChatGPT"
            : "ChatGPT 模型请求失败";
      editorFailure(
        "UPSTREAM_UNAVAILABLE",
        detail + " (HTTP " + res.status + ")",
        res.status >= 500 || res.status === 429,
      );
    }
    let usage: PlannerUsage | undefined;
    const output = await completedOutput(res, onCommentary, (value) => { usage = value; });
    const toolCalls = [];
    const commentary: string[] = [];
    const final: string[] = [];
    const legacy: string[] = [];
    for (const item of output) {
      const text = messageText(item);
      if (text) {
        if (item.phase === "commentary") commentary.push(text);
        else if (item.phase === "final_answer") final.push(text);
        else if (item.phase == null) legacy.push(text);
      }
      if (item.type !== "function_call") continue;
      if (
        (item.namespace && item.namespace !== "ave") ||
        !item.call_id ||
        !item.name ||
        typeof item.arguments !== "string" ||
        this.executed.has(item.call_id)
      )
        throw new Error("无效或重复的工具调用");
      this.executed.add(item.call_id);
      toolCalls.push({
        id: item.call_id,
        name: item.name,
        argumentsJson: item.arguments,
      });
    }
    let content = legacy.join("\n\n") || null;
    let phase: "commentary" | "final_answer" | undefined;
    if (final.length) {
      phase = "final_answer";
      content = final.join("\n\n");
    } else if (!content && commentary.length) {
      phase = "commentary";
      content = commentary.join("\n\n");
    }
    // With store:false, replay the original phase and opaque reasoning items.
    // Tool-call IDs already identify prior tool turns. A phase-only turn needs its own key.
    for (const key of this.history.keys()) {
      if (!retained.has(key)) this.history.delete(key);
    }
    let responseHistoryKey: string | undefined;
    if (toolCalls.length) this.history.set("tool:" + toolCalls[0].id, output);
    else if (phase) {
      responseHistoryKey = "turn:" + ++this.turn;
      this.history.set(responseHistoryKey, output);
    }
    return {
      content,
      toolCalls,
      ...(usage ? { usage } : {}),
      ...(phase && { phase }),
      ...(responseHistoryKey && { responseHistoryKey }),
    };
  }
}
