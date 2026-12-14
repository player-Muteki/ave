import type { ProjectRow, JobStatus } from "@ave/contracts";

export function overview(row: ProjectRow) {
  const totals = row.activity.reduce((sum, branch) => ({
    waiting: sum.waiting + branch.waiting,
    running: sum.running + branch.running,
    queued: sum.queued + branch.queued,
  }), { waiting: 0, running: 0, queued: 0 });
  const has = (value: JobStatus) => row.activity.some(a => a.turn === value);
  const value: JobStatus | undefined = totals.waiting || has("waiting") ? "waiting"
    : totals.running || has("running") ? "running" : totals.queued || has("queued") ? "queued"
    : row.activity.find(a => a.branch === row.activeBranch)?.turn ?? undefined;
  const { waiting, running, queued } = totals;
  const detail = [waiting && waiting + " 项待审批", running && running + " 项运行中",
    queued && queued + " 项排队"].filter(Boolean).join(" · ");
  return { value, detail };
}
