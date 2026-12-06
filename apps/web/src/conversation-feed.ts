import { planningCommentary, type EditorEvent, type PlanningRunSummary } from "@ave/contracts";

export interface LocalAgentMessage {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  timestamp: string;
  createdAt?: number;
  projectId?: string;
  conversationId?: string;
  submission?: {
    state: "sending" | "accepted" | "failed";
    runId?: string;
    error?: string;
  };
}

export class PlanningSubmissionError extends Error {}

export function appendLocalMessage(
  previous: LocalAgentMessage[],
  message: LocalAgentMessage,
) {
  const entries = previous.filter((item) => item.id !== message.id);
  const recent = entries.length - 60;
  // Sending/accepted rows stay until their own receipt is visible. Local text
  // and rejected attempts keep the existing capped history.
  const retained = entries.filter(
    (item, index) =>
      index >= recent ||
      item.submission?.state === "sending" ||
      item.submission?.state === "accepted",
  );
  return [...retained, message];
}

export function confirmedSubmission(
  message: LocalAgentMessage,
  runs: readonly PlanningRunSummary[],
) {
  return Boolean(
    message.submission &&
    runs.some(
      (run) =>
        message.projectId === run.projectId &&
        (message.conversationId ?? "legacy") ===
          (run.conversationId ?? "legacy") &&
        (run.requestId === message.id ||
          run.runId === message.submission?.runId),
    ),
  );
}

export function chronologicalConversation(
  messages: readonly LocalAgentMessage[],
  runs: readonly PlanningRunSummary[],
) {
  const entries = [
    ...messages.map((message) => ({
      kind: "message" as const,
      message,
      at: message.createdAt ?? (Date.parse(message.timestamp) || 0),
    })),
    ...runs.map((run) => ({
      kind: "request" as const,
      run,
      at: Date.parse(run.createdAt) || 0,
    })),
  ];
  return entries.sort((left, right) => left.at - right.at);
}

export const ACTIVE_RUN_WINDOW = 200;

function compareSeq(left: string, right: string) {
  // Contract sequences are unpadded unsigned decimals and may exceed Number precision.
  return left.length - right.length || (left < right ? -1 : left > right ? 1 : 0);
}

function runCommentary(run: PlanningRunSummary, liveEvents?: readonly EditorEvent[]) {
  const saved = run.commentary ?? [];
  if (!liveEvents?.length) return saved;
  const messages = new Map(saved.map(message => [message.eventId, message]));
  for (const event of liveEvents) {
    const payload = event.payload as { runId?: string } | null;
    if (event.projectId !== run.projectId || (event.runId ?? payload?.runId) !== run.runId) continue;
    const message = planningCommentary(event);
    if (message) messages.set(message.eventId, message);
  }
  return [...messages.values()].sort((a, b) => compareSeq(a.seq, b.seq));
}

export function conversationTranscript(
  run: PlanningRunSummary,
  liveEvents: readonly EditorEvent[] | undefined,
  reply: { answer: string; phase: "commentary" | "final_answer"; isPlanningStatus: boolean },
) {
  const updates = runCommentary(run, liveEvents);
  const items = [
    ...(run.instructions ?? []).map((instruction, index) => ({
      kind: "instruction" as const, instruction, index, seq: instruction.seq ?? "0",
    })),
    ...updates.map(message => ({ kind: "commentary" as const, message, seq: message.seq })),
  ];
  items.sort((a, b) => compareSeq(a.seq, b.seq));
  // Older providers sometimes repeated the last update verbatim in the final reply.
  const last = items.at(-1);
  const finalMessageId = reply.phase === "final_answer" && last?.kind === "commentary" &&
    last.message.text.trim() === reply.answer.trim() ? last.message.eventId : undefined;
  if (finalMessageId) items.pop();
  return { items, finalMessageId, showReply: !updates.length || !reply.isPlanningStatus };
}

export function mergeRunEvents(
  previous: EditorEvent[],
  incoming: readonly EditorEvent[],
  limit = Infinity,
): EditorEvent[] {
  if (!incoming.length) return previous;
  const last = previous.at(-1);
  // Ordered project pushes are the hot path. Replayed/out-of-order history arrives
  // through the slower merge, with the live array always bounded.
  if (
    incoming.length === 1 &&
    (!last || BigInt(incoming[0]!.seq) > BigInt(last.seq))
  ) {
    return [
      ...previous.slice(Math.max(0, previous.length + 1 - limit)),
      incoming[0]!,
    ];
  }
  const events = new Map(previous.map((event) => [event.eventId, event]));
  for (const event of incoming) events.set(event.eventId, event);
  if (events.size === previous.length) return previous;
  const ordered = [...events.values()].sort((a, b) => {
    const left = BigInt(a.seq);
    const right = BigInt(b.seq);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return ordered.slice(Math.max(0, ordered.length - limit));
}
