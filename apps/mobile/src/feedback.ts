import { terminal, type Decision, type Project, type Turn } from "@ave/contracts";
import type { Session } from "./controls.js";

type Target = Pick<Project, "id" | "version" | "revision" | "activeBranch">;

export async function submitFeedback(session: Pick<Session, "call">, p: Target, feedback: string,
  turn: Turn | null, saved?: Decision | null) {
  const ref = { project: p.id, version: p.version };
  if (saved?.choice !== "revise" || saved.project !== p.id || saved.revision !== p.revision ||
      saved.branch !== p.activeBranch || saved.feedback !== feedback) {
    await session.call("review.decide", { ...ref, choice: "revise", feedback });
  }
  // Saving the decision and delivering the instruction are separate acknowledgements.
  try {
    if (turn && turn.project === p.id && turn.branch === p.activeBranch && !terminal(turn.status)) {
      await session.call("chat.steer", { turn: turn.id, text: feedback });
    } else {
      await session.call("chat.ask", { ...ref, prompt: { text: feedback, mode: "edit" } });
    }
  } catch {
    throw new Error("修改意见已保存，尚未确认 AI 收到。请先查看对话，若未收到可重新发送。");
  }
}
