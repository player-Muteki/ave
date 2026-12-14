import { Bell, BellOff, Folder, FolderOpen, GitBranch, GitFork, ListChecks, Plus, Settings2 } from "lucide-react";
import { activity, IconButton, StatusLabel, type Run } from "./ui.js";
import { versionOf, type LibraryState, type Status } from "@ave/client-sdk";
import { library } from "./library.js";

export function Rail({ state, status, run, pick, create, fork, tasks, settings }: {
  state: LibraryState; status: Status; run: Run; pick(id: string): void;
  create(): void; fork(): void; tasks(): void; settings(): void;
}) {
  const p = state.project;
  const branches = state.rows.flatMap(row => row.activity);
  const count = branches.reduce((s, b) => s + b.queued + b.running + b.waiting, 0);

  return <nav className="rail column" aria-label="项目与分支">
    <div className="pane-head"><h2>项目</h2><span className="grow"/><IconButton icon={Plus} label="新建项目" onClick={create}/></div>
    <div className="rail-list scroll">
      {state.rows.map(row => {
        const selected = p?.id === row.id;
        const Icon = selected ? FolderOpen : Folder;
        return <div className={"project-group" + (selected ? " selected" : "")} key={row.id}>
          <div className="project-line"><button className="project-name" title={row.name} aria-current={selected} onClick={() => pick(row.id)}>
            <Icon/><span className="truncate">{row.name}</span></button>
            {selected ? <IconButton icon={p.notify ? Bell : BellOff} label={p.notify ? "关闭项目通知" : "开启项目通知"}
              onClick={() => run(() => window.ave.call("project.notify", { ...versionOf(p), enabled: !p.notify }))}/>
              : <StatusLabel value={activity(row)}/>}
          </div>
          {selected && <div className="branches">
            {p.branches.map(branch => <button key={branch.id} aria-current={branch.id === p.activeBranch}
              onClick={() => branch.id !== p.activeBranch && run(() => window.ave.call("branch.switch", {
                ...versionOf(p), branch: branch.id,
              }))}>
              <GitBranch/><span className="truncate">{branch.name}</span><span className="grow"/>
              <StatusLabel value={activity(row, branch.id)}/>
            </button>)}
            <button className="subtle" onClick={fork}><GitFork/>新建分支</button>
          </div>}
        </div>;
      })}
      {!state.rows.length && state.loaded && <button onClick={create}><Plus/>新建第一个项目</button>}
      {state.moreRows && <button onClick={() => run(() => library.more("rows"))}>更多项目</button>}
    </div>
    <div className="rail-bottom">
      <button aria-label="后台任务" onClick={tasks} disabled={!p}><ListChecks/>后台任务<span className="grow"/>{count > 0 && <strong>{count}</strong>}</button>
      <button aria-label="工作站设置" aria-describedby="workstation-state" onClick={settings}><Settings2/>工作站设置<span className="grow"/>
        <span id="workstation-state" className={"status " + (status.connected ? "succeeded" : "waiting")}><i/>{status.connected ? "已连接" : "离线"}</span>
      </button>
    </div>
  </nav>;
}
