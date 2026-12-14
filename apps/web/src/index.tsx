import { createRoot } from "react-dom/client";
import { useState } from "react";
import { ArrowLeft, ArrowUpFromLine, Check, Clapperboard, Film, FolderPlus,
  Import, MessageSquare, MonitorUp, Moon, PanelLeft, Redo2, Save, Scissors, Settings2, Sun, Undo2, X } from "lucide-react";
import { versionOf } from "@ave/client-sdk";
import { Rail } from "./rail.js";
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
    state, p, status, cut, monitor, openExport, outputFrame, nav, enter, back, send, pick, submit, run, dialog, setDialog, model, setModel,
    catalog, setCatalog, pane, setPane, light, setLight, progress, files, importFiles, toast, setToast, quitReason,
  } = useWorkbench();
  const [drag, setDrag] = useState(false);
  const [compact, setCompact] = useState(false);
  const editing = !!cut.session;
  const busy = cut.busy || !status.connected;
  const transfer = progress && <div className="banner transfer">
    <span className="truncate">{progress.name}</span>
    <progress aria-label="文件传输" value={progress.bytes} max={progress.total}/>
    <code>{formatBytes(progress.bytes)} / {formatBytes(progress.total)}</code>
    <IconButton label="取消传输" icon={X} onClick={() => run(() => window.ave.cancelTransfer())}/>
  </div>;
  const tasks = () => setDialog("tasks");
  const settings = () => setDialog("settings");
  const create = () => setDialog("new");
  const chat = p && <Chat key={p.activeBranch} p={p} state={state} model={model} setModel={setModel} inCut={editing}
    catalog={catalog} busy={busy} run={run} send={send} settings={settings}
    jump={editing ? undefined : n => { setPane("review"); monitor.current?.review(n); }}/>;
  return <main className={(editing ? "editing" : "reviewing") + (compact ? " compact" : "")}
    data-pane={pane} onDragOver={e => {
      e.preventDefault();
      if (!editing && !dialog && !files.busy && e.dataTransfer.types.includes("Files")) { e.dataTransfer.dropEffect = "copy"; setDrag(true); }
    }}
    onDragLeave={e => { if (!e.relatedTarget) setDrag(false); }}
    onDrop={e => {
      e.preventDefault(); setDrag(false);
      if (!editing && !dialog && !files.busy && e.dataTransfer.files.length) importFiles(true);
    }}>
    <header className="topbar">
      <div className="actions brand-group">
        <div className="brand" aria-label="AVE">
          <svg viewBox="0 0 32 24" aria-hidden="true" width="31" height="23">
            <path fill="currentColor" d="M1 21 11 3h5L6 21zm8 0 4.2-7.6 4.2 7.6zM19 3l3.6 6.9L26.4 3H32L22.5 20 16 8.3z"/>
          </svg>AVE
        </div>
        {!editing && <IconButton className="toggle-rail" icon={PanelLeft} label={compact ? "展开项目栏" : "收起项目栏"}
          onClick={() => setCompact(!compact)}/>}
        {p && <span className="breadcrumb truncate">{p.name}</span>}
        {p && <code className="version">v{p.version}</code>}
      </div>
      <div className="segment switch" role="group" aria-label="工作视图">
        <button aria-pressed={!editing} title="审片  Ctrl+1" disabled={busy || !cut.ready} onClick={editing ? back : () => setPane("review")}>
          <Clapperboard/>审片</button>
        <button aria-pressed={editing} title="FilmCraft 精剪  Ctrl+2" disabled={busy || !p} onClick={() => enter()}><Scissors/>精剪</button>
      </div>
      <div className="actions right top-actions">
        {editing ? <>
          <IconButton icon={MessageSquare} label="剪辑对话" aria-pressed={cut.drawer} onClick={() => cut.setDrawer(!cut.drawer)}/>
          <IconButton icon={Save} label="保存精剪" disabled={!cut.ready || busy} onClick={() => run(() => cut.save(false))}/>
          <IconButton icon={X} label="放弃精剪" disabled={busy} onClick={() => setDialog("discard")}/>
          <button className="primary" onClick={back} disabled={busy || !cut.ready}><ArrowLeft/>保存并返回</button>
        </> : <>
          <IconButton icon={Undo2} label="撤销" disabled={!p?.canUndo || busy} onClick={() => nav("undo")}/>
          <IconButton icon={Redo2} label="重做" disabled={!p?.canRedo || busy} onClick={() => nav("redo")}/>
          <i className="separator"/>
          <IconButton icon={light ? Moon : Sun} label={light ? "切换深色" : "切换浅色"} onClick={() => setLight(!light)}/>
          <IconButton icon={Settings2} label="设置" className="quick-settings" onClick={settings}/>
          <IconButton icon={MonitorUp} label="在原生 FilmCraft 中精剪" disabled={busy || !p} onClick={() => enter("native")}/>
          <button className="outline" disabled={busy || files.busy || !p} aria-label="导入" onClick={() => importFiles()}>
            <Import/><span>导入</span></button>
          <button className="primary" disabled={!p?.timeline.frames || busy} aria-label="导出" onClick={openExport}>
            <ArrowUpFromLine/><span>导出</span></button>
        </>}
      </div>
    </header>
    {(status.error || !status.connected || state.error) && <div className="banner" role="status">
      {status.error ?? state.error ?? "正在连接本机工作站…"}
      {state.error && <button onClick={() => library.refresh()}>重新同步</button>}
    </div>}
    {dialog !== "tasks" && transfer}
    {editing ? <div className={"stage" + (cut.drawer ? " drawer" : "")}>
      {cut.content}{cut.drawer && chat}
    </div> : <>
      <div className="pane-nav">
        <button aria-pressed={pane === "projects"} onClick={() => setPane("projects")}>项目</button>
        <button aria-pressed={pane === "chat"} onClick={() => setPane("chat")}>对话</button>
        <button aria-pressed={pane === "review"} onClick={() => setPane("review")}>监看</button>
        <button onClick={tasks} disabled={!p}>任务</button>
      </div>
      <div className="work">
        <Rail status={status} state={state} run={run} tasks={tasks} settings={settings} pick={pick}
          create={create} fork={() => setDialog("branch")}/>
        {p ? <>
          {chat}
          <Monitor ref={monitor} p={p} key={p.revision} state={state} busy={busy} run={run} tasks={tasks}
            importFiles={() => importFiles()} accept={() => run(() => window.ave.call("review.decide", { ...versionOf(p), choice: "accept" }))}
            revise={() => setDialog("revise")} cut={() => enter()}/>
        </> : <section className="welcome">
          {state.loaded && !state.selected && <>
            <Film size={34}/><h1>从一条时间线开始</h1>
            <p>新建项目，导入原片，再用对话或 FilmCraft 精剪。</p>
            <button className="primary" onClick={create}><FolderPlus/>新建项目</button>
          </>}
        </section>}
      </div>
    </>}
    {dialog && <Dialogs key={dialog} name={dialog} quitReason={quitReason} outputFrame={outputFrame} files={files} transfer={transfer}
      state={state} status={status} catalog={catalog} update={setCatalog}
      run={run} close={() => { setDialog(undefined); setToast(undefined); }} submit={submit} error={toast?.error ? toast.text : undefined}/>}
    {drag && <div className="drop-layer"><Import/>松开以导入素材</div>}
    {toast && !dialog && <div className={"toast" + (toast.error ? " error" : "")} role="status">
      {!toast.error && <Check/>}{toast.text}<IconButton icon={X} label="关闭消息" onClick={() => setToast(undefined)}/>
    </div>}
  </main>;
}

createRoot(document.getElementById("root")!).render(<App/>);
