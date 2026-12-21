import { NativePixelweave } from "./native-pixelweave.jsx";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, PanelLeft, Monitor, SquarePen, ListChecks, Flame, Library, Puzzle, Smartphone, Folder, Film, MessageCircle, Pin, PinOff, FolderPlus } from "lucide-react";
import { IconButton } from "./ui.js";
import { nativeCall, nativeProjectRows, nativePreviewUrl } from "./native-data.js";
import { ManualCutCaptions } from "./cut/manual-captions.jsx";
import { NativeCreate } from "./native-create.jsx";
import { NativeCandidates } from "./native-candidates.jsx";
import { NativeChat } from "./native-chat.jsx";
import { NativeExport } from "./native-export.jsx";

import { DesktopAccount } from "./account.js";
import { Resources } from "./resources.js";
import { SidebarDivider } from "./sidebar-divider.js";
import "./review.css";
import "./studio.css";

const tabs = [["chat","对话"],["edit","监看"],["candidates","候选"],["pixelweave","精修"],["export","导出"]];
const resources = ["热门素材","资料库","插件"];

export function NativeBrowser({ status, syncKey: externalSync = 0 }) {
  const [expanded, expand] = useState(innerWidth > 935);
  const [page,setPage] = useState("");
  const [light,setLight] = useState(document.documentElement.dataset.theme === "light");
  const [catalog,setCatalog] = useState();
  const [activity,setActivity] = useState();
  const [folded,fold] = useState(false);
  const [threads,setThreads] = useState([]);
  const [thread,setThread] = useState("");
  const [creating,setCreating] = useState(false);
  const [pins,pin] = useState(() => (localStorage.getItem("ave.pins.v4") || "").split(",").filter(Boolean));
  const [rows, setRows] = useState(null);
  const [selected, setSelected] = useState("");
  const [project, setProject] = useState(null);
  const [tab, setTab] = useState("edit");
  const [localSync, setLocalSync] = useState(0);
  const [error, setError] = useState("");
  const pane = useRef(null);
  const syncKey = [externalSync,localSync,status.generation,status.connected].join("-");
  const bump = useCallback(() => setLocalSync(value => value + 1), []);
  const pause = () => pane.current?.querySelectorAll("video").forEach(video => video.pause());

  useEffect(() => {
    document.documentElement.dataset.theme = light ? "light" : "dark";
    localStorage.setItem("ave.theme",document.documentElement.dataset.theme);
  },[light]);
  const connected = status.connected;
  useEffect(() => {
    if (!connected) return;
    let live = true;
    nativeCall("model.catalog",{}).then(v=>{if(live)setCatalog(v)},()=>{});
    return ()=>{live=false};
  },[connected]);
  useEffect(() => {
    if (!connected || tab !== "tasks") return;
    let live=true;
    nativeCall("workstation.activity",{}).then(v=>{if(live)setActivity(v)},e=>{if(live)setError(e.message)});
    return ()=>{live=false};
  },[connected,tab,syncKey]);
  useEffect(() => {
    if (!connected) return;
    let live = true;
    nativeProjectRows().then(next => { if (live) { setRows(next); setError(""); } },
      cause => { if (live) setError(cause instanceof Error ? cause.message : "工程列表同步失败"); });
    return () => { live = false; };
  }, [syncKey,connected,status.generation]);
  useEffect(() => {
    let live = true;
    if (!selected) { setProject(null); return () => { live = false; }; }
    if (!connected) return;
    Promise.all([nativeCall("native.project.get",{project:selected}),nativeCall("native.candidate.list",{project:selected})]).then(([next,list]) => {
      if(live) setThreads(list.filter(v=>v.status==="open"));
      if (live) { setProject(next); setError(""); }
    }, cause => { if (live) setError(cause instanceof Error ? cause.message : "工程同步失败"); });
    return () => { live = false; };
  }, [selected, syncKey,connected,status.generation]);

  function open(id) {
    pause();
    setError("");
    if(id!==selected){setProject(null);setThread("");setThreads([])}
    fold(false);
    setSelected(id);
    choose(localStorage.getItem("ave.start")==="监看"?"edit":"chat");
    bump();
  }
  function choose(next) {
    pause();
    setTab(next);
    if(innerWidth<=935) expand(false);
  }
  useEffect(()=>{
    function shortcut(e){
      if(!(e.metaKey||e.ctrlKey)||document.querySelector("dialog[open]")||!project)return;
      if(e.key==="1"||e.key.toLowerCase()==="l"){
        e.preventDefault();
        choose(e.key==="1"?"edit":"chat");
      }
    }
    window.addEventListener("keydown",shortcut);
    return ()=>window.removeEventListener("keydown",shortcut);
  },[project]);
  async function newChat(){
    if(!project){choose("home");requestAnimationFrame(()=>pane.current?.querySelector(".native-create button")?.click());return}
    setCreating(true);
    try{
      const next=await nativeCall("native.candidate.create",{project:selected,version:project.version,name:"新对话 "+(threads.length+1)});
      if(current.current!==selected)return;
      fold(false);setThread(next.id);choose("chat");bump();
    }catch(e){setError(e.message)}finally{setCreating(false)}
  }
  const current=useRef(selected);
  current.current=selected;
  const create=<NativeCreate onCreated={created=>{open(created.id)}}/>;
  function row(r){
    const pinned=pins.includes(r.id);
    return <div className="project-group" key={r.id}>
      <div className="project-heading"><button className="project-name" aria-expanded={selected===r.id&&!folded} onClick={()=>selected===r.id&&tab==="chat"?fold(!folded):open(r.id)}>
        <Folder/><span className="truncate">{r.name}</span></button>
        <IconButton label={pinned?"取消置顶":"置顶"} icon={pinned?PinOff:Pin} onClick={()=>{
          const next=pinned?pins.filter(id=>id!==r.id):[r.id,...pins];pin(next);localStorage.setItem("ave.pins.v4",next.join(","));
        }}/></div>
      {selected===r.id && !folded && threads.map(t=><button key={t.id} className="conversation" aria-pressed={thread===t.id && tab==="chat"} onClick={()=>{setThread(t.id);choose("chat")}}><MessageCircle size={15}/><span className="truncate">{t.name}</span></button>)}
    </div>
  }
  const remote=()=>setPage("远程连接");
  return <div className="workspace" data-expanded={expanded} ref={pane}>
    <IconButton className="sidebar-toggle" icon={PanelLeft} label={expanded?"收起侧栏":"展开侧栏"} onClick={()=>expand(!expanded)}/>
    {expanded && <button className="sidebar-scrim" aria-label="关闭侧栏" onClick={()=>expand(false)}/>}
    <nav className="pane-nav" id="sidebar" aria-label="工作区" onKeyDown={e=>{if(e.key==="Escape")expand(false)}}>
      <div className="brand">Ave</div>
      <button disabled={creating||!connected} onClick={newChat} title="新对话"><SquarePen/><span>新对话</span></button>
      {[["edit","监看",Monitor],["tasks","任务",ListChecks],["热门素材","热门素材",Flame],["资料库","资料库",Library],["插件","插件",Puzzle],["remote","远程连接",Smartphone]].map(([id,label,Icon])=>
        <button key={id} title={label} aria-pressed={tab===id && (id!=="edit"||!!project)} onClick={()=>id==="remote"?remote():choose(id)}><Icon/><span>{label}</span></button>)}
      <div className="rail scroll">
        {!!pins.length && <><div className="section-title">置顶</div>{rows?.filter(r=>pins.includes(r.id)).map(row)}</>}
        <div className="section-title">项目<IconButton icon={FolderPlus} label="新建项目" onClick={()=>{choose("home");requestAnimationFrame(()=>pane.current?.querySelector(".native-create button")?.click())}}/></div>
        {rows?.filter(r=>!pins.includes(r.id)).map(row)}
        {!rows?.length && <small className="pin-hint">暂无项目</small>}
        {!!rows?.length && <><div className="section-title">最近</div>{rows.slice(0,5).map(r=><button key={r.id} className="conversation" onClick={()=>open(r.id)}><span className="truncate">{r.name}</span></button>)}</>}
      </div>
      <DesktopAccount preferences={{catalog,update:setCatalog,status}} remote={remote} page={page} setPage={setPage} light={light} setLight={setLight} signedIn={!!catalog?.subscription}
        sign={value=>nativeCall(value?"model.login":"model.logout",value?{method:"browser"}:{}).then(setCatalog,e=>setError(e.message))}/>
    </nav>
    <SidebarDivider/>
    <div className="work">
      {resources.includes(tab)?<Resources key={tab} page={tab} browse={()=>choose("热门素材")}/>:
      <section className="review-browser column" aria-label={project && tab!=="home"?"原生工程":"工作台"}>
        <header>{project && tab!=="home" && <IconButton icon={ArrowLeft} label="返回原生工程列表" onClick={()=>{choose("home");bump()}}/>}<strong className="truncate">{tab==="tasks"?"任务":project && tab!=="home"?project.name:"工作台"}</strong>
          {project && tab!=="home" && <nav className="studio-tabs">{tabs.map(([id,label])=><button key={id} aria-pressed={tab===id} onClick={()=>choose(id)}>{label}</button>)}</nav>}
          <small className="connection" data-live={connected}>{connected?"已连接":"连接中"}</small>
        </header>
        {connected && error && <div className="banner" role="alert">{error}<button onClick={bump}>重试</button></div>}
        {tab==="tasks"?<div className="scroll rv-library"><h2>工作站任务</h2>
          {activity && <p>运行中 {activity.jobs}　待审批 {activity.approvals}　对话 {activity.turns}　手机 {activity.phones}</p>}
          {project && <><h2>{project.name} · 导出与审批</h2><NativeExport key={selected} call={nativeCall} projectId={selected} syncKey={syncKey}/></>}
        </div>:!selected||tab==="home"?<section className="welcome"><Film size={34}/><h1>从一条时间线开始</h1>
          {connected && create}
          {rows?.length>0 && <div className="recent-projects scroll">{rows.slice(0,6).map(r=><button className="rv-project" key={r.id} onClick={()=>open(r.id)}><Folder/><span className="truncate">{r.name}</span><small>v{r.version}</small></button>)}</div>}
        </section>:project && <div key={selected} className="column studio-body">
          {tab==="pixelweave" && <NativePixelweave call={nativeCall} projectId={selected} syncKey={syncKey} onChanged={bump}/>}
          {tab==="edit" && <ManualCutCaptions call={nativeCall} projectId={selected} previewUrl={nativePreviewUrl} syncKey={syncKey}/>}
          {tab==="candidates" && <NativeCandidates call={nativeCall} projectId={selected} syncKey={syncKey} onChanged={bump}/>}
          {tab==="chat" && !threads.length && <div className="welcome"><MessageCircle size={32}/><h1>想怎么剪这段视频？</h1><button className="primary" disabled={creating||!connected} onClick={newChat}><SquarePen/>新对话</button></div>}
          {threads.length>0 && <div className="column chat-host" hidden={tab!=="chat"}><NativeChat connected={connected} rows={threads} call={nativeCall} projectId={selected} syncKey={syncKey} onChanged={bump} selected={thread} setSelected={setThread}/></div>}
          {tab==="export" && <NativeExport call={nativeCall} projectId={selected} syncKey={syncKey}/>}
        </div>}
      </section>}
    </div>
  </div>;
}
