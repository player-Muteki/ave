import {useEffect,useState} from "react";
import {Lock,LockOpen,History,Save,Play,Download,X,Check} from "lucide-react";
import {IconButton,Modal} from "../ui.js";
import {without} from "./cut-session.js";
import {renderRange} from "./range-export.js";

function ExportDialog({clip,base,range,close,stamp}) {
  const [result,set]=useState(null);
  const [error,warn]=useState("");
  useEffect(()=>{
    const abort=new AbortController();
    let url;
    renderRange(clip,base,range,abort.signal).then(blob=>{
      if (!abort.signal.aborted) set(url=URL.createObjectURL(blob));
    }).catch(e=>{if(!abort.signal.aborted)warn(e.message);});
    return ()=>{abort.abort();if(url)URL.revokeObjectURL(url);};
  },[]);
  return <Modal title="导出选区" close={close}><div className="cut-export">
    <span>{range.map(stamp).join(" – ")} · WebM · {base.fps} fps</span>
    {error ? <p role="alert">{error}</p> : result ?
      <><video controls playsInline src={result}/><a href={result} download={clip.name.replace(/\.[^.]+$/,"")+"-选区.webm"}>下载视频</a></> :
      <progress aria-label="正在生成预览"/>}
  </div></Modal>;
}

export function Collaboration({session,base,range,stamp,seek,preview,editing}) {
  const [panel,open]=useState("");
  const {candidate,compare,versions,saving,warning}=session.read();
  const versionIndex=versions.indexOf(base);
  const dirty=versionIndex<0;
  const [a,b]=range;
  const locked=!without([range],base.locks).length;
  const close=()=>open("");
  function protect(){
    session.save({locks:locked ? without(base.locks,[range]) : [...without(base.locks,[range]),range]},
      (locked?"解除保护":"保护选区")+" · "+stamp(a));
  }
  useEffect(()=>{
    if(candidate) { close();seek(Math.max(0,candidate.spans[0][0]-(candidate.patch.parts?.length ? .5 : 0))); }
  },[candidate]);
  const clear=()=>session.set({candidate:null,compare:false});
  const toggle=()=>session.set({compare:!compare});
  return <div className="collab">
    <div className="collab-bar">
      <IconButton icon={locked?Lock:LockOpen} label={locked?"取消选区保护":"保护选区"} aria-pressed={locked}
        disabled={editing || !!candidate} onClick={protect}/>
      <IconButton label="播放选区" icon={Play} onClick={()=>preview(range)}/>
      <IconButton label="导出选区" icon={Download} disabled={editing || !!candidate}
        onClick={()=>{seek(a);open("export");}}/>
      <span className="grow"/>
      <button type="button" aria-label="版本历史" title="版本历史" disabled={editing || !!candidate}
        onClick={()=>open("history")}><History/>{dirty ? "草稿" : "v"+(base.number??versions.length-versionIndex)}</button>
      <button type="button" className={dirty ? "primary" : undefined} disabled={!dirty || saving || editing || !!candidate} aria-busy={!!saving}
        onClick={()=>session.checkpoint()}><Save/>{saving?"暂存中…":"暂存"}</button>
    </div>
    {warning && <button className="studio-status" role="alert" onClick={()=>session.set({warning:""})}>{warning}</button>}
    {candidate && <div className="cut-decision">
      <div><b>AI 候选 · {candidate.label}</b>{candidate.skipped && <small>已跳过保护区间</small>}
        <span className="grow"/><IconButton label="放弃候选" icon={X} onClick={clear}/></div>
      <div className="change-list">{candidate.spans.map(([from,to])=>
        <button key={from} onClick={()=>preview([from,to])}><Play/>{stamp(from)} – {stamp(to)}</button>)}</div>
      <div>
        <button className="compare-switch" aria-pressed={!compare} onClick={()=>compare && toggle()}>当前</button>
        <button className="compare-switch" aria-pressed={compare} onClick={()=>!compare && toggle()}>候选</button>
        <span className="grow"/>
        <button title="保留当前版本，继续手动剪辑" onClick={clear}>自己剪</button>
        <button className="primary" onClick={()=>session.save(candidate.patch,"AI · "+candidate.label)}><Check/>采纳</button>
      </div>
    </div>}
    {panel==="history" && <Modal title="版本历史" close={close}><div className="cut-versions">
      {versions.map((v,i)=><div key={versions.length-i}><b>v{v.number??versions.length-i}</b><span>{v.label}</span>
        <small>{v.parts.length} 段 · {v.captions.length} 条字幕</small>
        {v===base ? <small>当前</small> : <button onClick={()=>{
          session.save(v,"恢复自 v"+(v.number??versions.length-i));seek(v.parts[0][0]);close();
        }}>恢复</button>}</div>)}
    </div></Modal>}
    {panel==="export" && <ExportDialog {...{base,clip:session.clip,range,close,stamp}}/>}
  </div>;
}
