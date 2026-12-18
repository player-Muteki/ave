import type { ChatMessage } from "@ave/contracts";

type Group = { id: string; steps: ChatMessage[] };
export type ChatRow = ChatMessage | Group;

export function chatRows(messages: ChatMessage[]) {
  const rows: ChatRow[] = [];
  const groups = new Map<string, Group>();
  for (const message of messages) {
    if (message.kind !== "tool") { rows.push(message); continue; }
    let group = groups.get(message.turn);
    if (!group) {
      group = { id: "steps-" + message.turn, steps: [] };
      groups.set(message.turn, group);
      rows.push(group);
    }
    group.steps.push(message);
  }
  return rows;
}

const names: Record<string, string> = {
  media_inspect: "分析素材", filmcraft_inspect: "检查时间线", filmcraft_run: "执行剪辑",
  vision_gen: "处理画面和声音", pixelweave: "检查画面细节",
  read: "读取文件", write: "写入文件", edit: "修改文件", bash: "运行命令",
};
export const title = (step: ChatMessage) => names[step.tool ?? ""] || step.tool || "工具调用";
export const failed = (step: ChatMessage) => step.status === "failed" || step.status === "rejected";
export function duration(ms: number) {
  if (ms < 1000) return ms + " 毫秒";
  return (ms / 1000).toFixed(1) + " 秒";
}
export function summary(steps: ChatMessage[]) {
  const active = steps.find(s => s.status === "running" || s.status === "queued" || s.status === "waiting");
  const errors = steps.filter(failed).length;
  const stopped = steps.filter(s => s.status === "cancelled").length;
  const done = steps.filter(s => s.status === "succeeded").length;
  const label = active ? (active.status === "running" ? "正在" : "等待") + title(active)
    : done === steps.length ? "已完成 " + done + " 个步骤" : "共 " + steps.length + " 个步骤";
  const total = steps.reduce((sum, s) => sum + (s.elapsedMs ?? 0), 0);
  return [label, active && "共 " + steps.length + " 步", errors && errors + " 步失败",
    stopped && stopped + " 步取消", !active && total > 0 && duration(total)].filter(Boolean).join(" · ");
}
