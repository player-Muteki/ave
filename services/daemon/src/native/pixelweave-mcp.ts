/** One bounded MCP tools/call against the daemon-owned Pixelweave runtime. */
import { z } from "zod";
import { editorFailure } from "@ave/contracts";
import { runIsolated, type Isolation } from "./isolated.js";

export const PIXELWEAVE_MCP_TOOLS = ["convert", "observe", "edit", "verify", "render", "audit"] as const;
export type PixelweaveMcpTool = typeof PIXELWEAVE_MCP_TOOLS[number];

const ReplySchema = z.looseObject({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]),
  result: z.looseObject({
    isError: z.boolean().optional(),
    structuredContent: z.unknown().optional(),
    content: z.unknown().optional(),
  }).optional(),
  error: z.looseObject({ message: z.string().optional() }).optional(),
});

export interface McpCallOptions {
  readonly executable: string;
  readonly stage: string;
  readonly inputs: readonly string[];
  readonly signal: AbortSignal;
  readonly tool: PixelweaveMcpTool;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly timeout?: number;
  readonly limit?: number;
}

/** Call one tool in a fresh stdio process; no server or credentials persist. */
export async function callPixelweaveTool(
  options: McpCallOptions,
): Promise<{ report: unknown; isolation: Isolation }> {
  if (!(PIXELWEAVE_MCP_TOOLS as readonly string[]).includes(options.tool)) {
    editorFailure("PERMISSION_DENIED", "未授权的 PixelWeave MCP 工具");
  }
  const request = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: options.tool, arguments: options.arguments },
  }) + "\n";
  const result = await runIsolated({
    program: "pixelweave",
    programPath: options.executable,
    stage: options.stage,
    inputs: options.inputs,
    args: ["serve", "--stdio", "--root", options.stage, "--protocol", "mcp"],
    input: request,
    signal: options.signal,
    timeout: options.timeout ?? 120_000,
    limit: options.limit ?? 8 << 20,
  });
  const replies = result.output.toString("utf8").split(/\r?\n/)
    .filter(line => line.trim().length > 0)
    .map(line => ReplySchema.parse(JSON.parse(line)))
    .filter(reply => reply.id === 1);
  if (replies.length !== 1) {
    editorFailure("WORKER_FAILED", "PixelWeave MCP 返回了无效的应答数量");
  }
  const reply = replies[0]!;
  if (reply.error) {
    editorFailure("WORKER_FAILED", `PixelWeave MCP 调用失败：${reply.error.message ?? "未知错误"}`.slice(0, 240));
  }
  const call = reply.result;
  if (!call) editorFailure("WORKER_FAILED", "PixelWeave MCP 应答缺少 result");
  if (call.isError) {
    const detail = call.structuredContent as { reason?: unknown; message?: unknown } | undefined;
    const reason = [detail?.message, detail?.reason]
      .filter((value): value is string => typeof value === "string")
      .join(": ") || "工具返回 isError";
    editorFailure("WORKER_FAILED", `PixelWeave ${options.tool} 失败：${reason}`.slice(0, 240));
  }
  return {
    report: call.structuredContent ?? call.content ?? {},
    isolation: result.isolation,
  };
}
