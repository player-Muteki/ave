import { TimelineMonitor } from "./monitor.jsx";
import { NativePixelweave } from "./native-pixelweave.jsx";
import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, PanelLeft, Monitor, ChevronRight, ListChecks, Flame, Library, Puzzle, Plus, Folder, Film, Inbox, Sparkles } from "lucide-react";
import {Settings} from "./dialogs.js";
import { IconButton, Modal, StatusLabel, clock } from "./ui.js";
import { nativeCall, nativeProjectRows, nativePreviewUrl } from "./native-data.js";
import { ManualCutCaptions } from "./cut/manual-captions.jsx";
import { NativeCandidates } from "./native-candidates.jsx";
import { NativeCreate } from "./native-create.jsx";
import {ReviewBrowser} from "./review.jsx";
import { Chat } from "./native-chat.jsx";
import { NativeExport } from "./native-export.jsx";

import { DesktopAccount } from "./account.js";
import { Resources } from "./resources.js";
import { SidebarDivider } from "./sidebar-divider.js";
import "./review.css";
import "./studio.css";

import { NewChat, Rail } from "./rail.jsx";
import { DesktopMore } from "./more-actions.jsx";
import { CreateProject } from "./create-project.jsx";
import "./tasks.css";

const settings = {size:[1920,1080],fps:[25,1],audioRate:48000};
const blank = JSON.stringify({format:"ave",schemaVersion:1,assets:[],fonts:[],
  sequence:{id:"sequence",...settings,tracks:[{id:"main-av",kind:"linked-av",clips:[]},{id:"captions",kind:"caption",cues:[]}]},constraints:[],annotations:[]});
const empty = {messages:[]};
const storageKey = "ave.desktop.v4.library";
function draft(name="新聊天",standalone=true,options={}) {
  const id=crypto.randomUUID();
  return {id,name,standalone,options,draft:true,threads:[{id,name:"主线"}]};
}
function read() {
  try { const saved=JSON.parse(localStorage.getItem(storageKey)); if(saved) return saved; } catch {}
  const row=draft();
  return {[row.id]:row};
}
async function candidates(project) {
  return (await nativeCall("native.candidate.list",{project})).filter(c=>c.status==="open");
}
export function NativeBrowser({status,syncKey,pane,setPane}) {
  const [expanded,expand]=useState(innerWidth>935);
  const [light,setLight]=useState(document.documentElement.dataset.theme==="light");
  const [page,setPage]=useState("");
  const [catalog,setCatalog]=useState();
  const [model,setModel]=useState("");
  const [dialog,show]=useState("");
  const [meta,save]=useState(read);
  const [projects,setProjects]=useState([]);
  const [selected,setSelected]=useState(localStorage.getItem("ave.desktop.current"));
  const [thread,setThread]=useState("");
  const [history,setHistory]=useState({});
  const [attachments,attach]=useState({});
  const [error,warn]=useState("");
  const [busy,lock]=useState(false);
  const [refresh,bump]=useState(0);
  const [review,view]=useState("");
  const [tool,setTool]=useState("");
  const connected=status.connected;
  const run=useCallback(async action=>{try{await action()}catch(e){warn(e.message)}},[]);
  const sync=()=>bump(n=>n+1);
  useEffect(()=>{localStorage.setItem(storageKey,JSON.stringify(meta))},[meta]);
  useEffect(()=>{
    document.documentElement.dataset.theme=light?"light":"dark";
    localStorage.setItem("ave.theme",document.documentElement.dataset.theme);
  },[light]);
  useEffect(()=>{
    if(!connected)return;
    let live=true;
    nativeCall("model.catalog",{}).then(c=>{if(live)setCatalog(c)},()=>{});
    return ()=>{live=false};
  },[connected,status.generation]);
  useEffect(()=>{
    if(!connected)return;
    let live=true;
    run(async()=>{
      const rows=await nativeProjectRows();
      const next=await Promise.all(rows.map(async row=>{
        const threads=await candidates(row.id);
        const snapshot=JSON.parse(await nativeCall("native.project.snapshot",{project:row.id,revision:row.revision.id}));
        const assets=snapshot.assets.filter(a=>a.videoTimeBase).map(a=>{
          const clip=snapshot.sequence.tracks.flatMap(t=>t.clips??[]).find(c=>c.assetId===a.id);
          const duration=clip?(Number(clip.sourcePts[1])-Number(clip.sourcePts[0]))*a.videoTimeBase[0]/a.videoTimeBase[1]:0;
          return {id:a.id,name:a.name??a.id,tick:a.videoTimeBase[0]/a.videoTimeBase[1],sha256:a.sha256,reference:{asset:a.id,revision:row.revision.id},
            url:"ave://studio/source/"+row.id+"/"+row.revision.id+"/"+encodeURIComponent(a.id),
            info:{video:true,audio:!!a.audioRate,duration}};
        });
        const {size,fps,tracks}=snapshot.sequence;
        const layers=tracks.map(t=>({...t,linked:t.kind==="linked-av",kind:t.kind==="linked-av"?"video":t.kind,
          clips:(t.clips??[]).map(c=>({...c,original:c,start:Number(c.frames[0]),end:Number(c.frames[1]),enabled:c.enabled!==false,speed:1}))}));
        const frames=layers.reduce((n,t)=>t.clips.reduce((m,c)=>Math.max(m,c.end),n),0);
        const timeline={width:size[0],height:size[1],fps:{num:fps[0],den:fps[1]},tracks:layers,frames};
        return {...row,timeline,cursor:{frame:0,selection:[]},changes:[],assets,threads:threads.length?threads:[{id:row.id,name:"主线"}]};
      }));
      if(live)setProjects(next);
    });
    return ()=>{live=false};
  },[connected,status.generation,syncKey,refresh]);
  const rows=[...Object.values(meta).filter(m=>m.draft),...projects.map(r=>{
    const m=meta[r.id];
    return {...m,...r,assets:(r.assets??[]).map((a,i)=>({...a,name:m?.names?.[a.id]??m?.assets?.[i]?.name??a.id}))};
  })].filter(r=>!r.hidden);
  const row=rows.find(r=>r.id===selected)??rows[0];
  const candidate=row?.threads.find(c=>c.id===thread)??row?.threads[0];
  const id=row?.id, key=candidate?.id;
  const p=row && {...row,branches:row.threads,activeBranch:key,assets:row.assets??[],addMedia,sendReview};
  const state={rows:rows.map(r=>r.standalone?{...r,threads:r.threads.map((c,i)=>i?c:{...c,name:r.title||"新聊天"})}:r),project:p,conversation:history[key]??empty};
  useEffect(()=>{
    if(!connected||!candidate?.version)return;
    let live=true;
    run(async()=>{
      const data=await nativeCall("native.chat.page",{project:id,candidate:key});
      if(live)setHistory(prev=>({...prev,[key]:data}));
    });
    return ()=>{live=false};
  },[id,key,connected,status.generation,syncKey,refresh,candidate?.version]);
  function choose(next){
    document.querySelectorAll("video").forEach(v=>v.pause());
    setPane(next);setTool("");view("");
    if(innerWidth<=935)expand(false);
  }
  function open(project,branch){
    localStorage.setItem("ave.desktop.current",project);
    setSelected(project);setThread(branch);choose("chat");
  }
  function create(r){
    save(prev=>({...prev,[r.id]:r}));
    open(r.id,r.id);show("");
  }
  async function createProject(data){
    const name=String(data.get("name")).trim();
    const next=await nativeCall("native.project.create",{name,snapshot:blank});
    update(next.id,{options:{folders:data.getAll("folder"),memory:data.get("memory")}});
    setProjects(prev=>[{...next,threads:[{id:next.id,name:"主线"}]},...prev.filter(r=>r.id!==next.id)]);
    open(next.id,next.id);show("");sync();
  }
  function update(project,data){
    save(prev=>({...prev,[project]:{...prev[project],...data}}));
  }
  async function materialize(source,media){
    if(!source.draft)return source;
    const next=media??await nativeCall("native.project.create",{name:source.name,snapshot:blank});
    const {draft:unused,threads,id:old,...rest}=source;
    save(prev=>{
      const result={...prev,[next.id]:{...rest,id:next.id}};
      delete result[old];return result;
    });
    setProjects(prev=>[{...next,threads:[{id:next.id,name:"主线"}]},...prev.filter(r=>r.id!==next.id)]);
    if(old===id)open(next.id,next.id);
    return next;
  }
  async function fork(project,name){
    const source=rows.find(r=>r.id===project);
    const target=await materialize(source);
    if(!source.threads[0].version)await nativeCall("native.candidate.create",{project:target.id,version:target.version,name:"主线"});
    const current=await nativeCall("native.project.get",{project:target.id});
    const next=await nativeCall("native.candidate.create",{project:target.id,version:current.version,name:name||"新聊天"});
    open(target.id,next.id);sync();show("");
  }
  const actions={
    options:project=>({folders:[],memory:"default",...meta[project]?.options}),
    save:async(project,name,options)=>{
      const r=rows.find(r=>r.id===project);
      if(!r.draft&&r.name!==name)await nativeCall("native.project.rename",{project,version:r.version,name});
      update(project,{name,options});sync();
    },
    remove:async project=>{
      const r=rows.find(r=>r.id===project);
      if(!r.draft)await nativeCall("native.project.archive",{project,version:r.version});
      save(prev=>{const next={...prev};delete next[project];return next});
      setProjects(prev=>prev.filter(r=>r.id!==project));
      if(project===id)create(draft());
      sync();
    },
    createChat:project=>fork(project),
    removeChat:async(project,branch)=>{
      if(branch===project)throw new Error("主线属于项目，无法单独删除")
      await nativeCall("native.candidate.discard",{project,candidate:branch});sync();
    }
  };
  const files=attachments[key]??[];
  function changeFiles(list,k=key){attach(prev=>({...prev,[k]:list}))}
  async function add(dropped=false){
    if(!p||busy)return;
    const picked=await window.ave.chooseAttachments(dropped);
    changeFiles([...files,...picked]);
  }
  function removeFiles(list){
    const removed=files.filter(f=>!list.includes(f));
    void window.ave.releaseAttachments(removed.map(f=>f.token));
    changeFiles(list);
  }
  async function importFiles(source,list){
    const pending=list.filter(f=>!f.uploaded);
    if(!pending.length)return materialize(source);
    const media=await window.ave.chatMedia(source.draft?{name:source.name,...settings}:null,pending.map(f=>f.token));
    const target=await materialize(source,media.project);
    if(media.project)update(target.id,{assets:pending.map(({token,name})=>({id:token,name}))});
    if(!media.assets)return target;
    const assets=media.assets.map(a=>({...a,id:"media-"+crypto.randomUUID()}));
    const result=await nativeCall("native.project.attach",{project:target.id,version:target.version,requestId:crypto.randomUUID(),assets});
    update(target.id,{names:{...source.names,...Object.fromEntries(assets.map((a,i)=>[a.id,pending[i].name]))}});
    sync();
    return {...result,uploads:assets};
  }
  async function addMedia(source){
    const picked=await window.ave.chooseAttachments(false);
    if(!picked.length)return;
    try{await importFiles(source,picked);sync()}
    finally{await window.ave.releaseAttachments(picked.map(f=>f.token))}
  }
  async function sendReview(project,target,text,model){
    const current=await nativeCall("native.project.get",{project});
    const existing=(await candidates(project)).find(c=>c.id===target);
    const c=existing??await nativeCall("native.candidate.create",{project,version:current.version,name:target==="new"?"新聊天":"主线"});
    const turn=await nativeCall("native.chat.ask",{project,candidate:c.id,version:c.version,prompt:{text,mode:"edit",...(model?{model}:{})}});
    open(project,c.id);sync();return turn;
  }
  async function send(prompt){
    lock(true);
    let target=row,c=candidate,applied=false;
    try{
      target=await importFiles(row,files);
      applied=true;
      if(!c.version)c=await nativeCall("native.candidate.create",{project:target.id,version:target.version,name:"主线"});
      const operations=(candidate.version?target.uploads??[]:[]).map(asset=>({op:"asset.bind",assetId:asset.id,sha256:asset.sha256}));
      if(operations.length){
        await nativeCall("native.candidate.edit",{project:target.id,candidate:c.id,requestId:crypto.randomUUID(),expectedVersion:c.version,operations});
        applied=true;
        c=(await candidates(target.id)).find(item=>item.id===c.id)??c;
      }
      await nativeCall("native.chat.ask",{project:target.id,candidate:c.id,version:c.version,prompt});
      if(row.standalone&&!row.title)update(target.id,{title:prompt.text.split("\n")[0].slice(0,60)});
      removeFiles([]);changeFiles([],c.id);
    }catch(e){
      const next=c.version?c.id:target.id;
      if(next!==key){
        sessionStorage.setItem("ave.draft."+next,sessionStorage.getItem("ave.draft."+key)||"");
        changeFiles([]);
      }
      changeFiles(applied?files.map(f=>({...f,uploaded:true})):files,next);
      throw e;
    }finally{setThread(c.id);lock(false);sync()}
  }
  async function morePage(){
    const current=state.conversation;
    const data=await nativeCall("native.chat.page",{project:id,candidate:key,before:current.messages[0].id});
    setHistory(prev=>({...prev,[key]:{...current,more:data.more,messages:[...data.messages,...current.messages]}}));
  }
  useEffect(()=>{
    function shortcut(e){
      if(!(e.metaKey||e.ctrlKey)||document.querySelector("dialog[open]"))return;
      if(pane==="review"&&review&&e.shiftKey&&/^Digit[123]$/.test(e.code)){
        e.preventDefault();setTool({Digit1:"时间线",Digit2:"候选",Digit3:"精修"}[e.code]);return;
      }
      if(e.shiftKey&&e.key.toLowerCase()==="n"){e.preventDefault();show("media")}
      if(e.key==="1"||e.key.toLowerCase()==="l"){e.preventDefault();choose(e.key==="1"?"review":"chat")}
    }
    window.addEventListener("keydown",shortcut);
    return ()=>window.removeEventListener("keydown",shortcut);
  },[pane,review]);
  const remote=()=>show("remote");
  const reviewRow=rows.find(r=>r.id===review);
  function watch(project){choose("review");view(project);setTool("monitor")}
  return <>
  <div className="workspace" data-expanded={expanded} onDragOver={e=>e.preventDefault()} onDrop={e=>{
    e.preventDefault();if(!dialog&&e.dataTransfer.files.length)run(()=>add(true));
  }}>
    <IconButton className="sidebar-toggle" icon={PanelLeft} label={expanded?"收起侧栏":"展开侧栏"} aria-controls="sidebar" aria-expanded={expanded} onClick={()=>expand(!expanded)}/>
    {expanded&&<button className="sidebar-scrim" tabIndex={-1} aria-label="关闭侧栏" onClick={()=>expand(false)}/>}
    <nav id="sidebar" className="pane-nav" aria-label="工作区" onKeyDown={e=>{if(e.key==="Escape")expand(false)}}>
      <div className="brand">Ave</div>
      <NewChat run={run} open={()=>create(draft())}/>
      {[["review","监看",Monitor],["tasks","任务",ListChecks],["热门素材","热门素材",Flame],["资料库","资料库",Library],["插件","插件",Puzzle]].map(([name,label,Icon])=>
        <button key={name} title={label} aria-pressed={pane===name} onClick={()=>choose(name)}><Icon/><span>{label}</span></button>)}
      <DesktopMore remote={remote} project={candidate?.version?p:undefined}/>
      <Rail state={state} actions={actions} open={open} create={()=>show("new")} run={run} expandSidebar={()=>expand(true)}/>
      <DesktopAccount preferences={{catalog,update:setCatalog,status}} remote={remote} page={page} setPage={setPage} light={light} setLight={setLight} signedIn={!!catalog?.subscription}
        sign={value=>nativeCall(value?"model.login":"model.logout",value?{method:"browser"}:{}).then(setCatalog,e=>warn(e.message))}/>
    </nav>
    <SidebarDivider/>
    <div className="work">
      {["热门素材","资料库","插件"].includes(pane)&&<Resources key={pane} page={pane} browse={()=>choose("热门素材")}/>}
      {pane==="empty"&&<section className="welcome"><NewChat run={run} open={()=>create(draft())}/><button className="outline" onClick={()=>choose("chat")}>重新打开对话</button></section>}
      {p&&(pane==="chat"||pane==="review")&&<Chat key={key} p={p} state={state} active={pane==="chat"} run={run} busy={busy||!connected}
        settings={()=>setPage("账户")} closeLast={()=>choose("empty")} fork={()=>show("fork")} catalog={catalog} model={model} setModel={setModel}
        select={setThread} morePage={morePage} send={send} files={files} changeFiles={removeFiles} add={()=>run(()=>add())} watch={()=>watch(id)}/>}
      {pane==="review"&&!tool&&<ReviewBrowser onProject={view} state={state} model={model} timeline={watch} addMedia={addMedia} sendReview={sendReview}/>}
      {pane==="review"&&tool==="monitor"&&reviewRow?.timeline&&<TimelineMonitor key={reviewRow.revision.id}
        p={reviewRow} run={run} back={()=>choose("review")} importFiles={()=>run(()=>addMedia(reviewRow))}
        revise={()=>open(review,reviewRow.threads[0].id)} accept={()=>setTool("候选")}
        tasks={()=>choose("tasks")} openExport={()=>setTool("导出")}/>}
      {pane==="review"&&tool&&tool!=="monitor"&&<section className="review-browser column" aria-label="监看">
        <header><IconButton icon={ArrowLeft} label="返回上一级" onClick={()=>setTool("monitor")}/>
          {["时间线","候选","精修","导出"].map(name=><button key={name} className="rv-timeline" onClick={()=>setTool(name)}>{name}</button>)}
        </header>
        <div className="column studio-body native-workbench">
          {tool==="时间线"&&<ManualCutCaptions call={nativeCall} projectId={review} previewUrl={nativePreviewUrl} syncKey={syncKey}/>}
          {tool==="候选"&&<NativeCandidates call={nativeCall} projectId={review} syncKey={syncKey} onChanged={sync}/>}
          {tool==="精修"&&<NativePixelweave call={nativeCall} projectId={review} syncKey={syncKey} onChanged={sync}/>}
          {tool==="导出"&&<NativeExport call={nativeCall} projectId={review} syncKey={syncKey}/>}
        </div>
      </section>}
      {pane==="tasks"&&<Tasks projects={rows} back={()=>choose("chat")} open={open} run={run} syncKey={syncKey}/>}
    </div>
  </div>
  {dialog==="remote"&&<Modal title="远程" close={()=>show("")}><Settings remote status={status} catalog={catalog} update={setCatalog} run={run}/></Modal>}
  {dialog==="media"&&<NativeCreate close={()=>show("")} onCreated={r=>{open(r.id,r.id);sync()}}/>}
  {dialog==="new"&&<CreateProject close={()=>show("")} submit={createProject}/>}
  {dialog==="fork"&&<Modal title="新建剪辑分支" close={()=>show("")}><form className="form" onSubmit={e=>{e.preventDefault();const name=e.currentTarget.elements.namedItem("name").value.trim();if(name)run(()=>fork(id,name))}}>
    <label>分支名称<input data-focus name="name" required maxLength={180}/></label><p>从当前工程和会话节点分叉，保留原分支。</p><footer><button className="primary">创建分支</button></footer>
  </form></Modal>}
  {error&&<button className="toast error" role="alert" onClick={()=>warn("")}>{error}</button>}
  </>;
}

function Tasks({projects,back,open,run,syncKey}){
  const [filter,choose]=useState("");
  const [tab,select]=useState(0);
  const [turns,setTurns]=useState([]);
  const targets=projects.flatMap(p=>p.threads.filter(c=>c.version).map(c=>({project:p.id,candidate:c.id})));
  const query=JSON.stringify(targets);
  useEffect(()=>{
    let active=true;
    run(async()=>{
      const pages=await Promise.all(JSON.parse(query).map(async ref=>{
        const {turn}=await nativeCall("native.chat.page",ref);
        return turn&&{...turn,...ref};
      }));
      if(active)setTurns(pages.filter(Boolean));
    });
    return ()=>{active=false};
  },[query,syncKey,run]);
  const group=status=>status==="waiting"?1:["queued","running"].includes(status)?0:2;
  const rows=turns.filter(t=>!filter||t.project===filter);
  const visible=rows.filter(t=>!tab||group(t.status)===tab-1);
  return <section className="task-page column" aria-label="任务中心">
    <header>
      <h2>任务</h2>
      <select aria-label="筛选项目" value={filter} onChange={e => choose(e.target.value)}>
        <option value="">所有项目</option>
        {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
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

        const owner=projects.find(p=>p.id===row.project);
        const branch=owner?.threads.find(t=>t.id===row.candidate);
        const title=row.title||"AI 剪辑";
        const running=group(row.status)===0;
        return <article className="task-row" key={row.id}>
          <div className="task-line">
            <Sparkles aria-hidden size={18}/>
            <button className="task-open" title={title} onClick={() => open(row.project,row.candidate)}>
              <span className="truncate">{title}</span>
            </button>
            <StatusLabel value={row.status}/>
          </div>
          <div className="task-meta"><span className="truncate">{owner?.name} / {branch?.name}</span><time>{clock(row.createdAt)}</time></div>
          {running&&<div className="task-step">{row.step??"处理中"}</div>}
        </article>;
      })}
      {!visible.length && <div className="task-empty"><Inbox size={24}/>暂无{["", "进行中的", "待审批的", "已结束的"][tab]}任务</div>}
    </div>
  </section>;
}
