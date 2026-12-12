import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { editorFailure } from "@ave/contracts";
import { ChatGptResponses } from "../src/chatgpt-responses.js";
import { PiPlannerLoop } from "../src/planner-loop.js";
import { OpenAiCompatibleProvider, sha256Hex, videoPlannerPromptSignature } from "../src/index.js";

// An actual 2x2 red JPEG. Exercise both HTTP payload formats and ensure the
// encoded bytes never turn into tool text, event data or retained history.
const jpeg = "/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjI4LjEwMgD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAABgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAACAAIDASIAAhEAAxEA/9oADAMBAAIRAxEAPwCLAE1/f//Z";
const image = { mediaType: "image/jpeg", data: jpeg };
const time = (n: number) => ({ num: String(n), den: "1" });
const range = { start: time(0), duration: time(1) };
const args = { assetId: "asset", contentHash: "a".repeat(64), observation: { mode: "overview", streamUid: "v0" } } as const;
const manifest = {
  assetId: args.assetId, contentHash: args.contentHash, streamUid: "v0", mode: "overview",
  sourcePresentationIndexHash: "b".repeat(64), sourceRange: range,
  previewSha256: createHash("sha256").update(Buffer.from(jpeg, "base64")).digest("hex"),
  timeBase: time(1), columns: 1, rows: 1,
  frames: [{ frame: 0, tile: 1, pts: "0", sourceTime: time(0) }],
};
const calls = [
  { id: "sheet", name: "get_contact_sheet", args },
  { id: "snapshot", name: "get_project_snapshot", args: { projectId: "p" } },
];

afterEach(() => vi.unstubAllGlobals());
it.each(["completions", "responses"] as const)("delivers bound pixels once on %s", async (transport) => {
  const requests: RequestInit[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    requests.push(init);
    const turn = requests.length;
    const tools = turn === 1 ? calls : turn === 2 ? calls.slice(1).map(c => ({ ...c, id: "more" })) : [];
    if (transport === "completions") {
      return Response.json({ choices: [{ message: {
        role: "assistant", content: turn === 3 ? "done" : null,
        tool_calls: tools.map(t => ({ id: t.id, type: "function", function: { name: t.name, arguments: JSON.stringify(t.args) } })),
      } }] });
    }
    const output = turn === 3
      ? [{ type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "done" }] }]
      : tools.map(t => ({ type: "function_call", call_id: t.id, namespace: "ave", name: t.name, arguments: JSON.stringify(t.args) }));
    return new Response("data: " + JSON.stringify({ type: "response.completed", response: { output } }) + "\n\n");
  });
  const events: unknown[] = [];
  const authorize = vi.fn(async () => {});
  const result = await new PiPlannerLoop({
    projectId: "p", runId: "r", sessionId: "s", promptSignature: videoPlannerPromptSignature(),
    provider: transport === "responses"
      ? new ChatGptResponses("test", "vision", 5000)
      : new OpenAiCompatibleProvider({ baseUrl: "http://localhost/v1", model: "vision" }),
    authorizeObservations: authorize,
    callTool: async (call) => call.tool === "get_contact_sheet" ? { image, manifest } : {},
    onEvent: event => events.push(event),
  }).execute("观察画面");
  expect(result).toEqual({ status: "settled", summary: "done" });
  expect(authorize.mock.calls).toEqual([[[sha256Hex("sheet")]]]);
  expect(requests).toHaveLength(3);
  expect(requests[1].redirect).toBe("error");
  expect(String(requests[0].body)).not.toContain(jpeg);
  expect(String(requests[2].body)).not.toContain(jpeg);
  const body = JSON.parse(String(requests[1].body));
  const url = "data:image/jpeg;base64," + jpeg;
  if (transport === "responses") {
    expect(body.input.find((i: { call_id?: string; type: string }) => i.type === "function_call_output" && i.call_id === "sheet").output)
      .toEqual([{ type: "input_text", text: JSON.stringify(manifest) }, { type: "input_image", image_url: url, detail: "auto" }]);
  } else {
    expect(body.messages.slice(-3)).toEqual([
      { role: "tool", tool_call_id: "sheet", name: "get_contact_sheet", content: JSON.stringify(manifest) },
      { role: "tool", tool_call_id: "snapshot", name: "get_project_snapshot", content: "{}" },
      { role: "user", content: [{ type: "text", text: expect.stringContaining("sheet") }, { type: "image_url", image_url: { url } }] },
    ]);
  }
  expect(events).toContainEqual(expect.objectContaining({
    type: "agent.observation_delivered", causationId: sha256Hex("sheet"),
    payload: expect.objectContaining({ delivery: "images_attached", frames: manifest.frames, previewSha256: manifest.previewSha256 }),
  }));
  expect(JSON.stringify(events)).not.toContain(jpeg);
});

it("halts a revoked delivery before the next provider request", async () => {
  const complete = vi.fn(async () => ({ content: null, toolCalls: [
    { id: "sheet", name: "get_contact_sheet", argumentsJson: JSON.stringify(args) },
  ] }));
  const events: string[] = [];
  const result = await new PiPlannerLoop({
    projectId: "p", runId: "r", sessionId: "s", promptSignature: videoPlannerPromptSignature(),
    provider: { complete }, callTool: async call => call.tool === "get_contact_sheet" ? { image, manifest } : {},
    authorizeObservations: async () => editorFailure("PERMISSION_DENIED", "revoked"),
    onEvent: event => events.push(event.type),
  }).execute("观察");
  expect(result).toMatchObject({ status: "failed", error: { code: "PERMISSION_DENIED" } });
  expect(complete).toHaveBeenCalledTimes(1);
  expect(events).not.toContain("agent.observation_delivered");
});

it.each(["completions", "responses"] as const)("attaches an explicit user observation on the first %s request", async transport => {
  // A valid JPEG with three application segments exceeds the text-only request budget.
  const segment = Buffer.alloc(60_000);
  segment.writeUInt16BE(0xffef);
  segment.writeUInt16BE(segment.length - 2, 2);
  const source = Buffer.from(jpeg, "base64");
  const bytes = Buffer.concat([source.subarray(0, 2), segment, segment, segment, source.subarray(2)]);
  const largeImage = { ...image, data: bytes.toString("base64") };
  const largeManifest = { ...manifest, previewSha256: createHash("sha256").update(bytes).digest("hex") };
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => transport === "completions"
    ? Response.json({ choices: [{ message: { role: "assistant", content: "red" } }] })
    : new Response("data: " + JSON.stringify({ type: "response.completed", response: { output: [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "red" }] },
      ] } }) + "\n\n"));
  vi.stubGlobal("fetch", fetch);
  const events: Array<{ type: string; payload: unknown; causationId?: string }> = [];
  const toolIds: string[] = [];
  const authorize = vi.fn(async () => {});
  const result = await new PiPlannerLoop({
    projectId: "p", runId: "r", sessionId: "s", promptSignature: videoPlannerPromptSignature(),
    requestedObservation: args,
    provider: transport === "responses" ? new ChatGptResponses("test", "vision", 5000)
      : new OpenAiCompatibleProvider({ baseUrl: "http://localhost/v1", model: "vision" }),
    callTool: async call => {
      if (call.tool !== "get_contact_sheet") return {};
      toolIds.push(call.toolCallId);
      expect(call.args).toEqual(args);
      return { image: largeImage, manifest: largeManifest };
    },
    authorizeObservations: authorize, onEvent: event => events.push(event),
  }).execute("/看画面 画面什么颜色？");
  expect(result).toMatchObject({ status: "settled", summary: "red" });
  expect(toolIds).toHaveLength(1);
  expect(authorize.mock.calls).toEqual([[toolIds]]);
  expect(fetch).toHaveBeenCalledTimes(1);
  const init = fetch.mock.calls[0][1];
  const body = JSON.parse(String(init.body));
  const request = transport === "responses" ? body.input : body.messages;
  expect(init.redirect).toBe("error");
  expect(request.at(-1).role).toBe("user");
  const [text, picture] = request.at(-1).content;
  expect(text.text).toContain("画面什么颜色");
  expect(text.text).toContain(largeManifest.previewSha256);
  expect(text.text).not.toContain(largeImage.data);
  expect(picture).toMatchObject(transport === "responses"
    ? { type: "input_image", image_url: "data:image/jpeg;base64," + largeImage.data }
    : { type: "image_url", image_url: { url: "data:image/jpeg;base64," + largeImage.data } });
  expect(events).toContainEqual(expect.objectContaining({
    type: "agent.tool_execution_start", causationId: toolIds[0], payload: { tool: "get_contact_sheet", source: "user" },
  }));
  expect(events).toContainEqual(expect.objectContaining({
    type: "agent.observation_delivered", causationId: toolIds[0],
    payload: expect.objectContaining({ delivery: "images_attached", source: "user", frames: manifest.frames }),
  }));
  expect(JSON.stringify(events)).not.toContain(largeImage.data);
});

it.each(["no frames", "revoked grant"])("fails closed on explicit observations with %s", async reason => {
  const complete = vi.fn();
  const events: string[] = [];
  const result = await new PiPlannerLoop({
    projectId: "p", runId: "r", sessionId: "s", promptSignature: videoPlannerPromptSignature(),
    requestedObservation: args, provider: { complete },
    callTool: async call => call.tool !== "get_contact_sheet" ? {}
      : reason === "no frames" ? { delivery: "manifest_only", frames: [] } : { image, manifest },
    authorizeObservations: async () => editorFailure("PERMISSION_DENIED", "revoked"),
    onEvent: event => events.push(event.type),
  }).execute("/看画面");
  expect(result).toMatchObject({ status: "failed", error: { code: reason === "no frames" ? "CAPABILITY_UNAVAILABLE" : "PERMISSION_DENIED" } });
  expect(complete).not.toHaveBeenCalled();
  expect(events).not.toContain("agent.observation_delivered");
});

it.each(["completions", "responses"] as const)("does not retry or log a rejected image on %s", async transport => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ error: { message: "gateway echoed " + jpeg } }, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  const provider = transport === "responses" ? new ChatGptResponses("test", "vision", 5000)
    : new OpenAiCompatibleProvider({ baseUrl: "http://localhost/v1", model: "vision" });
  await expect(provider.complete([{
    role: "tool", tool_call_id: "sheet", name: "get_contact_sheet", content: JSON.stringify(manifest),
    image: { mediaType: "image/jpeg", data: jpeg },
  }], [], AbortSignal.timeout(5000))).rejects.toMatchObject({
    code: "UPSTREAM_UNAVAILABLE", message: expect.not.stringContaining(jpeg),
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][1].redirect).toBe("error");
});
