import { useEffect, useState } from "react";
import { ArrowLeft, Clapperboard, Inbox, Sparkles, Square } from "lucide-react";
import { terminal, type Job, type JobStatus, type Turn } from "@ave/contracts";
import { versionOf, type LibraryState } from "@ave/client-sdk";
import { TaskDetails, type FileActions } from "./dialogs.js";
import { clock, IconButton, StatusLabel, type Run } from "./ui.js";
import { sidebarRows } from "./recent.js";
import { library } from "./library.js";
import "./tasks.css";

type Timing = { startedAt?: number; duration?: number };
type Operation = Turn & Timing & { title?: string; step?: string };
type Feed = {
  projects: { id: string; name: string; branches: { id: string; name: string; version?: number }[] }[];
  jobs: (Job & Timing)[];
  turns: Operation[];
};
function group(status: JobStatus) {
  return status === "waiting" ? 1 : terminal(status) ? 2 : 0;
}
function Progress({ start, duration }: { start: number; duration: number }) {
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => tick(Date.now()), 350);
    return () => clearInterval(timer);
  }, []);
  const percent = Math.max(0, Math.min(99, Math.floor((now - start) * 100 / duration)));
  return <div className="task-progress"><progress aria-label="任务进度" value={percent} max={100}/>{percent}%</div>;
}

function useTasks(state: LibraryState) {
  const sample = (window.ave as typeof window.ave & { taskFeed?(): Feed }).taskFeed;
  const [entries, setEntries] = useState<Map<string, Feed>>(new Map());
  const [error, setError] = useState("");
  const { rows, project, conversation, jobs } = state;
  useEffect(() => {
    if (sample) return;
    let stopped = false;
    const pending = new Set(rows.map(row => row.id));
    let loading = false;
    async function refresh() {
      if (loading) return;
      loading = true;
      while (!stopped && pending.size) {
        const id = [...pending][0];
        pending.delete(id);
        try {
          const [p, list] = await Promise.all([
            window.ave.call("project.get", { project: id }), window.ave.call("job.list", { project: id }),
          ]);
          if (stopped) return;
          const turns: Operation[] = [];
          for (const branch of p.branches) {
            if (stopped) return;
            const page = await window.ave.call("chat.page", { project: id, branch: branch.id });
            if (!page.turn) continue;
            const turn = page.turn;
            const events = page.messages.filter(m => m.turn === turn.id);
            turns.push({ ...turn, title: events.find(m => m.kind === "user")?.text,
              step: events.findLast(m => m.kind === "tool")?.tool });
          }
          if (!stopped) setEntries(old => new Map(old).set(id, {
            projects: [{ id, name: p.name, branches: p.branches.map(b => ({ ...b, version: p.version })) }],
            jobs: list, turns,
          }));
        } catch (e) {
          if (!stopped) setError(e instanceof Error ? e.message : "读取任务失败");
        }
      }
      loading = false;
    }
    void refresh();
    const off = window.ave.onEvent(e => {
      if (e.kind === "devices") return;
      pending.add(e.project);
      void refresh();
    });
    return () => { stopped = true; off(); };
  }, [sample, rows.map(r => r.id).sort().join(",")]);
  if (sample) return { feed: sample(), error };
  const feed: Feed = { projects: [], jobs: [], turns: [] };
  for (const row of sidebarRows(rows, project)) {
    const current = row.id === project?.id;
    const entry = entries.get(row.id);
    const branches = current ? project.branches.map(b => ({ ...b, version: project.version })) :
      entry?.projects[0].branches ?? [];
    feed.projects.push({ id: row.id, name: row.threads?.[0]?.name ?? row.name, branches });
    feed.jobs.push(...(current ? jobs : entry?.jobs ?? []));
    feed.turns.push(...(entry?.turns ?? []).filter(t => !current || t.branch !== project.activeBranch));
  }
  if (conversation.turn && project) {
    const turn = conversation.turn;
    const events = conversation.messages.filter(m => m.turn === turn.id);
    feed.turns.push({ ...turn, title: events.find(m => m.kind === "user")?.text,
      step: events.findLast(m => m.kind === "tool")?.tool });
  }
  return { feed, error };
}

export function TaskPage({ state, run, files, back }: {
  state: LibraryState; run: Run; files: FileActions; back(): void;
}) {
  const [filter, choose] = useState("");
  const [tab, select] = useState(0);
  const { project } = state;
  const { feed, error } = useTasks(state);
  const rows = [...feed.turns, ...feed.jobs].filter(row => (!filter || row.project === filter) && feed.projects.some(p => p.id === row.project && p.branches.some(b => b.id === row.branch)))
    .sort((a,b) => group(a.status) - group(b.status) || b.createdAt - a.createdAt);
  const visible = rows.filter(r => !tab || group(r.status) === tab - 1);
  function open(row: Operation | Job) {
    run(async () => {
      const p = await window.ave.call("project.get", { project: row.project });
      library.adopt(p.activeBranch === row.branch ? p : await window.ave.call("branch.switch", {
        ...versionOf(p), branch: row.branch,
      }));
      back();
    });
  }
  return <section className="task-page column" aria-label="任务中心">
    <header>
      <h2>任务</h2>
      <select aria-label="筛选项目" value={filter} onChange={e => choose(e.target.value)}>
        <option value="">所有项目</option>
        {feed.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      <span className="grow"/>
      <IconButton icon={ArrowLeft} label="返回对话" onClick={back}/>
    </header>
    <nav aria-label="任务状态">
      {["全部", "进行中", "待审批", "已结束"].map((name, i) =>
        <button key={name} aria-pressed={tab === i} onClick={() => select(i)}>{name}
          <span>{i ? rows.filter(r => group(r.status) === i - 1).length : rows.length}</span>
        </button>)}
    </nav>
    <div className="task-list scroll">
      {visible.map(row => {
        const owner = feed.projects.find(p => p.id === row.project);
        const branch = owner?.branches.find(b => b.id === row.branch);
        const job = "input" in row ? row : undefined;
        const ai = "mode" in row ? row : undefined;
        const running = !terminal(row.status) && row.status !== "waiting";
        const title = job?.label ?? ai?.title ?? "AI 剪辑";
        const Icon = job ? Clapperboard : Sparkles;
        return <article className="task-row" key={row.id}>
          <div className="task-line">
            <Icon aria-hidden size={18}/>
            <button className="task-open" title={title} onClick={() => open(row)}>
              <span className="truncate">{title}</span>
            </button>
            <StatusLabel value={row.status}/>
            {running && <IconButton icon={Square} label="停止任务" onClick={() => run(async () => {
              if (job) await window.ave.call("job.cancel", { job: row.id });
              else await window.ave.call("chat.stop", { turn: row.id });
            })}/>}
          </div>
          <div className="task-meta"><span className="truncate">{owner?.name} / {branch?.name}</span>
            <time>{clock(row.createdAt)}</time></div>
          {running && <div className="task-step">{row.step ?? "处理中"}
            {row.duration && <Progress start={row.startedAt ?? row.createdAt} duration={row.duration}/>}
          </div>}
          {ai && !running && (ai.error || ai.status === "succeeded") && <p>{ai.error ?? ai.step}</p>}
          {job && !running && (job.status === "waiting" || job.error ||
            (job.result && (job.input.kind === "export" || job.result.document))) &&
            <TaskDetails job={job} version={branch?.version ?? project?.version ?? -1} files={files} run={run}/>}
        </article>;
      })}
      {!visible.length && <div className="task-empty"><Inbox size={24}/>暂无{["", "进行中的", "待审批的", "已结束的"][tab]}任务</div>}
      {error && <p className="error" role="alert">{error}</p>}
      {state.moreRows && <button onClick={() => run(() => library.more("rows"))}>加载更多项目</button>}
      {state.moreJobs && (!filter || filter === project?.id) && <button onClick={() => run(() => library.more("jobs"))}>加载较早的任务</button>}
    </div>
  </section>;
}
