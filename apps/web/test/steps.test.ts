import { expect, it } from "vitest";
import type { ChatMessage } from "@ave/contracts";
import { chatRows, summary } from "../src/steps.js";

const step: ChatMessage = { id:"1", turn:"a", at:1, kind:"tool", tool:"bash", text:"bash", status:"running" };
it("groups only tool messages within each turn and preserves answers", () => {
  const answer: ChatMessage = {...step, id:"2", kind:"assistant", text:"正在处理"};
  const next = {...step, id:"3"};
  const other = {...step, id:"4", turn:"b"};
  expect(chatRows([step,answer,next,other])).toEqual([
    {id:"steps-a",steps:[step,next]}, answer, {id:"steps-b",steps:[other]},
  ]);
});
it("keeps errors visible in collapsed progress", () => {
  const error: ChatMessage = {...step, status:"failed"};
  expect(summary([error,step])).toContain("正在运行命令");
  expect(summary([error,step])).toContain("1 步失败");
  expect(summary([error])).not.toContain("已完成");
  expect(summary([{...step,status:"succeeded",elapsedMs:1200}])).toBe("已完成 1 个步骤 · 1.2 秒");
});
