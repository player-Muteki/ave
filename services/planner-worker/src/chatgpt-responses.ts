import { editorFailure } from "@ave/contracts";
import {
  hasObservationImage,
  type PlannerObservationImage,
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

function protocolFailure(): never {
  editorFailure("SCHEMA_UNSUPPORTED", "ChatGPT 返回的响应格式无效。请重新发送本次请求。");
}

function connectionFailure(signal?: AbortSignal, reading = false): never {
  if (signal?.aborted) {
    if (signal.reason?.name === "TimeoutError")
      editorFailure("UPSTREAM_UNAVAILABLE", "等待 ChatGPT 回复超时。请稍后重试，或将编辑分成较小的步骤。", true);
    editorFailure("CANCELLED", "已取消本轮 ChatGPT 请求。");
  }
  editorFailure("UPSTREAM_UNAVAILABLE", reading
    ? "与 ChatGPT 的连接在回复完成前中断。请重新发送本次请求。"
    : "无法连接 ChatGPT。请检查网络后重试。", true);
}

// Use only documented reason codes. Upstream message/detail fields may quote project content.
function providerFailure(reason: unknown, status?: number, incomplete = false): never {
  const suffix = status ? `（HTTP ${status}）` : "";
  switch (reason) {
    case "context_length_exceeded":
      editorFailure("RESOURCE_EXHAUSTED", "本轮内容超过 ChatGPT 的上下文容量。请缩小选区或在新对话中重试。" + suffix);
    case "max_output_tokens":
      editorFailure("RESOURCE_EXHAUSTED", "ChatGPT 在完成这一步前用完了输出额度。请将编辑拆成较小的步骤。" + suffix);
    case "insufficient_quota":
      editorFailure("RESOURCE_EXHAUSTED", "ChatGPT 账号当前的可用额度不足。请检查账号用量。" + suffix);
    case "content_filter":
    case "content_policy_violation":
      editorFailure("CAPABILITY_UNAVAILABLE", "ChatGPT 的内容过滤器中止了本次回复。请调整请求。" + suffix);
    case "rate_limit_exceeded":
      editorFailure("UPSTREAM_UNAVAILABLE", "ChatGPT 的请求频率已达上限。请稍后重试。" + suffix, status === 429);
    case "server_error":
      editorFailure("UPSTREAM_UNAVAILABLE", "ChatGPT 服务暂时无法完成本轮请求。请稍后重试。" + suffix, !!status && status >= 500);
  }
  if (status === 401) editorFailure("UNAUTHENTICATED", "ChatGPT 登录已失效。请重新登录。" + suffix);
  if (status === 403) editorFailure("PERMISSION_DENIED", "ChatGPT 拒绝访问。请检查当前账号和模型权限。" + suffix);
  if (status === 429)
    editorFailure("UPSTREAM_UNAVAILABLE", "ChatGPT 用量或频率已达上限。请检查用量或稍后重试。" + suffix, true);
  if (status)
    editorFailure("UPSTREAM_UNAVAILABLE", "ChatGPT 模型请求失败。请检查模型设置或稍后重试。" + suffix, status >= 500);
  editorFailure("UPSTREAM_UNAVAILABLE", incomplete
    ? "ChatGPT 提前结束了本轮回复。请缩小编辑范围或重新发送请求。"
    : "ChatGPT 报告本轮请求失败。请稍后重试。");
}

/** Limit error bodies separately from successful streams; never display or log their contents. */
async function httpFailure(response: Response, signal: AbortSignal): Promise<never> {
  let reason: unknown;
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
  if (reader) {
    try {
      let json = "";
      while (json.length <= 8192) {
        const { value, done } = await reader.read();
        if (done) {
          reason = JSON.parse(json)?.error?.code;
          break;
        }
        if (value.length > 8192 - json.length) break;
        json += value;
      }
    } catch {
      // The numeric HTTP status still identifies the failure.
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  if (signal.aborted) connectionFailure(signal, true);
  return providerFailure(reason, response.status);
}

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
      if (!part || typeof part !== "object") protocolFailure();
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
  signal?: AbortSignal,
  onUsage?: (usage: PlannerUsage | undefined) => void,
): Promise<OutputItem[]> {
  if (!response.body) protocolFailure();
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
      const { value, done } = await reader.read().catch(() => connectionFailure(signal, true));
      buffer += value ?? "";
      size += value?.length ?? 0;
      if (size > 16_000_000) editorFailure("RESOURCE_EXHAUSTED", "ChatGPT 的回复超过 AVE 的接收上限。请将编辑拆成较小的步骤。");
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
        let event;
        try { event = JSON.parse(data); } catch { protocolFailure(); }
        if (!event || typeof event.type !== "string") protocolFailure();
        if (event.type === "response.output_item.done")
          reportItem(event.item, event.output_index);
        if (event.type === "response.completed") {
          const items: OutputItem[] = event.response?.output;
          if (event.response?.status && event.response.status !== "completed") protocolFailure();
          if (!Array.isArray(items) || items.some(item => !item || typeof item.type !== "string")) protocolFailure();
          items.forEach(reportItem);
          const usage = event.response.usage;
          onUsage?.(readPlannerUsage(usage?.input_tokens, usage?.output_tokens, usage?.input_tokens_details?.cached_tokens));
          return items;
        }
        if (event.type === "response.incomplete") providerFailure(event.response?.incomplete_details?.reason, undefined, true);
        if (event.type === "response.failed") providerFailure(event.response?.error?.code);
        if (event.type === "error") providerFailure(event.code ?? event.error?.code);
      }
      if (done) connectionFailure(signal, true);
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
        const retryable =
          error instanceof Error &&
          error.name === "EditorError" &&
          "retryable" in error &&
          (error as { retryable?: boolean }).retryable === true;
        if (!retryable || publishedProgress || attempt >= this.maxRetries ||
            hasObservationImage(messages)) {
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
    const imageContent = (text: string, image: PlannerObservationImage) => [
      { type: "input_text", text },
      { type: "input_image", image_url: `data:${image.mediaType};base64,${image.data}`, detail: "auto" },
    ];
    const retained = new Set<string>();
    for (const m of messages) {
      if (m.role === "system") instructions += m.content + "\n";
      else if (m.role === "tool")
        input.push({
          type: "function_call_output",
          call_id: m.tool_call_id,
          output: m.image ? imageContent(m.content, m.image) : m.content,
        });
      else if (m.role === "user" && m.image)
        input.push({ role: "user", content: imageContent(m.content, m.image) });
      else if (
        m.role === "assistant" &&
        (m.responseHistoryKey || m.tool_calls?.length)
      ) {
        const key = m.responseHistoryKey ?? "tool:" + m.tool_calls![0].id;
        const items = this.history.get(key);
        retained.add(key);
        if (!items) editorFailure("WORKFLOW_STATE", "AVE 无法衔接上一轮 ChatGPT 工具调用。请重新发送本次请求。");
        input.push(...items);
      } else if (m.content) input.push({ role: m.role, content: m.content });
    }
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(this.timeout)]);
    const res = await fetch(this.endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: "Bearer " + this.token,
        "content-type": "application/json",
      },
      signal: requestSignal,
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
      }, messages),
    }).catch(() => connectionFailure(requestSignal));
    if (!res.ok) return httpFailure(res, requestSignal);
    let usage: PlannerUsage | undefined;
    const output = await completedOutput(res, onCommentary, requestSignal, value => { usage = value; });
    const toolCalls = [];
    const newCallIds = new Set<string>();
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
        (item.status && item.status !== "completed") ||
        typeof item.call_id !== "string" || !item.call_id ||
        typeof item.name !== "string" || !item.name ||
        typeof item.arguments !== "string" ||
        this.executed.has(item.call_id) || newCallIds.has(item.call_id)
      )
        editorFailure("SCHEMA_UNSUPPORTED", "ChatGPT 返回了无效或重复的工具调用。本轮工具请求已停止，请重新发送指令。");
      newCallIds.add(item.call_id);
      toolCalls.push({
        id: item.call_id,
        name: item.name,
        argumentsJson: item.arguments,
      });
    }
    // Publish the whole batch only after every item validated.
    for (const id of newCallIds) this.executed.add(id);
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
