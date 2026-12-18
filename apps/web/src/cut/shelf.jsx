import {Wave} from "./studio.jsx";
import {useMemo,useSyncExternalStore,useState,useEffect,useRef} from "react";
import {Plus} from "lucide-react";
import {isStill} from "@ave/contracts";
import {Modal} from "../ui.js";
import {placement,applyPlacement} from "./placement.js";
import "./shelf.css";

export function Split(){
  const ref=useRef(null);
  function size(value){
    const percent=Math.min(78,Math.max(35,value));
    ref.current.parentElement.style.setProperty("--preview-height",percent+"%");
    ref.current.setAttribute("aria-valuenow",Math.round(percent));
    localStorage.setItem("ave.previewHeight",percent);
  }
  useEffect(()=>{size(Number(localStorage.getItem("ave.previewHeight"))||58)},[]);
  return <div className="video-split" role="separator" aria-label="预览高度" tabIndex={0} ref={ref}
    aria-valuemin={35} aria-valuemax={78} title="拖动调整预览高度，双击复位"
    onPointerDown={e=>e.currentTarget.setPointerCapture(e.pointerId)}
    onPointerMove={e=>{
      if(!e.currentTarget.hasPointerCapture(e.pointerId))return;
      const r=e.currentTarget.parentElement.getBoundingClientRect();
      size(100*(e.clientY-r.top)/r.height);
    }} onDoubleClick={()=>size(58)}
    onKeyDown={e=>{if(["ArrowDown","ArrowUp"].includes(e.key)){e.preventDefault();size(+ref.current.getAttribute("aria-valuenow")+(e.key==="ArrowUp"?-3:3))}}}/>;
}

export function Shelf({manual,assets,clip,project,session,time,seek,setManual,importFiles,pausePreview,openClip}){
  const [preview,set]=useState(null),[drag,dragging]=useState(null),[hint,mark]=useState(null);
  const [error,warn]=useState("");
  const overlay=useSyncExternalStore(session?.subscribe??(()=>()=>{}),()=>session?.read().overlay);
  function add(item,mode,plan){
    const doc=session?.current();
    if(!doc||session.draft||session.read().candidate)return warn("请先完成当前编辑或等待视频加载");
    const action=plan??placement(doc,item,mode,time,{selection:manual?session.selection:undefined});
    if(action.reason)return warn(action.reason);
    warn("");pausePreview();
    const m={...item,id:crypto.randomUUID()};
    session.save(applyPlacement(doc,m,action),mode+" "+item.name);
    session.clearSelection?.();
    setManual(true);
    requestAnimationFrame(()=>{
      seek(action.t);
      session.chooseLayer?.(action.main?"":m.id,mode==="音频"?"audio":m.kind);
    });
  }
  useEffect(()=>{
    const panel=document.querySelector(".clip-panel");
    if(!panel||!drag)return;
    function handle(e){
      const target=e.target.closest("[data-drop],.rv-stage,.cut-track");
      if(!target){mark(null);return}
      e.stopPropagation();e.preventDefault();
      const doc=session.current();
      const film=target.querySelector(".cut-film");
      const box=(film??target).getBoundingClientRect();
      const ratio=Math.max(0,Math.min(1,(e.clientX-box.left)/box.width));
      const over=target.matches(".rv-stage");
      const at=over?time:ratio*doc.duration;
      let mode=target.dataset.drop??"叠加";
      if(film&&e.clientY>=box.top&&e.clientY<=box.bottom){
        mode=box.right-e.clientX<16?"拼接":e.clientY<box.top+box.height*.55?"插入":"替换";
      }
      if(drag.kind==="audio")mode="音频";
      const plan=placement(doc,drag,mode,at,{playhead:time,
        snapWindow:!over&&session.snap!==false&&!e.altKey?doc.duration*10/box.width:0});
      if(e.type==="drop"){add(drag,mode,plan);dragging(null);mark(null);return}
      const start=box.left+box.width*plan.t/doc.duration;
      const width=(plan.end-plan.t)*box.width/doc.duration;
      const edge=film?target.parentElement.getBoundingClientRect():box;
      mark({...plan,x:Math.max(110,Math.min(innerWidth-110,e.clientX)),y:e.clientY,
        rect:over?null:{left:Math.max(edge.left,start)-1,top:box.top,height:box.height,
          width:Math.max(3,Math.min(edge.right,start+(mode==="拼接"?0:width))-Math.max(edge.left,start))}});
    }
    function leave(e){if(!panel.contains(e.relatedTarget))mark(null)}
    panel.addEventListener("dragleave",leave);
    panel.addEventListener("dragover",handle,true);panel.addEventListener("drop",handle,true);
    return ()=>{panel.removeEventListener("dragleave",leave);panel.removeEventListener("dragover",handle,true);panel.removeEventListener("drop",handle,true)};
  },[drag,time,session]);
  const items=useMemo(()=>assets.map(a=>{
    const kind=isStill(a)?"image":a.info.video?"video":"audio";
    const length=kind==="image"?3:a.info.duration;
    return {reference:{asset:a.id,revision:project.revision},id:a.id,name:a.name,kind,length,from:0,to:length,audio:a.info.audio,
      url:window.ave.media({kind:"source",project:project.id,revision:project.revision,asset:a.id,rendition:"edit"})};
  }),[assets,project.id,project.revision]);
  return <>
    <div className="media-shelf" data-overlay={!!overlay} onWheel={e=>{if(Math.abs(e.deltaY)>Math.abs(e.deltaX))e.currentTarget.scrollLeft+=e.deltaY}}>
      {overlay&&<small style={{flex:"none"}}>选择叠加素材</small>}
      <button title="导入项目素材" aria-label="导入项目素材" onClick={()=>importFiles()}><Plus/></button>
      {!items.length&&<small>导入素材或拖入文件</small>}
      {items.map(m=><div className="shelf-item" key={m.id}><button className="media-card" aria-label={m.name} title={m.name} aria-current={m.id===clip.id} draggable={!!session}
        onDragStart={e=>{pausePreview();e.dataTransfer.setData("text/plain",m.name);warn("");dragging(m)}} onDragEnd={()=>{dragging(null);mark(null)}}
        onClick={()=>{if(overlay)add(m,m.kind==="audio"?"音频":"叠加");else {pausePreview();set(m)}}}>
        {m.kind==="image"?<img src={m.url} draggable={false}/>:m.kind==="audio"?<Wave url={m.url}/>:<video src={m.url+"#t=0.1"} muted preload="metadata"/>}
        <small>{m.kind==="image"?"图片":Math.floor(m.length/60)+":"+String(Math.floor(m.length%60)).padStart(2,"0")}</small>
      </button><button className="shelf-plus" aria-label={"添加 "+m.name} onClick={()=>{pausePreview();set(m)}}><Plus/></button></div>)}
    </div>
    {drag&&<div className="drop-tracks">{(drag.kind==="audio"?["音频"]:["拼接","插入","叠加","替换",...(drag.audio?["音频"]:[])]).map(mode=>
      <div data-drop={mode} key={mode} data-hot={hint?.mode===mode}>{mode}</div>)}</div>}
    {hint&&<>
      {hint.rect&&<div className="placement-ghost" data-mode={hint.mode} data-blocked={!!hint.reason} style={hint.rect}/>}
      <div className="drop-cue" style={{left:hint.x,top:hint.y}}>{hint.reason||
        <>{hint.snapped?"磁吸 · ":""}{hint.mode}　{hint.t.toFixed(2)} – {hint.end.toFixed(2)} 秒
        {hint.mode==="插入"&&<small>后续片段右移 {drag.length.toFixed(2)} 秒 →</small>}
        {hint.note&&<small>{hint.note} · 保持总时长</small>}</>}</div>
    </>}
    {error&&<button className="shelf-error" onClick={()=>warn("")}>{error} ×</button>}
    {preview&&<Modal title={preview.name} close={()=>set(null)}><div className="asset-actions">
      {preview.kind==="image"?<img src={preview.url}/>:<video controls src={preview.url}/>}
      {session&&["拼接","插入","叠加","替换","音频"].map((mode,i)=>{
        if(mode==="音频"?!preview.audio:preview.kind==="audio")return null;
        const plan=placement(session.current(),preview,mode,time,{selection:manual?session.selection:undefined});
        return <button key={mode} disabled={!!plan.reason} onClick={()=>{add(preview,mode,plan);set(null)}}>
          {["拼接到末尾","插入到播放头","添加为叠加图层","替换选中片段","添加音频"][i]}
          <small>{plan.reason||[plan.note,plan.t.toFixed(2)+" – "+plan.end.toFixed(2)+" 秒"].filter(Boolean).join(" · ")}</small>
        </button>
      })}
      {preview.kind==="video"&&<button onClick={e=>{set(null);openClip({...preview,historyOpen:Date.now()},e.currentTarget)}}>查看版本历史</button>}
    </div></Modal>}
  </>;
}
