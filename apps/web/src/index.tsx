import { SidebarDivider } from "./sidebar-divider.js";
import { DesktopAccount } from "./account.js";
import { Resources } from "./resources.js";
import { DesktopMore } from "./more-actions.js";
import { TaskPage } from "./tasks.js";
import { createRoot } from "react-dom/client";
import { useState, type ComponentType } from "react";
import { Import, Check, Flame, Library, Puzzle, PanelLeft, Film, FolderPlus,
  ListChecks, Monitor as MonitorIcon, X } from "lucide-react";
import { versionOf } from "@ave/client-sdk";
import { NewChat, Rail } from "./rail.js";
import { ReviewBrowser } from "./review.jsx";
import { Monitor } from "./monitor.js";
import { Chat } from "./chat.js";
import { Dialogs } from "./dialogs.js";
import { formatBytes, IconButton } from "./ui.js";
import { useWorkbench } from "./workbench.js";
import { library } from "./library.js";
import "./style.css";
import "./desk.css";
import "./monitor.css";
import "./modal.css";
import "./narrow.css";

function App() {
  const {
    state, p, status, monitor, openExport, outputFrame, send, submit, run, dialog, setDialog, model, setModel,
    catalog, setCatalog, pane, setPane, light, setLight, progress, files, importFiles, toast, setToast, quitReason,
  } = useWorkbench();
  const [page, setPage] = useState("");
  const [drag, setDrag] = useState(false);
  const MoreActions = (window.ave as typeof window.ave & { MoreActions?: ComponentType<{ remote(): void }> }).MoreActions ?? DesktopMore;
  const Account = (window.ave as typeof window.ave & { Account?: ComponentType<{
    preferences: { catalog: typeof catalog; update: typeof setCatalog; status: typeof status };
    page:string; setPage(page:string):void; light: boolean; setLight(value: boolean): void; signedIn: boolean;
    sign(value: boolean): void; remote(): void;
  }> }).Account ?? DesktopAccount;
  const [timeline, showTimeline] = useState(false);
  const [reviewVisit, resetReview] = useState(0);
  const [expanded, setExpanded] = useState(() => sessionStorage.getItem("ave.sidebar") !== "closed");
  function toggleSidebar(open: boolean) {
    setExpanded(open);
    sessionStorage.setItem("ave.sidebar", open ? "open" : "closed");
  }
  const busy = !status.connected;
  const transfer = progress && <div className="banner transfer">
    <span className="truncate">{progress.name}</span>
    <progress aria-label="文件传输" value={progress.bytes} max={progress.total}/>
    <code>{formatBytes(progress.bytes)} / {formatBytes(progress.total)}</code>
    <IconButton label="取消传输" icon={X} onClick={() => run(() => window.ave.cancelTransfer())}/>
  </div>;
  const tasks = () => setPane("tasks");
  const settings = () => setPage("账户");
  const create = () => setDialog("new");
  const chat = p && <Chat closeLast={()=>setPane("empty")} active={pane === "chat"} key={p.activeBranch} p={p} state={state} model={model} setModel={setModel}
    catalog={catalog} busy={busy} run={run} send={send} settings={settings} fork={() => setDialog("branch")}
    jump={n => { showTimeline(true); setPane("review"); requestAnimationFrame(() => monitor.current?.review(n)); }}/>;
  return <main className="reviewing"
    data-pane={pane} onDragOver={e => {
      e.preventDefault();
      if (!dialog && !files.busy && e.dataTransfer.types.includes("Files")) { e.dataTransfer.dropEffect = "copy"; setDrag(true); }
    }}
    onDragLeave={e => { if (!e.relatedTarget) setDrag(false); }}
    onDrop={e => {
      e.preventDefault(); setDrag(false);
      if (!dialog && !files.busy && e.dataTransfer.files.length) importFiles(true, !!document.querySelector(".media-shelf"));
    }}>
    {(status.error || !status.connected || state.error) && <div className="banner" role="status">
      {status.error ?? state.error ?? "正在连接本机工作站…"}
      {state.error && <button onClick={() => library.refresh()}>重新同步</button>}
    </div>}
    {transfer}
    <div className="workspace" data-expanded={expanded}>
      <IconButton className="sidebar-toggle" icon={PanelLeft} label={expanded ? "收起侧栏" : "展开侧栏"}
        aria-controls="sidebar" aria-expanded={expanded} onClick={() => toggleSidebar(!expanded)}/>
      {expanded && <button className="sidebar-scrim" tabIndex={-1} aria-label="关闭侧栏" onClick={() => toggleSidebar(false)}/>}
      <nav id="sidebar" className="pane-nav" aria-label="工作区"
        onKeyDown={e => {
          if (e.key === "Escape") {
            toggleSidebar(false);
            document.querySelector<HTMLButtonElement>(".sidebar-toggle")?.focus();
          }
        }}
        onClick={e => {
          const action = (e.target as Element).closest("button");
          if (action && !action.hasAttribute("data-stay") && matchMedia("(max-width: 935px)").matches) toggleSidebar(false);
        }}>
        <div className="brand">Ave</div>
          <NewChat run={run} open={() => setPane("chat")}/>
          <button title="监看" aria-pressed={pane === "review"} onClick={() => { showTimeline(false); resetReview(v => v + 1); setPane("review"); }}><MonitorIcon/><span>监看</span></button>
          <button title="任务" aria-pressed={pane === "tasks"} onClick={tasks}><ListChecks/><span>任务</span></button>
          <button title="热门素材" aria-pressed={pane==="热门素材"} onClick={()=>setPane("热门素材")}><Flame/><span>热门素材</span></button>
          <button title="资料库" aria-pressed={pane==="资料库"} onClick={()=>setPane("资料库")}><Library/><span>资料库</span></button>
          <button title="插件" aria-pressed={pane==="插件"} onClick={()=>setPane("插件")}><Puzzle/><span>插件</span></button>
          <MoreActions remote={() => setDialog("remote")}/>
          <Rail expandSidebar={()=>toggleSidebar(true)} state={state} run={run} open={() => setPane("chat")} create={create}/>
          <Account preferences={{ catalog, update: setCatalog, status }} remote={() => setDialog("remote")} page={page} setPage={setPage} light={light} setLight={setLight} signedIn={catalog?.subscription ?? false}
            sign={value => run(async () => setCatalog(value
              ? await window.ave.call("model.login", { method: "browser" })
              : await window.ave.call("model.logout", {})))}/>

      </nav>
      <SidebarDivider/>
      <div className="work">
        {(pane==="热门素材" || pane==="资料库" || pane==="插件") &&
          <Resources key={pane} page={pane} browse={()=>setPane("热门素材")}/>}
        {pane === "tasks" && <TaskPage state={state} files={files} run={run} back={() => setPane("chat")}/>}
        {p ? <>
          {pane==="empty" ? <section className="welcome">
            <NewChat run={run} open={()=>setPane("chat")}/>
            <button className="outline" onClick={()=>setPane("chat")}>重新打开对话</button>
          </section> : chat}
          {pane === "review" && !timeline && <ReviewBrowser key={reviewVisit} chat={() => setPane("chat")}
            model={model} timeline={() => showTimeline(true)} state={state}/>}
          {timeline && <Monitor openExport={openExport} ref={monitor} p={p} key={p.revision} state={state} busy={busy} run={run} tasks={tasks}
            importFiles={() => importFiles()} accept={() => run(() => window.ave.call("review.decide", { ...versionOf(p), choice: "accept" }))}
            revise={() => setDialog("revise")} back={() => showTimeline(false)}/>}
        </> : <section className="welcome">
          {state.loaded && !state.selected && <>
            <Film size={34}/><h1>从一条时间线开始</h1>
            <button className="primary" onClick={create}><FolderPlus/>新建项目</button>
          </>}
        </section>}
      </div>
    </div>
    {dialog && <Dialogs key={dialog} name={dialog} quitReason={quitReason} outputFrame={outputFrame}
      state={state} status={status} catalog={catalog} update={setCatalog}
      run={run} close={() => { setDialog(undefined); setToast(undefined); }} submit={submit} error={toast?.error ? toast.text : undefined}/>}
    {drag && <div className="drop-layer"><Import/>松开以导入素材</div>}
    {toast && !dialog && <div className={"toast" + (toast.error ? " error" : "")} role="status">
      {!toast.error && <Check/>}{toast.text}<IconButton icon={X} label="关闭消息" onClick={() => setToast(undefined)}/>
    </div>}
  </main>;
}

createRoot(document.getElementById("root")!).render(<App/>);
