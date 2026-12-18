import {useEffect,useRef,useState,useSyncExternalStore} from "react";
import {ChevronDown,Ellipsis} from "lucide-react";
import {Modal} from "../ui.js";
import {library} from "../library.js";
import {cutSession} from "./cut-session.js";
import {compositor} from "./sequence.js";
import {ExportDialog} from "./collaboration.jsx";
import "./versions.css";

// Badges mirror the connected panel without creating a second version store.
const badges=new Map(), listeners=new Set();
const subscribe=fn=>{listeners.add(fn);return ()=>listeners.delete(fn)};
function badgeKey(branch,clip){return JSON.stringify([branch,clip.id??clip.url])}
export function VersionBadge({clip}){
  const key=badgeKey(library.get().project?.activeBranch,clip);
  const value=useSyncExternalStore(subscribe,()=>badges.get(key));
  return <>{value??"版本"}</>;
}
function Frame({node}){
  const ref=useRef(null);
  useEffect(()=>{
    const canvas=ref.current, doc=node.doc;
    const draw=()=>render.paint(doc,doc.parts[0][0],false,true);
    const render=compositor(canvas,draw);
    draw();
    return ()=>render.dispose();
  },[node.doc]);
  return <canvas width="480" height="270" ref={ref}/>;
}
export function VersionTools({project,clip,duration,seek,pausePreview,openClip}){
  const session=cutSession(project.active,clip,duration);
  const state=useSyncExternalStore(session.subscribe,session.read);
  const current=session.current(),dirty=!state.versions.includes(current);
  const remote=!!clip.reference && !!window.ave.capture;
  const blocked=state.saving||state.loading;
  const [panel,set]=useState("");
  const [chosen,pick]=useState(null),[name,rename]=useState("");
  const drafts=session.parked??=new Map();
  const nodes=state.versions.map((doc,i)=>({
    doc,id:doc.number??state.versions.length-i,parent:doc.parentNumber,created:doc.created,
    title:(doc.node&&localStorage.getItem("ave.alias."+doc.node))||doc.label
  }));
  const active=nodes.find(v=>v.doc===current||v.doc.node&&v.doc.node===current.node)??nodes.at(-1);
  const node=nodes.find(v=>v.doc===chosen)??active;
  useEffect(()=>{
    if(blocked)return;
    badges.set(badgeKey(project.active,clip),"V"+active.id);
    listeners.forEach(fn=>fn());
  },[active.id,project.active,clip,blocked]);
  const [compare,toggle]=useState(false),[more,options]=useState(false);
  const [error,warn]=useState("");
  const menu=useRef(null);
  const [quick,showQuick]=useState(false);
  useEffect(()=>{if(clip.historyOpen)menu.current.showPopover()},[]);
  const close=()=>{set("");warn("");toggle(false);options(false)};
  function open(mode){
    menu.current.hidePopover();pausePreview();warn("");rename(mode==="save"?current.label:node.title);set(mode);
  }
  async function save(e){
    e.preventDefault();
    if(!dirty||!name.trim()||blocked)return;
    if(session.draft||state.candidate)return warn("请先确认或取消正在预览的修改。");
    if(remote){
      if(!await session.persist?.(current,name.trim()))return warn(session.read().warning||"暂存未完成");
    }else{
      current.label=name.trim();
      session.checkpoint();
    }
    close();
  }
  async function useVersion(){
    if(session.draft||state.candidate)return warn("请先确认或取消正在预览的修改。");
    if(remote&&!await session.checkout?.(node.doc))return warn(session.read().warning||"切换失败");
    drafts.set(active.doc,{history:state.history,cursor:state.cursor});
    session.previewed=true;
    session.set(drafts.get(node.doc)??{history:[node.doc],cursor:0});
    session.changed?.();
    seek(0);menu.current?.hidePopover();close();
  }
  return <>
    <button className="v-current" aria-label="快速切换版本" title={dirty?"有未暂存的修改":"版本记录"} popoverTarget="version-quick">
      {state.loading?"…":"V"+active.id}{dirty&&<i/>}<ChevronDown/>
    </button>
    <div id="version-quick" className="version-menu" ref={menu} popover="auto" onToggle={e=>{
      const el=e.currentTarget;pick(null);toggle(false);options(false);showQuick(el.matches(":popover-open"));if(!el.matches(":popover-open"))return;
      const box=el.previousElementSibling.getBoundingClientRect();
      el.style.left=Math.max(4,box.right-el.offsetWidth)+"px";el.style.top=box.bottom+6+"px";
    }}>
      <small>版本历史 · {remote?"项目版本":"仅本次运行"}</small>
      {dirty&&<div className="v-draft">未暂存 · {current.label}</div>}
      {quick&&nodes.map(v=><div key={v.id} className="v-step" data-base={v===active}>
        <button aria-pressed={v===node} onClick={()=>{pausePreview();pick(v.doc);toggle(false);options(false)}}>
          <Frame node={v}/><span className="truncate">V{v.id} · {v.title}
          <small>{v.parent?"↳ V"+v.parent+" · "+v.created:v.doc===state.versions.at(-1)?"原始素材":"已暂存"}</small></span>{v===active&&"✓"}
        </button>
        {v===node&&<div className="v-details">
          <Frame node={node}/>
          {compare&&<><small>当前画面</small><Frame node={{doc:current}}/></>}
          <div className="actions"><button disabled={blocked||node===active} onClick={useVersion}>{node===active?"当前版本":"使用此版本"}</button>
          <button aria-label="版本操作" onClick={()=>options(!more)}><Ellipsis/></button></div>
          {more&&<><button onClick={()=>open("rename")}>重命名</button><button onClick={()=>toggle(!compare)}>{compare?"结束对比":"对比当前版本"}</button><button onClick={()=>open("export")}>导出视频</button></>}
          {error&&<p role="alert">{error}</p>}
        </div>}
      </div>)}
    </div>
    <button className="v-save" disabled={blocked||!dirty} onClick={()=>open("save")}>{state.saving?"处理中…":"暂存"}</button>
    {state.warning&&!panel&&<button className="sync-error" role="alert" onClick={()=>session.set({warning:""})}>{state.warning} ×</button>}
    {panel==="rename"&&<Modal title="重命名版本（本机显示）" close={close}><form className="form" onSubmit={e=>{
      e.preventDefault();if(name.trim()){if(node.doc.node)localStorage.setItem("ave.alias."+node.doc.node,name.trim());else node.doc.label=name.trim();close()}
    }}><input aria-label="版本名称" data-focus value={name} maxLength={60} onChange={e=>rename(e.target.value)}/><button className="primary">保存</button></form></Modal>}
    {panel==="save"&&<Modal title="暂存为新版本" close={close}><form className="form" onSubmit={save}>
      <label>版本名称<input data-focus value={name} maxLength={60} onChange={e=>rename(e.target.value)}/></label>
      <p>基于 {clip.name} · V{active.id}{remote?"，保存到项目。":"，仅本次运行有效。"}</p>
      {error&&<p role="alert">{error}</p>}
      <footer><button type="button" onClick={close}>取消</button><button className="primary" disabled={blocked||!name.trim()}>暂存</button></footer>
    </form></Modal>}
    {panel==="export"&&<ExportDialog clip={clip} base={node.doc} range={[0,node.doc.duration]} stamp={t=>t.toFixed(2)+"s"} close={close}/>}
  </>;
}
