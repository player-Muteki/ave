import { afterEach, expect, it, vi } from "vitest";
import { PiPlannerLoop } from "../src/planner-loop.js";
import { videoPlannerPromptSignature } from "../src/index.js";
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
