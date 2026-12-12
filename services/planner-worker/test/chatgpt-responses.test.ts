import { afterEach, expect, it, vi } from "vitest";
import { PiPlannerLoop } from "../src/planner-loop.js";
import { type VideoToolCall, videoPlannerPromptSignature } from "../src/index.js";
import { ChatGptResponses, completedOutput } from "../src/chatgpt-responses.js";

function stream(events: unknown[]) {
  const bytes = new TextEncoder().encode(
    events.map((v) => "data: " + JSON.stringify(v) + "\r\n\r\n").join(""),
  );
  return new Response(
    new ReadableStream({
      start(c) {
        for (const b of bytes) c.enqueue(Uint8Array.of(b));
        c.close();
      },
    }),
  );
}
afterEach(() => vi.unstubAllGlobals());

it("exposes scoped pixel edits on the ChatGPT wire and dispatches the validated proposal", async () => {
  const range = { start: { num: "0", den: "1" }, duration: { num: "3", den: "1" } };
  const pixelProgram = {
    red: "sampleR(x+0.02*sin(y*20+t*3),y)",
    green: "g",
    blue: "mix(b,1,0.15+0.15*sin(t*2))",
    activeRange: { start: { num: "1", den: "1" }, duration: { num: "1", den: "1" } },
  };
  const draft = {
    schemaVersion: "video.edit-plan/v1", projectId: "project", baseTimelineRevision: "0",
    baseAssetManifestHash: "b".repeat(64), intent: "让画面的红色波动，蓝色呼吸一秒",
    trimOperations: [{
      opId: "trim-1", order: "1", trackId: "v1", clipId: "clip-1", recordRange: range, sourceRange: range,
      source: { assetId: "source", assetContentHash: "a".repeat(64), streamUid: "video-0", probeRevision: "1" },
      frameHold: null, pixelProgram,
    }],
    audioOperations: [], transformOperations: [], transitionOperations: [], subtitleOperations: [],
    generationRequests: [], qaRequirements: [], externalDestinations: [], maxCostMicros: "0",
  };
  const completion = (name: string) => stream([{ type: "response.completed", response: { output: [{
    type: "function_call", namespace: "ave", call_id: name, name, arguments: JSON.stringify(draft),
  }] } }]);
  const mock = vi.fn()
    .mockResolvedValueOnce(completion("validate_edit_plan"))
    .mockResolvedValueOnce(completion("submit_edit_plan"));
  vi.stubGlobal("fetch", mock);
  const calls: VideoToolCall[] = [];
  const result = await new PiPlannerLoop({
    projectId: draft.projectId, runId: "run", sessionId: "session", promptSignature: videoPlannerPromptSignature(),
    provider: new ChatGptResponses("fixture-token", "fixture-model", 30000),
    callTool: async call => {
      calls.push(call);
      return call.tool === "submit_edit_plan" ? { planId: "visual-plan" } : { ok: true };
    },
    onEvent: () => {},
  }).execute(draft.intent);

  expect(result).toMatchObject({ status: "settled", planId: "visual-plan" });
  expect(calls.map(c => c.tool)).toEqual(["get_project_snapshot", "validate_edit_plan", "submit_edit_plan"]);
  const wire = JSON.parse(mock.mock.calls[0][1].body);
  expect(wire.tools[0]).toMatchObject({ type: "namespace", name: "ave" });
  for (const call of calls) {
    if (call.tool !== "validate_edit_plan" && call.tool !== "submit_edit_plan") continue;
    expect(call.args.trimOperations[0].pixelProgram).toEqual(pixelProgram);
    expect(call.args.trimOperations[0]).not.toHaveProperty("frameHold");
    const tool = wire.tools[0].tools.find((entry: { name: string }) => entry.name === call.tool);
    expect(tool.strict).toBe(true);
    const fields = tool.parameters.properties;
    const trim = fields.trimOperations.items;
    expect(trim.required).toContain("pixelProgram");
    expect(trim.properties.pixelProgram.anyOf).toEqual([
      expect.objectContaining({
        type: "object", additionalProperties: false,
        required: expect.arrayContaining(["red", "green", "blue", "activeRange"]),
        properties: expect.objectContaining({
          red: expect.objectContaining({ type: "string" }),
          green: expect.objectContaining({ type: "string" }),
          blue: expect.objectContaining({ type: "string" }),
          activeRange: { anyOf: [expect.objectContaining({ type: "object" }), { type: "null" }] },
        }),
      }),
      { type: "null" },
    ]);
    expect(fields.transformOperations.items.properties).not.toHaveProperty("pixelProgram");
    expect(fields.audioOperations.items.properties).not.toHaveProperty("pixelProgram");
  }
  const next = JSON.parse(mock.mock.calls[1][1].body);
  expect(next.input.at(-1)).toEqual({ type: "function_call_output", call_id: "validate_edit_plan", output: '{"ok":true}' });
});

it("only dispatches completed tool calls and retains reasoning and call IDs across turns", async () => {
  const call = {
    type: "function_call",
    name: "get_plan",
    namespace: "ave",
    call_id: "abc",
    arguments: "{}",
  };
  const reasoning = { type: "reasoning", encrypted_content: "opaque" };
  const mock = vi
    .fn()
    .mockResolvedValueOnce(
      stream([
        { type: "response.function_call_arguments.delta", delta: "{" },
        { type: "response.completed", response: { output: [reasoning, call] } },
      ]),
    )
    .mockResolvedValueOnce(
      stream([
        {
          type: "response.completed",
          response: {
            output: [{ type: "message", content: [{ text: "完成" }] }],
          },
        },
      ]),
    );
  vi.stubGlobal("fetch", mock);
  const provider = new ChatGptResponses("test", "sample", 30000);
  const signal = new AbortController().signal;
  expect(
    (await provider.complete([{ role: "system", content: "edit" }], [], signal))
      .toolCalls[0].id,
  ).toBe("abc");
  const reply = await provider.complete(
    [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "abc",
            type: "function",
            function: { name: "get_plan", arguments: "{}" },
          },
        ],
      },
      { role: "tool", name: "get_plan", tool_call_id: "abc", content: "ok" },
    ],
    [],
    signal,
  );
  expect(reply.content).toBe("完成");
  expect(JSON.parse(mock.mock.calls[1][1].body).input).toEqual([
    reasoning,
    call,
    { type: "function_call_output", call_id: "abc", output: "ok" },
  ]);
});
it("rejects an interrupted or failed response before dispatch", async () => {
  await expect(
    completedOutput(
      stream([
        { type: "response.function_call_arguments.done", arguments: "{}" },
      ]),
    ),
  ).rejects.toThrow();
  await expect(
    completedOutput(stream([{ type: "response.failed" }])),
  ).rejects.toThrow();
});

it.each([
  [{ type: "response.failed", response: { error: { code: "context_length_exceeded", message: "private" } } },
    "RESOURCE_EXHAUSTED", "上下文"],
  [{ type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } },
    "RESOURCE_EXHAUSTED", "输出额度"],
  [{ type: "error", code: "insufficient_quota", message: "private" }, "RESOURCE_EXHAUSTED", "可用额度"],
  [{ type: "response.failed", response: { error: { code: "private", message: "private" } } },
    "UPSTREAM_UNAVAILABLE", "ChatGPT 报告"],
  [{ type: "response.completed", response: { output: [null] } }, "SCHEMA_UNSUPPORTED", "响应格式"],
  [{ type: "response.in_progress" }, "UPSTREAM_UNAVAILABLE", "连接"],
] as const)("preserves a safe provider diagnosis in the failed planning run (%#)", async (event, code, detail) => {
  const fetch = vi.fn().mockResolvedValue(stream([event]));
  vi.stubGlobal("fetch", fetch);
  const result = await new PiPlannerLoop({
    projectId: "p", runId: "r", sessionId: "s", promptSignature: videoPlannerPromptSignature(),
    provider: new ChatGptResponses("private", "fixture", 30000, { maxRetries: 0 }), callTool: async () => ({}), onEvent: () => {},
  }).execute("检查画面");
  expect(result).toMatchObject({ status: "failed", error: { code, sanitizedDetail: expect.stringContaining(detail) } });
  expect(JSON.stringify(result)).not.toContain("private");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("distinguishes malformed SSE, a network failure, request timeout and cancellation", async () => {
  await expect(completedOutput(new Response("data: {private\n\n")))
    .rejects.toMatchObject({ code: "SCHEMA_UNSUPPORTED", message: expect.stringContaining("格式") });
  const fetch = vi.fn()
    .mockRejectedValueOnce(new TypeError("private network detail"))
    .mockImplementation((_url, init: RequestInit) => new Promise((_resolve, reject) => {
      const signal = init.signal!;
      if (signal.aborted) reject(signal.reason);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
  vi.stubGlobal("fetch", fetch);
  const provider = new ChatGptResponses("private", "fixture", 25, { maxRetries: 0 });
  const request = (signal = new AbortController().signal) => provider.complete([], [], signal);
  await expect(request()).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE", message: expect.stringContaining("无法连接") });
  await expect(request()).rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE", message: expect.stringContaining("超时") });
  await expect(request(AbortSignal.abort())).rejects.toMatchObject({ code: "CANCELLED" });
});

it("keeps a refused parallel tool batch atomic and rejects completed call ids on replay", async () => {
  const call = { type: "function_call", namespace: "ave", name: "get_plan", call_id: "first", arguments: "{}" };
  const batch = (...calls: unknown[]) => stream([{ type: "response.completed", response: { output: calls } }]);
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(batch(call, call))
    .mockResolvedValueOnce(batch(call))
    .mockResolvedValueOnce(batch(call)));
  const provider = new ChatGptResponses("private", "fixture", 30000, { maxRetries: 0 });
  const request = () => provider.complete([], [], new AbortController().signal);
  await expect(request()).rejects.toMatchObject({ code: "SCHEMA_UNSUPPORTED" });
  await expect(request()).resolves.toMatchObject({ toolCalls: [{ id: "first" }] });
  await expect(request()).rejects.toMatchObject({ code: "SCHEMA_UNSUPPORTED" });
});

it("keeps quota details private and does not retransmit an image on a transient HTTP failure", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: { code: "insufficient_quota", message: "private" } }, { status: 429 }))
    .mockResolvedValueOnce(new Response("private", { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  const provider = new ChatGptResponses("private", "fixture", 30000, { maxRetries: 0 });
  const signal = new AbortController().signal;
  await expect(provider.complete([], [], signal)).rejects.toMatchObject({
    code: "RESOURCE_EXHAUSTED", retryable: false, message: expect.stringContaining("HTTP 429"),
  });
  await expect(provider.complete([{ role: "user", content: "看图", image: { mediaType: "image/jpeg", data: "/9j/2Q==" } }], [], signal))
    .rejects.toMatchObject({ code: "UPSTREAM_UNAVAILABLE", message: expect.stringContaining("HTTP 503") });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("publishes complete public commentary immediately, once, while the response is still open", async () => {
  let feed!: ReadableStreamDefaultController<Uint8Array>;
  const http = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        feed = controller;
      },
    }),
  );
  const write = (event: unknown) =>
    feed.enqueue(
      new TextEncoder().encode("data: " + JSON.stringify(event) + "\n\n"),
    );
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(http));
  let signalProgress!: () => void;
  const ready = new Promise<void>((resolve) => {
    signalProgress = resolve;
  });
  const received: string[] = [];
  let complete = false;
  const result = new ChatGptResponses("test", "sample", 30000)
    .complete([], [], new AbortController().signal, (text) => {
      received.push(text);
      signalProgress();
    })
    .then((value) => {
      complete = true;
      return value;
    });

  const progress = {
    id: "msg-p",
    type: "message",
    role: "assistant",
    phase: "commentary",
    content: [
      { type: "reasoning_text", text: "private" },
      { type: "output_text", text: "正在核对时间范围。" },
    ],
  };
  const final = {
    id: "msg-f",
    type: "message",
    role: "assistant",
    phase: "final_answer",
    content: [{ type: "output_text", text: "确认是两秒。" }],
  };
  write({ type: "response.reasoning_summary_text.done", text: "private" });
  write({ type: "response.output_item.done", output_index: 0, item: progress });
  await ready;
  expect(complete).toBe(false);
  expect(received).toEqual(["正在核对时间范围。"]);
  write({ type: "response.output_item.done", output_index: 0, item: progress });
  write({ type: "response.output_item.done", output_index: 1, item: final });
  write({
    type: "response.completed",
    response: { output: [progress, final] },
  });
  feed.close();
  expect(await result).toMatchObject({
    content: "确认是两秒。",
    phase: "final_answer",
    toolCalls: [],
  });
  expect(received).toEqual(["正在核对时间范围。"]);
});

it("continues after a completed commentary-only response, preserving phase and opaque reasoning for the next request", async () => {
  const hidden = { type: "reasoning", encrypted_content: "fixture-private" };
  const progress = {
    type: "message",
    id: "step",
    role: "assistant",
    phase: "commentary",
    content: [{ type: "output_text", text: "我会核对这段素材。" }],
  };
  const final = {
    type: "message",
    id: "answer",
    role: "assistant",
    phase: "final_answer",
    content: [{ type: "output_text", text: "建议保留原声。" }],
  };
  const mock = vi
    .fn()
    .mockResolvedValueOnce(
      stream([
        {
          type: "response.completed",
          response: { output: [hidden, progress] },
        },
      ]),
    )
    .mockResolvedValueOnce(
      stream([{ type: "response.completed", response: { output: [final] } }]),
    );
  vi.stubGlobal("fetch", mock);
  const publicMessages: unknown[] = [];
  const outcome = await new PiPlannerLoop({
    projectId: "project",
    runId: "run",
    sessionId: "session",
    promptSignature: videoPlannerPromptSignature(),
    provider: new ChatGptResponses("test", "sample", 30000),
    callTool: async () => ({}),
    onEvent: (event) => {
      if (event.type === "agent.message") publicMessages.push(event.payload);
    },
  }).execute("检查素材");
  expect(mock).toHaveBeenCalledTimes(2);
  expect(JSON.parse(mock.mock.calls[1][1].body).input.slice(-2)).toEqual([
    hidden,
    progress,
  ]);
  expect(outcome).toEqual({ status: "settled", summary: "建议保留原声。" });
  expect(publicMessages).toEqual([{ text: "我会核对这段素材。" }]);
});

it("retries transient HTTP 429/503 responses and supports custom baseUrl", async () => {
  const final = {
    id: "retry-ok",
    type: "message",
    role: "assistant",
    phase: "final_answer",
    content: [{ type: "output_text", text: "重试后成功。" }],
  };
  const mock = vi
    .fn()
    .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
    .mockResolvedValueOnce(new Response("upstream unavailable", { status: 503 }))
    .mockResolvedValueOnce(stream([{ type: "response.completed", response: { output: [final] } }]));
  vi.stubGlobal("fetch", mock);
  const provider = new ChatGptResponses("test", "sample", 30000, {
    baseUrl: "https://custom-gateway.example/v1",
    maxRetries: 2,
    retryBaseMs: 1,
  });
  const res = await provider.complete([{ role: "user", content: "hello" }], [], AbortSignal.timeout(5000));
  expect(mock).toHaveBeenCalledTimes(3);
  expect(mock.mock.calls[0][0]).toBe("https://custom-gateway.example/v1/responses");
  expect(res.content).toBe("重试后成功。");
});

it("retries an interrupted upstream before tool dispatch and reports real Responses usage", async () => {
  const mock = vi.fn()
    .mockResolvedValueOnce(stream([{ type: "response.function_call_arguments.delta", delta: "{}" }]))
    .mockResolvedValueOnce(stream([{ type: "response.completed", response: {
      output: [{ type: "message", content: [{ type: "output_text", text: "完成" }] }],
      usage: { input_tokens: 100, output_tokens: 25, input_tokens_details: { cached_tokens: 45 } },
    } }]));
  vi.stubGlobal("fetch", mock);
  const provider = new ChatGptResponses("test", "fixture", 30000, { retryBaseMs: 1 });
  expect(await provider.complete([], [], new AbortController().signal)).toMatchObject({
    content: "完成", toolCalls: [], usage: { inputTokens: 100, outputTokens: 25, cachedInputTokens: 45 },
  });
  expect(mock).toHaveBeenCalledTimes(2);
});
