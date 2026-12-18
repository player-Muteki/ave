import { remember, sidebarRows } from "./recent.js";
import { useEffect, useState } from "react";
import { History, Pin, PinOff, ChevronDown, Ellipsis, FolderX, Settings, Trash2, Folder, FolderOpen, Plus, SlidersHorizontal, SquarePen } from "lucide-react";
import { CreateProject } from "./create-project.js";
import { IconButton, Modal, type Run } from "./ui.js";
import { versionOf, type LibraryState } from "@ave/client-sdk";
import type { Project, ProjectRow } from "@ave/contracts";
import { library } from "./library.js";

type Thread = { id: string; name: string; updated?: number };
type Row = ProjectRow & { threads?: Thread[]; standalone?: boolean };

type Options = { names?: Record<string, string>; folders: string[]; memory: string };
type ProjectActions = {
  createChat(id: string): Project | Promise<Project>;
  options(id: string): Options | Promise<Options>;
  save(id: string, name: string, options: Options): void | Promise<void>;
  removeChat?(project: string, branch: string): void | Promise<Project | void>;
  remove(id: string): void | Promise<void>;
};

const desktopActions: ProjectActions = {
  async createChat(project) {
    const p = await window.ave.call("project.get", { project });
    return window.ave.call("branch.fork", { ...versionOf(p), name: "新聊天", fresh: true });
  },
  async removeChat(project, branch) {
    const p = await window.ave.call("project.get", { project });
    if (p.branches.length === 1 && sidebarRows(library.get().rows).some(r => r.id === project && r.standalone))
      return desktopActions.remove(project);
    const next = await window.ave.call("branch.archive", { ...versionOf(p), branch });
    if (library.get().selected === project) library.adopt(next);
    remember(next, "");
    library.refresh();
    return next;
  },
  options: id => window.ave.getSources(id),
  async save(project, name, options) {
    const p = await window.ave.call("project.get", { project });
    if (name !== p.name) await window.ave.call("project.rename", { ...versionOf(p), name });
    await window.ave.setSources(project, options.folders, options.memory);
    library.refresh();
  },
  async remove(project) {
    const p = await window.ave.call("project.get", { project });
    await window.ave.call("project.archive", versionOf(p));
    if (library.get().selected === project) {
      const [next] = await window.ave.call("project.list", {});
      if (next) library.select(next.id);
      else {
        const blank = await window.ave.call("project.create", { name: "新聊天" });
        remember(blank);
        library.adopt(blank);
      }
    }
    library.refresh();
  },
};

function ProjectButtons({ row, start, actions, run }: { run: Run; row: Row; start(): void; actions: ProjectActions }) {
  const [dialog, show] = useState<"settings" | "delete" | "disconnect">();
  const menu = "project-options-" + row.id;
  const close = () => show(undefined);
  const [options, setOptions] = useState<Options>({ folders: [], memory: "default" });
  const [revision, reload] = useState(0);
  useEffect(() => {
    let active = true;
    run(async () => {
      const value = await actions.options(row.id);
      if (active) setOptions(value);
    });
    return () => { active = false; };
  }, [actions, row.id, revision, run]);
  return <>
    <IconButton data-stay label="项目菜单" icon={Ellipsis} popoverTarget={menu}
      onClick={e => {
        const rect = e.currentTarget.getBoundingClientRect();
        const panel = document.getElementById(menu)!;
        panel.style.left = Math.max(8, Math.min(rect.left, innerWidth - 210)) + "px";
        panel.style.top = (rect.bottom + 138 < innerHeight ? rect.bottom + 3 : rect.top - 137) + "px";
      }}/>
    <IconButton label="在项目中新建聊天" icon={SquarePen} onClick={start}/>
    <div id={menu} className="project-menu" popover="auto" onKeyDown={e => e.stopPropagation()}>
      <button data-stay popoverTarget={menu} popoverTargetAction="hide" onClick={() => show("settings")}><Settings/>项目设置</button>
      <hr/>
      <button data-stay popoverTarget={menu} popoverTargetAction="hide" disabled={!options.folders.length}
        onClick={() => show("disconnect")}><FolderX/>断开本地文件夹</button>
      <button data-stay popoverTarget={menu} popoverTargetAction="hide" className="danger"
        onClick={() => show("delete")}><Trash2/>删除项目</button>
    </div>
    {dialog && <div onClick={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}>
      {dialog === "settings" ? <CreateProject initial={{ name: row.name, ...options }} close={close} submit={async data => {
        await actions.save(row.id, String(data.get("name")).trim(), {
          folders: data.getAll("folder").map(String), memory: String(data.get("memory")),
        });
        reload(v => v + 1); close();
      }}/> : <Modal title={dialog === "delete" ? "删除项目" : "断开本地文件夹"} close={close}>
        <div className="form">
          <p>{dialog === "delete" ? "删除「" + row.name + "」及其中的所有对话？" : "断开「" + row.name + "」关联的本地文件夹？"}</p>
          <footer><button data-focus onClick={close}>取消</button>
            <button className="danger" onClick={() => {
              close();
              run(async () => {
                if (dialog === "delete") await actions.remove(row.id);
                else {
                  await actions.save(row.id, row.name, { ...options, folders: [] });
                  reload(v => v + 1);
                }
              });
            }}>{dialog === "delete" ? "删除" : "断开"}</button>
          </footer>
        </div>
      </Modal>}
    </div>}
  </>;
}

export function NewChat({ open, run }: { open(): void; run: Run }) {
  const [creating, setCreating] = useState(false);
  const preview = window.ave as typeof window.ave & { newChat?(): Project };
  return <button title="新聊天" disabled={creating} onClick={() => run(async () => {
    setCreating(true);
    try {
      const next = preview.newChat?.() ?? await window.ave.call("project.create", { name: "新聊天" });
      if (!preview.newChat) remember(next);
      library.adopt(next);
      open();
      requestAnimationFrame(() => window.dispatchEvent(new Event("ave:focus")));
    } finally { setCreating(false); }
  })}><SquarePen/><span>新聊天</span></button>;
}

export function Rail({ state, run, open, create, expandSidebar }: {
  expandSidebar(): void;
  state: LibraryState; run: Run; open(): void; create(): void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [folders, setFolders] = useState<Record<string, boolean>>({});
  const [filter, setFilter] = useState(false);
  const [query, setQuery] = useState("");
  const [loaded, setLoaded] = useState<Record<string, Thread[]>>({});
  const actions = (window.ave as typeof window.ave & { projectActions?: ProjectActions }).projectActions ?? desktopActions;
  const rows: Row[] = sidebarRows(state.rows, state.project);
  const p = state.project;
  const [pins, setPins] = useState<{project:string; thread:Thread}[]>(()=>{
    try {
      const saved = JSON.parse(localStorage.getItem("ave.pins") ?? "[]");
      return Array.isArray(saved) ? saved.filter(item=>item?.project && item?.thread?.id) : [];
    } catch { return []; }
  });
  const [showPins, expandPins] = useState(true);
  const pinned = pins.flatMap(pin=>{
    const row = rows.find(r=>r.id===pin.project);
    if (!row) return [];
    const threads = row.threads ?? (p?.id===row.id ? p.branches : loaded[row.id]);
    const thread = threads ? threads.find(t=>t.id===pin.thread.id) : pin.thread;
    return thread ? [{row,thread}] : [];
  });
  const recent = rows.filter(r => r.standalone)
    .flatMap(row => (row.threads ?? []).map(thread => ({ row, thread })))
    .sort((a, b) => (b.thread.updated ?? 0) - (a.thread.updated ?? 0));

  function select(row: Row, thread: Thread) {
    run(async () => {
      const project = p?.id === row.id ? p : await window.ave.call("project.get", { project: row.id });
      const next = project.activeBranch === thread.id ? project :
        await window.ave.call("branch.switch", { ...versionOf(project), branch: thread.id });
      library.adopt(next);
      open();
    });
  }
  function conversation(row: Row, thread: Thread) {
    const isPinned = pins.some(pin=>pin.project===row.id && pin.thread.id===thread.id);
    return <div className="conversation-row" key={thread.id}>
      <button className="conversation" title={thread.name}
        aria-current={p?.id === row.id && p.activeBranch === thread.id} onClick={() => select(row, thread)}>
        <span className="truncate">{thread.name}</span>
      </button>
      <IconButton icon={isPinned?PinOff:Pin} data-stay
        label={(isPinned?"取消置顶 ":"置顶 ")+thread.name} onClick={()=>{
          const next = isPinned ? pins.filter(pin=>pin.project!==row.id || pin.thread.id!==thread.id)
            : [...pins,{project:row.id,thread:{id:thread.id,name:thread.name}}];
          localStorage.setItem("ave.pins",JSON.stringify(next));
          setPins(next); expandPins(true);
        }}/>
      {actions.removeChat && <IconButton icon={Trash2} data-stay
        label={"删除对话 " + thread.name} onClick={() => run(async () => {
          const next = await actions.removeChat?.(row.id, thread.id);
          if (next) setLoaded(old => ({ ...old, [row.id]: next.branches }));
        })}/>}
    </div>;
  }
  function reveal(section:string) {
    if (section==="项目") setExpanded(true);
    if (section==="置顶") expandPins(true);
    expandSidebar();
    requestAnimationFrame(()=>document.getElementById("rail-"+section)?.scrollIntoView({block:"nearest"}));
  }
  return <>
    <div className="rail-icons">
      <IconButton data-stay label="置顶" icon={Pin} onClick={()=>reveal("置顶")}/>
      <IconButton data-stay label="项目" icon={Folder} onClick={()=>reveal("项目")}/>
      <IconButton data-stay label="最近" icon={History} onClick={()=>reveal("最近")}/>
    </div>
    <div className="rail scroll">
    <div className="section-title" id="rail-置顶">
      <button data-stay aria-expanded={showPins} onClick={()=>expandPins(!showPins)}>置顶<ChevronDown/></button>
    </div>
    {showPins && (pinned.length ? pinned.map(({row,thread})=>conversation(row,thread)) :
      <small className="pin-hint">悬停对话，点击图钉置顶</small>)}
    <div className="section-title" id="rail-项目">
      <button data-stay aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>项目<ChevronDown/></button>
      <IconButton icon={SlidersHorizontal} label="筛选项目" data-stay aria-pressed={filter}
        onClick={() => { setFilter(!filter); setExpanded(true); setQuery(""); }}/>
      <IconButton icon={Plus} label="新建项目" onClick={() => { setExpanded(true); setQuery(""); create(); }}/>
    </div>
    <div className="roll-list" hidden={!expanded} inert={!expanded}>
      {filter && <input type="search" autoFocus aria-label="搜索项目" placeholder="搜索项目" value={query}
        onChange={e => setQuery(e.target.value)}/>}
      {rows.filter(r => !r.standalone && r.name.toLowerCase().includes(query.trim().toLowerCase())).map(row => {
        const active = p?.id === row.id;
        const shown = folders[row.id] ?? (active || !!row.threads);
        const threads = active ? p.branches : row.threads ?? loaded[row.id] ?? [];
        const Icon = shown ? FolderOpen : Folder;
        return <div key={row.id} className="project-group">
          <div className="project-heading">
          <button data-stay className="project-name" aria-expanded={shown} title={row.name}
            onClick={() => {
              setFolders(old => ({ ...old, [row.id]: !shown }));
              if (!shown && !active && !row.threads) run(async () => {
                const project = await window.ave.call("project.get", { project: row.id });
                setLoaded(old => ({ ...old, [row.id]: project.branches }));
              });
            }}>
            <Icon/><span className="truncate">{row.name}</span>
          </button>
          <ProjectButtons row={row} actions={actions} run={run} start={() => run(async () => {
            library.adopt(await actions.createChat(row.id));
            setFolders(old => ({ ...old, [row.id]: true }));
            open();
            requestAnimationFrame(() => window.dispatchEvent(new Event("ave:focus")));
          })}/>
          </div>
          <div className="roll-list" hidden={!shown} inert={!shown}>
            {threads.map(thread => conversation(row, thread))}
          </div>
        </div>;
      })}
    </div>
    <div className="section-title" id="rail-最近">最近</div>
    {recent.filter(({thread})=>!pinned.some(item=>item.thread.id===thread.id)).map(({ row, thread }) => conversation(row, thread))}
    {state.moreRows && <button data-stay onClick={() => run(() => library.more("rows"))}>加载更多</button>}
  </div></>;
}
