import { expect, it, vi } from "vitest";
import { submitFeedback } from "../src/feedback.js";

const project = { id: "p", version: 4, revision: "r", activeBranch: "b" };
const feedback = "[00:00:01:00 · 第 24 帧] 调亮";
const turn = { id: "t", project: "p", branch: "b", mode: "edit", createdAt: 0, status: "running" } as const;

it("saves frame feedback and steers only the active turn, otherwise starts an edit", async () => {
  const call = vi.fn().mockResolvedValue({});
  await submitFeedback({ call }, project, feedback, turn);
  expect(call.mock.calls).toEqual([
    ["review.decide", { project: "p", version: 4, choice: "revise", feedback }],
    ["chat.steer", { turn: "t", text: feedback }],
  ]);
  await submitFeedback({ call }, project, feedback, { ...turn, status: "succeeded" });
  expect(call).toHaveBeenLastCalledWith("chat.ask", { project: "p", version: 4, prompt: { text: feedback, mode: "edit" } });
});

it("keeps the save and delivery results distinct and retries without rewriting a saved decision", async () => {
  const call = vi.fn().mockRejectedValueOnce(new Error("保存失败")).mockResolvedValueOnce({})
    .mockRejectedValueOnce(new Error("断线")).mockResolvedValue({});
  await expect(submitFeedback({ call }, project, feedback, turn)).rejects.toThrow("保存失败");
  expect(call).toHaveBeenCalledTimes(1);
  await expect(submitFeedback({ call }, project, feedback, turn)).rejects.toThrow("修改意见已保存");
  await submitFeedback({ call }, project, feedback, null, {
    project: "p", revision: "r", branch: "b", at: 1, choice: "revise", feedback,
  });
  expect(call.mock.calls.map(([name]) => name)).toEqual(["review.decide","review.decide","chat.steer","chat.ask"]);
});
