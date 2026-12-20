import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, Captions, ChevronRight, MessageSquarePlus, ListChecks, FolderOpen, Paintbrush } from "lucide-react";
import { IconButton } from "./ui.js";
import { nativeCall, nativeProjectRows, nativePreviewUrl } from "./native-data.js";
import { ManualCutCaptions } from "./cut/manual-captions.jsx";
import { NativeCreate } from "./native-create.jsx";
import { NativeCandidates } from "./native-candidates.jsx";
import { NativeChat } from "./native-chat.jsx";
import { NativeExport } from "./native-export.jsx";
import { NativePixelweave } from "./native-pixelweave.jsx";

const tabs = [
  ["edit", "剪辑", Captions], ["candidates", "候选", ListChecks],
  ["pixelweave", "精修", Paintbrush], ["chat", "Pi", MessageSquarePlus], ["export", "导出", FolderOpen],
];

/** Native-only project browser. Legacy libraries are not consulted in this mode. */
export function NativeBrowser({ syncKey: externalSync = 0 }) {
  const [rows, setRows] = useState(null);
  const [selected, setSelected] = useState("");
  const [project, setProject] = useState(null);
  const [tab, setTab] = useState("edit");
  const [localSync, setLocalSync] = useState(0);
  const [error, setError] = useState("");
  const pane = useRef(null);
  const syncKey = externalSync + localSync;
  const bump = useCallback(() => setLocalSync(value => value + 1), []);
  const pause = () => pane.current?.querySelectorAll("video").forEach(video => video.pause());

  useEffect(() => {
    let live = true;
    nativeProjectRows().then(next => { if (live) { setRows(next); setError(""); } },
      cause => { if (live) setError(cause instanceof Error ? cause.message : "工程列表同步失败"); });
    return () => { live = false; };
  }, [syncKey]);
  useEffect(() => {
    let live = true;
    if (!selected) { setProject(null); return () => { live = false; }; }
    nativeCall("native.project.get", { project: selected }).then(next => {
      if (live) { setProject(next); setError(""); }
    }, cause => { if (live) setError(cause instanceof Error ? cause.message : "工程同步失败"); });
    return () => { live = false; };
  }, [selected, syncKey]);

  function open(id) {
    pause();
    setError("");
    setSelected(id);
    setTab("edit");
    bump();
  }
  function back() {
    pause();
    setSelected("");
    setProject(null);
    bump();
  }
  function choose(next) {
    pause();
    setTab(next);
  }

  if (selected) return <section className="review-browser column" aria-label="原生工程" ref={pane}>
    <header>
      <IconButton icon={ArrowLeft} label="返回原生工程列表" onClick={back}/>
      <span className="truncate">{project?.name ?? "原生工程"}</span>
      <small>{project ? `v${project.version}` : "同步中…"}</small>
    </header>
    <nav className="cut-tabs" aria-label="原生工程面板">{tabs.map(([id, label, Icon]) =>
      <button type="button" key={id} aria-pressed={tab === id} onClick={() => choose(id)}><Icon size={14}/>{label}</button>)}</nav>
    {error && <div className="banner" role="alert">{error}</div>}
    {tab === "edit" && <ManualCutCaptions call={nativeCall} projectId={selected}
      previewUrl={nativePreviewUrl} syncKey={syncKey}/>}
    {tab === "candidates" && <NativeCandidates call={nativeCall} projectId={selected}
      syncKey={syncKey} onChanged={bump}/>}
    {tab === "pixelweave" && <NativePixelweave call={nativeCall} projectId={selected}
      syncKey={syncKey} onChanged={bump}/>}
    {tab === "chat" && <NativeChat call={nativeCall} projectId={selected} syncKey={syncKey} onChanged={bump}/>}
    {tab === "export" && <NativeExport call={nativeCall} projectId={selected} syncKey={syncKey}/>}
  </section>;

  return <section className="review-browser column" aria-label="原生工程列表" ref={pane}>
    <header><span>原生 .ave 工程</span></header>
    {error && <div className="banner" role="alert">{error}</div>}
    <div className="scroll rv-library">
      <NativeCreate onCreated={created => {
        setRows(current => [created, ...(current ?? [])]);
        open(created.id);
      }}/>
      {!rows && !error && <p className="muted">正在读取本机工程…</p>}
      {rows?.length === 0 && <p className="muted">还没有原生工程。选择或拖入媒体即可创建；旧格式不会被打开或转换。</p>}
      {rows?.map(row => <button className="rv-project" key={row.id} onClick={() => open(row.id)}>
        <Captions/><span className="truncate">{row.name}</span><small>v{row.version}</small><ChevronRight/>
      </button>)}
    </div>
  </section>;
}
