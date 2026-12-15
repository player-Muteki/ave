import type { ProjectRow, JobStatus } from "@ave/contracts";
import type { HostRow } from "./fleet.js";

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

export const groups = ["待处理", "进行中", "最近项目"] as const;
type Group = typeof groups[number];
export type Filter = Group | "全部项目";
export type Item = { host: HostRow; project: ProjectRow; status: ReturnType<typeof overview> };
export type Row = { key: string } & ({ heading: Group } | Item | { more: HostRow });

export function projects(hosts: HostRow[], search: string, filter: Filter): Row[] {
  const query = search.trim().toLowerCase();
  const buckets: Record<Group, Item[]> = { 待处理: [], 进行中: [], 最近项目: [] };
  const more: Row[] = [];
  for (const host of hosts) {
    const matchHost = host.name.toLowerCase().includes(query);
    for (const project of host.library.rows) {
      if (!matchHost && !project.name.toLowerCase().includes(query)) continue;
      const status = overview(project);
      const group = status.value === "waiting" ? "待处理" :
        status.value === "running" || status.value === "queued" ? "进行中" : "最近项目";
      if (filter === "全部项目" || filter === group) buckets[group].push({ host, project, status });
    }
    if (host.library.moreRows) more.push({ key: host.key + "-more", more: host });
  }
  const rows: Row[] = [];
  for (const heading of groups) {
    if (!buckets[heading].length) continue;
    rows.push({ heading, key: heading });
    for (const item of buckets[heading].sort((a, b) => b.project.updatedAt - a.project.updatedAt)) {
      rows.push({ ...item, key: item.host.key + "/" + item.project.id });
    }
  }
  return rows.concat(more);
}
