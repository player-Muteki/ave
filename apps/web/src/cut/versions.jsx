import {useEffect,useRef,useState,useSyncExternalStore} from "react";
import {ChevronDown,Ellipsis} from "lucide-react";
import {Modal} from "../ui.js";
import {library} from "../library.js";
import {cutSession} from "./cut-session.js";
import {compositor} from "./sequence.js";
import {ExportDialog} from "./collaboration.jsx";
import "./versions.css";

// Local preview adapter. Only immutable snapshots are shared across conversations.
const projects=new Map();
const keyOf=clip=>clip.id ?? clip.url;
const listeners=new Set();
let revision=0;
const subscribe=fn=>{listeners.add(fn);return ()=>listeners.delete(fn)};
function publish(){revision++;listeners.forEach(fn=>fn())}
function catalog(id){
  if(!projects.has(id))projects.set(id,new Map());
  return projects.get(id);
}
function connect(project,clip,session){
  const files=catalog(project.id);
  const key=keyOf(clip);
  if(!files.has(key))files.set(key,{clip,nodes:[{id:1,title:"原片",doc:session.read().history[0]}],heads:new Map()});
  const file=files.get(key);
  if(!file.heads.has(project.active)){
    const original=session.read().history[0];
    file.heads.set(project.active,{node:file.nodes[0],base:original,drafts:new Map()});
  }
  return {file,head:file.heads.get(project.active)};
}
export function VersionBadge({clip}){
  useSyncExternalStore(subscribe,()=>revision);
  const p=library.get().project;
  const head=projects.get(p?.id)?.get(keyOf(clip))?.heads.get(p?.activeBranch);
  return <>V{head?.node.id??1}</>;
}
function Frame({node}){
  const ref=useRef(null);
  useEffect(()=>{
    const canvas=ref.current, doc=node.doc;
    const draw=()=>render.paint(doc,doc.parts[0][0],false,true);
    const render=compositor(canvas,draw);
    draw();
    return ()=>render.dispose();
  },[node]);
  return <canvas width="480" height="270" ref={ref}/>;
}
export function VersionTools({project,clip,duration,seek,pausePreview,openClip}){
  const session=cutSession(project.active,clip,duration);
  const state=useSyncExternalStore(session.subscribe,session.read);
  useSyncExternalStore(subscribe,()=>revision);
  const {file,head}=connect(project,clip,session);
  const current=session.current(),dirty=current!==head.base;
  const [panel,set]=useState("");
  const [node,pick]=useState(head.node),[name,rename]=useState("");
  const [compare,toggle]=useState(false),[more,options]=useState(false);
  const [error,warn]=useState("");
  const menu=useRef(null);
  const [quick,showQuick]=useState(false);
  useEffect(()=>{if(clip.historyOpen)menu.current.showPopover()},[]);
  const close=()=>{set("");warn("");toggle(false);options(false)};
  function open(mode){
    menu.current.hidePopover();pausePreview();warn("");rename(mode==="save"?current.label:node.title);set(mode);
  }
  function save(e){
    e.preventDefault();
    if(!dirty||!name.trim())return;
    if(session.draft||state.candidate)return warn("请先确认或取消正在预览的修改。");
    const next={id:file.nodes.length+1,title:name.trim(),parent:head.node.id,doc:current,
      created:new Date().toLocaleString(),branch:project.threads.find(t=>t.id===project.active)?.name};
    file.nodes.push(next);head.drafts.delete(head.node.id);
    head.node=next;head.base=current;publish();close();
  }
  function useVersion(event){
    if(session.draft||state.candidate)return warn("请先确认或取消正在预览的修改。");
    switchTo(session,head);
    seek(0);menu.current.hidePopover();close();
  }
  function switchTo(target,position){
    position.drafts.set(position.node.id,target.read());
    position.node=node;position.base=node.doc;
    const restored=position.drafts.get(node.id);
    target.previewed=true;
    target.set(restored??{history:[node.doc],cursor:0,candidate:null,compare:false});
    publish();
  }
  return <>
    <button className="v-current" aria-label="快速切换版本" title={dirty?"有未暂存的修改":"版本记录"} popoverTarget="version-quick">
      V{head.node.id}{dirty&&<i/>}<ChevronDown/>
    </button>
    <div id="version-quick" className="version-menu" ref={menu} popover="auto" onToggle={e=>{
      const el=e.currentTarget;pick(head.node);toggle(false);options(false);showQuick(el.matches(":popover-open"));if(!el.matches(":popover-open"))return;
      const box=el.previousElementSibling.getBoundingClientRect();
      el.style.left=Math.max(4,box.right-el.offsetWidth)+"px";el.style.top=box.bottom+6+"px";
    }}>
      <small>版本历史 · 仅本次运行</small>
      {dirty&&<div className="v-draft">未暂存 · {current.label}</div>}
      {quick&&[...file.nodes].reverse().map(v=><div key={v.id} className="v-step" data-base={v===head.node}>
        <button aria-pressed={v===node} onClick={()=>{pausePreview();pick(v);toggle(false);options(false)}}>
          <Frame node={v}/><span className="truncate">V{v.id} · {v.title}
          <small>{v.parent?"↳ V"+v.parent+" · "+v.created:"原始素材"}</small></span>{v===head.node&&"✓"}
        </button>
        {v===node&&<div className="v-details">
          <Frame node={node}/>
          {compare&&<><small>当前画面</small><Frame node={{doc:current}}/></>}
          <div className="actions"><button disabled={node===head.node} onClick={useVersion}>{node===head.node?"当前版本":"使用此版本"}</button>
          <button aria-label="版本操作" onClick={()=>options(!more)}><Ellipsis/></button></div>
          {more&&<><button onClick={()=>open("rename")}>重命名</button><button onClick={()=>toggle(!compare)}>{compare?"结束对比":"对比当前版本"}</button><button onClick={()=>open("export")}>导出视频</button></>}
          {error&&<p role="alert">{error}</p>}
        </div>}
      </div>)}
    </div>
    <button className="v-save" disabled={!dirty} onClick={()=>open("save")}>暂存</button>
    {panel==="rename"&&<Modal title="重命名版本" close={close}><form className="form" onSubmit={e=>{
      e.preventDefault();if(name.trim()){node.title=name.trim();publish();close()}
    }}><input aria-label="版本名称" data-focus value={name} maxLength={60} onChange={e=>rename(e.target.value)}/><button className="primary">保存</button></form></Modal>}
    {panel==="save"&&<Modal title="暂存为新版本" close={close}><form className="form" onSubmit={save}>
      <label>版本名称<input data-focus value={name} maxLength={60} onChange={e=>rename(e.target.value)}/></label>
      <p>基于 {clip.name} · V{head.node.id}，仅本次运行有效。</p>
      {error&&<p role="alert">{error}</p>}
      <footer><button type="button" onClick={close}>取消</button><button className="primary" disabled={!name.trim()}>暂存</button></footer>
    </form></Modal>}
    {panel==="export"&&<ExportDialog clip={clip} base={node.doc} range={[0,node.doc.duration]} stamp={t=>t.toFixed(2)+"s"} close={close}/>}
  </>;
}
