import type { EditorEvent, PlanningRunSummary } from "@ave/contracts";
import { describe, expect, it } from "vitest";
import {
  ACTIVE_RUN_WINDOW,
  chronologicalConversation,
  confirmedSubmission,
  conversationTranscript,
  mergeRunEvents,
  type LocalAgentMessage,
} from "../src/conversation-feed.js";

function event(seq: number): EditorEvent {
  return {
    eventId: `event-${seq}`,
    seq: String(seq),
    projectId: "project",
    runId: "run",
    occurredAt: new Date(seq).toISOString(),
    protocolVersion: "1",
    type: "agent.message",
    payload: { text: String(seq) },
  };
}

describe("chat feed", () => {
  it("interleaves instructions and public updates by durable sequence and reconciles push, snapshot and final", () => {
    const run: PlanningRunSummary = {
      runId: "run", projectId: "project", kind: "planning", state: "running", createdAt: new Date(0).toISOString(),
      commentary: [{ eventId: "event-1", seq: "1", text: "1" }],
      instructions: [{ kind: "steer", text: "保留音轨", seq: "2" }],
    };
    const live = [
      event(30), event(1), { ...event(3), projectId: "other" }, { ...event(4), runId: "unrelated" },
      { ...event(5), type: "agent.turn" }, { ...event(6), payload: { phase: "reasoning", text: "private" } },
    ];
    const pending = { phase: "commentary" as const, answer: "正在处理你的请求…", isPlanningStatus: true };
    const { items, showReply } = conversationTranscript(run, live, pending);
    expect(items.map(item => item.kind === "instruction" ? item.instruction.text : item.message.text))
      .toEqual(["1", "保留音轨", "30"]);
    expect(showReply).toBe(false);
    const final = conversationTranscript(run, live, { phase: "final_answer", answer: "30", isPlanningStatus: false });
    expect(final.finalMessageId).toBe("event-30");
    expect(final.items).toHaveLength(2);
    expect(final.showReply).toBe(true);
    expect(conversationTranscript({ ...run, commentary: undefined }, [], pending).showReply).toBe(true);
  });

  it("bounds the active window and reconstructs complete ordered history from overlapping push and archive pages", () => {
    const all = Array.from({ length: 573 }, (_, index) => event(index + 1));
    let live: EditorEvent[] = [];
    for (const value of all)
      live = mergeRunEvents(live, [value], ACTIVE_RUN_WINDOW);
    expect(live).toEqual(all.slice(-200));
    expect(
      mergeRunEvents(live, all.slice(200, 400), ACTIVE_RUN_WINDOW),
    ).toEqual(live);
    let archived: EditorEvent[] = [];
    for (let start = 0; start < all.length; start += 200) {
      archived = mergeRunEvents(archived, all.slice(start, start + 200));
    }
    expect(mergeRunEvents(archived, live)).toEqual(all);
  });

  it("merges commands and requests chronologically and confirms a local submission only against its own chat and receipt", () => {
    const run: PlanningRunSummary = {
      projectId: "p",
      conversationId: "chat-1",
      runId: "r",
      requestId: "req",
      kind: "planning",
      state: "settled",
      createdAt: new Date(2000).toISOString(),
      prompt: "相同内容",
    };
    const local: LocalAgentMessage = {
      id: "req",
      projectId: "p",
      conversationId: "chat-1",
      createdAt: 1000,
      timestamp: "00:00:01",
      text: "相同内容",
      role: "user",
      submission: { state: "sending" },
    };
    expect(confirmedSubmission(local, [run])).toBe(true);
    expect(
      confirmedSubmission(local, [
        { ...run, conversationId: "chat-2" },
        { ...run, requestId: "other" },
      ]),
    ).toBe(false);
    const help = {
      ...local,
      id: "help",
      submission: undefined,
      createdAt: 3000,
    };
    expect(
      chronologicalConversation([help], [run]).map((item) => item.kind),
    ).toEqual(["request", "message"]);
  });
});
