import type { Project, ProjectRow } from "@ave/contracts";

export type Thread = { id: string; name: string; updated?: number };
type Row = ProjectRow & { threads?: Thread[]; standalone?: boolean };
const key = (id: string) => "ave.recent." + id;

function saved(id: string): Thread[] | undefined {
  try {
    const threads = JSON.parse(localStorage.getItem(key(id)) ?? "null");
    if (Array.isArray(threads)) return threads;
  } catch { /* Ignore invalid UI state. */ }
}

export function remember(project: Project, title?: string) {
  const previous = saved(project.id);
  if (title !== undefined && !previous) return;
  const threads = project.branches.map(b => {
    const old = previous?.find(t => t.id === b.id);
    const active = b.id === project.activeBranch;
    const name = active && !old?.updated ? title?.trim().split("\n")[0].slice(0, 60) : undefined;
    return { id: b.id, name: name || old?.name || (previous ? b.name : "新聊天"),
      updated: active && title ? Date.now() : old?.updated };
  });
  localStorage.setItem(key(project.id), JSON.stringify(threads));
}
export function sidebarRows(rows: Row[], active?: Project): Row[] {
  return rows.map(row => {
    const threads = saved(row.id);
    if (!threads) return row;
    return { ...row, standalone: true, threads: active?.id === row.id
      ? active.branches.map(b => threads.find(t => t.id === b.id) ?? b) : threads };
  });
}
