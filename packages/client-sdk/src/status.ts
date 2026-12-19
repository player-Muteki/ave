import type { JobStatus } from "@ave/contracts/native";

export const statusText: Record<JobStatus, string> = {
  running: "运行中", waiting: "等待输入", queued: "排队中", succeeded: "已完成",
  failed: "失败", rejected: "已驳回", cancelled: "已停止",
};
