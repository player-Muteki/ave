import {Studio,Lane} from "./studio.jsx";
import {Program} from "./program.jsx";
import {slicePart} from "./sequence.js";
import { cutSession } from "./cut-session.js";
import { daemonSession } from "./daemon-session.js";
import { Collaboration } from "./collaboration.jsx";
import { useSyncExternalStore, useEffect, useRef, useState } from "react";
import { EffectForm, joins } from "./cut-effects.jsx";
import { Lock, Captions, Blend, Undo2, Redo2, Scissors, Trash2, MessageSquareQuote, Minus, Plus } from "lucide-react";
import { IconButton } from "../ui.js";
import "./manual-cut.css";

const pct = n => n * 100 + "%";
function stamp(n) {
  const ticks = Math.round(n*100);
  return String(Math.floor(ticks/6000)).padStart(2,"0") + ":" + (ticks%6000/100).toFixed(2).padStart(5,"0");
}

// Decode a bounded contact sheet independently of the visible playhead.
function Filmstrip({ url, duration, filter, from, reverse }) {
  const ref = useRef(null);
  const [count, setCount] = useState(0);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (height) setCount(Math.max(3,Math.min(48,Math.round(width/(height*16/9)))));
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!count) return;
    const video = document.createElement("video");
    video.muted = true;
    const canvas = ref.current;
    const ctx = canvas.getContext("2d");
    let index = 0;
    canvas.width=count*160;
    const next = () => { video.currentTime = from+(reverse?count-index-.5:index+.5)*duration/count; };
    video.onloadedmetadata = next;
    video.onseeked = () => {
      if (video.readyState < 2) return;
      const scale = Math.max(160/video.videoWidth,90/video.videoHeight);
      const w = 160/scale, h = 90/scale;
      ctx.drawImage(video,(video.videoWidth-w)/2,(video.videoHeight-h)/2,w,h,index*160,0,160,90);
      if (++index < count) next();
    };
    video.src = url;
    return () => {
      video.onloadedmetadata = video.onseeked = null;
      video.removeAttribute("src");
      video.load();
    };
  }, [url,duration,count,from,reverse]);
  return <canvas ref={ref} width="3840" height="90" style={{filter}}/>;
}

export function ManualCut({ manual, setManual, count, ...props }) {
  const ready = props.duration > 0 && Number.isFinite(props.duration);
  return <>
    <nav className="cut-tabs" aria-label="视频工具">
      <button aria-pressed={!manual} onClick={()=>setManual(false)}>批注{count ? " " + count : ""}</button>
      <button aria-pressed={manual} disabled={!ready} onClick={()=>setManual(true)}>手动剪辑</button>
    </nav>
    {ready && <Timeline {...props} active={manual}/>}
  </>;
}

function Timeline({ branch, player, clip, time, duration:sourceLength, seek, active, quote, transport,setProgramLength,tick,play,muted, daemonCall, projectId, nativeLibrary }) {
  const session=cutSession(branch,clip,sourceLength);
  const daemonRef = useRef(null);
  if (daemonCall && projectId && (!daemonRef.current || daemonRef.current.projectId !== projectId)) {
    daemonRef.current = { projectId, api: daemonSession(daemonCall, projectId) };
  }
  const daemon = daemonRef.current?.api;
  useEffect(() => {
    if (daemon) void daemon.refresh().catch(() => {});
  }, [daemon]);
  useEffect(() => {
    if (nativeLibrary) nativeLibrary.setViewport({ playhead: time });
  }, [nativeLibrary, time]);
  const {history,cursor,candidate,compare}=useSyncExternalStore(session.subscribe,session.read);
  const base=history[cursor];
  const shown=candidate && compare ? {...base,...candidate.patch} : base;
  const duration=shown.duration;
  useEffect(()=>{setProgramLength(duration);session.duration=duration;},[duration,session]);
  const [snap,setSnap]=useState(true);
  const [track,setTrack]=useState("");
  const [zoom, scale] = useState(1);
  const [speed, rate] = useState(1);
  const [range, select] = useState(null);
  const drag = useRef(null);
  const scroll = useRef(null);
  const {parts,captions,transitions} = shown;
  const [draft, edit] = useState(session.draft ?? null);
  useEffect(()=>{session.draft=draft;},[session,draft]);
  const cuts = joins(parts);
  const subtitles = draft?.type==="subtitle" ? [...captions.filter(c=>c.id!==draft.id),draft] : captions;
  const fades = draft?.type==="transition" ? [...transitions.filter(t=>t.at!==draft.at),draft] : transitions;
  const captionDrag = useRef(null);
  const [moving, showMoving] = useState(null);
  const liveCaptions = moving ? subtitles.map(c=>c.id===moving.id ? moving : c) : subtitles;
  const trackCaptions = captions.map(c=>{
    const shown=liveCaptions.find(t=>t.id===c.id);
    return shown.start!=="" && shown.end<=duration && shown.end>shown.start ? shown : c;
  });
  function grabCaption(e,c,i) {
    if (e.button!==0 || !e.isPrimary) return;
    e.stopPropagation();
    const track=e.currentTarget.parentElement;
    e.currentTarget.setPointerCapture(e.pointerId);
    captionDrag.current={
      id:e.pointerId, c, edge:e.target.dataset.edge, x:e.clientX,
      track, left:track.getBoundingClientRect().left, time:time,
      min:captions[i-1]?.end ?? 0, max:captions[i+1]?.start ?? duration
    };
  }
  function dragCaption(e) {
    const d=captionDrag.current;
    if (!d || d.id!==e.pointerId) return;
    if (!d.next && Math.abs(e.clientX-d.x)<3) return;
    const box=scroll.current;
    const rect=box.getBoundingClientRect();
    if (e.clientX<rect.left || e.clientX>rect.right)
      box.scrollLeft+=Math.max(-25,Math.min(25,e.clientX<rect.left?e.clientX-rect.left:e.clientX-rect.right));
    const r=d.track.getBoundingClientRect();
    const delta=(e.clientX-d.x+d.left-r.left)*duration/r.width;
    const clamp=(n,min,max)=>Math.max(min,Math.min(max,Math.round(n*1000)/1000));
    let {start:a,end:b}=d.c;
    const length=b-a;
    const minimum=Math.min(.1,length);
    if (d.edge==="start") a=clamp(a+delta,d.min,b-minimum);
    else if (d.edge==="end") b=clamp(b+delta,a+minimum,d.max);
    else {
      a=clamp(a+delta,d.min,d.max-length);
      b=Math.min(d.max,+(a+length).toFixed(6));
    }
    d.next={...d.c,start:a,end:b};
    d.at=d.edge==="end" ? Math.max(a,b-.001) : a;
    showMoving(d.next);
    seek(d.at);
  }
  function releaseCaption(e,cancel=false) {
    const d=captionDrag.current;
    if (!d || d.id!==e.pointerId) return;
    captionDrag.current=null;
    showMoving(null);
    if (cancel) { if(d.next) seek(d.time); return; }
    if (!d.next) { subtitle(d.c); return; }
    if (d.c.start===d.next.start && d.c.end===d.next.end) return;
    const next=captions.map(c=>c.id===d.c.id ? {...c,start:d.next.start,end:d.next.end} : c);
    commit({captions:next},d.at);
    if (draft?.type==="subtitle") edit(draft.id===d.c.id ? d.next : draft);
  }
  function commit(data,at) {
    const label = data.transitions!==undefined && data.parts?.length===parts.length ? "修改转场" :
      data.parts ? (data.parts.reduce((n,[a,b])=>n+b-a,0)<total-.001?"删除选区":"分割片段") : "编辑字幕";
    session.save(data,label);
    edit(null);
    select(null);
    seek(at);
  }
  function subtitle(c) {
    const from = range?.[0] ?? (time>=duration-.05 ? start : time);
    const to = range?.[1] ?? Math.min(duration,from+2,...captions.filter(x=>x.start>from).map(x=>x.start));
    seek(c?.start ?? from);
    edit(c ? {...c,existing:true} : {type:"subtitle",id:crypto.randomUUID(),text:"",position:84,size:4.5,
      color:"#ffffff",start:+from.toFixed(3),end:Math.min(duration,+to.toFixed(3))});
  }
  function transition(cut) {
    const join = cut ?? cuts.reduce((best,t)=>!best || Math.abs(t.at-time)<Math.abs(best.at-time)?t:best,null);
    const at = join?.at ?? (canCut ? time : (parts[0][0]+parts[0][1])/2);
    const old = transitions.find(t=>t.at===at);
    const limit = join?.limit ?? Math.min(at-parts[0][0],parts[0][1]-at,3);
    seek(Math.max(0,(join?.before ?? at)-(old?.seconds ?? Math.min(.6,limit))*.75));
    edit({type:"transition",at,before:join?.before ?? at,limit,seconds:Math.min(.6,limit),
      kind:"淡黑",...old,existing:!!old,insert:!join});
  }
  function saveEffect(remove=false) {
    if (draft.type==="subtitle") {
      const next = (remove ? captions.filter(c=>c.id!==draft.id) : subtitles).sort((a,b)=>a.start-b.start);
      commit({captions:next},draft.start);
    } else {
      const {at,before,limit,seconds,kind,power} = draft;
      const next = transitions.filter(t=>t.at!==at);
      if (!remove) next.push({at,before,limit,seconds,kind,power});
      commit({transitions:next,parts:draft.insert ? [slicePart(parts[0],parts[0][0],at),slicePart(parts[0],at,parts[0][1])] : parts},Math.max(0,before-seconds/2-.25));
      if (!remove) transport.current.start();
    }
  }
  useEffect(()=>{select(null);},[duration]);
  const selected = range || parts.find(([a,b])=>a<=time && time<b) || parts.at(-1);
  const [start,end] = selected;
  const canCut = parts.some(([a,b])=>a+.035 < time && time < b-.035);
  const remaining = parts.flatMap(([a,b])=>[[a,Math.min(b,start)],[Math.max(a,end),b]]).filter(([a,b])=>b-a>.01);
  const total = parts.reduce((sum,[a,b])=>sum+b-a,0);
  function change(next, index, at) {
    edit(null);
    if (next) {
      next=next.map(([a,b])=>slicePart(parts.find(([x,y])=>x<=a && y>=b),a,b));
      const kept = joins(next).flatMap(j=>{
        const old = transitions.find(t=>t.at===j.at && t.before===j.before);
        return old ? [{...old,...j,seconds:Math.min(old.seconds,j.limit)}] : [];
      });
      return commit({parts:next,transitions:kept,captions:captions.filter(c=>next.some(([a,b])=>a<c.end && b>c.start))},at);
    }
    session.set({cursor:index,candidate:null,compare:false});
    select(null);
    seek(at);
  }
  function split() {
    change(parts.flatMap(([a,b])=>a<time && time<b ? [[a,time],[time,b]] : [[a,b]]),cursor+1,time);
  }
  function remove() {
    change(remaining,cursor+1,remaining.find(([a])=>a>=end)?.[0] ?? remaining.at(-1)[0]);
  }

  useEffect(()=>{
    if(active) { session.activate();session.selection=[start,end]; }
  },[active,session,start,end]);
  function preview([from,to]) {
    if (candidate?.patch.parts && compare) {
      from=Math.max(0,from-.75);
      to=Math.min(duration,to+.75);
    }
    const first=parts.find(([a,b])=>b>from && a<to);
    if(!first) return;
    transport.current.start(Math.max(from,first[0]),to);
  }
  useEffect(()=>{
    const box=scroll.current;
    if (!box || zoom===1 || captionDrag.current) return;
    const x=time/duration*box.scrollWidth;
    if (x<box.scrollLeft || x>box.scrollLeft+box.clientWidth) box.scrollLeft=x-box.clientWidth/2;
  },[time,duration,zoom,active]);
  if (!active) return null;
  const position = e => {
    const r=e.currentTarget.getBoundingClientRect();
    const t=Math.max(0,Math.min(duration,duration*(e.clientX-r.left)/r.width));
    if(!snap)return t;
    return [...base.markers,...parts.flatMap(([a,b])=>[a,b])].find(v=>Math.abs(v-t)<duration*5/r.width)??Math.min(duration,Math.round(t*base.fps)/base.fps);
  };
  const steps = 5*zoom;
  function cite() {
    transport.current.pause();
    quote(clip.name+" · "+stamp(start)+" – "+stamp(end));
    if (getComputedStyle(player.current.closest(".clip-panel")).position === "absolute") {
      player.current.closest(".clip-panel").querySelector("header button").click();
    }
  }
  const editor = <section className="cut-editor" aria-label="剪辑时间线">
    <Collaboration {...{session,base,stamp,seek,preview}} range={selected} editing={!!draft}/>
    {!candidate && !draft && <Studio {...{base,session,time,seek,select,stamp,snap,setSnap,track,setTrack}}/>}
    <div className="cut-tools" hidden={!!candidate}>
      <IconButton label="撤销剪辑" icon={Undo2} disabled={!cursor} onClick={()=>change(null,cursor-1,time)}/>
      <IconButton label="重做剪辑" icon={Redo2} disabled={cursor===history.length-1} onClick={()=>change(null,cursor+1,time)}/>
      <i/>
      <IconButton label="在播放头分割" icon={Scissors} disabled={base.locked||!canCut} onClick={split}/>
      <IconButton label="删除选区" icon={Trash2} disabled={base.locked||!remaining.length} onClick={remove}/>
      <button className="cut-action" disabled={base.locked} aria-label="转场" title="转场" aria-pressed={draft?.type==="transition"}
        onClick={()=>transition()}><Blend/><span>转场</span></button>
      <button className="cut-action" aria-label="字幕" title="字幕" aria-pressed={draft?.type==="subtitle"}
        onClick={()=>subtitle(captions.find(c=>time>=c.start && time<c.end))}><Captions/><span>字幕</span></button>
      <select aria-label="预览速度" value={speed} onChange={e=>rate(+e.target.value)}>
        {[.5,.75,1,1.25,1.5,2].map(s=><option key={s} value={s}>{s}×</option>)}
      </select>
      <span className="grow"/>
      <IconButton label="缩小时间线" icon={Minus} disabled={zoom===1} onClick={()=>scale(zoom-1)}/>
      <IconButton label="放大时间线" icon={Plus} disabled={zoom===4} onClick={()=>scale(zoom+1)}/>
    </div>
    {draft && <EffectForm {...{edit,duration,captions,seek}} draft={moving && moving.id===draft.id ? moving : draft} save={()=>saveEffect()} remove={()=>saveEffect(true)}
      preview={()=>{seek(Math.max(0,draft.before-draft.seconds/2-.25));transport.current.start();}}/>}
    <div ref={scroll} className="cut-scroll">
      <div className="cut-track" data-candidate={!!candidate} style={{width:pct(zoom)}}
        onPointerDown={e=>{
          if (e.button || !e.isPrimary || e.target.closest("button")) return;
          const t=position(e);
          drag.current={t,select:e.target.closest(".cut-film")};
          e.currentTarget.setPointerCapture(e.pointerId);
          select(null);seek(t);
        }}
        onPointerMove={e=>{
          if (!drag.current || !e.isPrimary) return;
          const a=drag.current.t,b=position(e);
          seek(b);
          if (drag.current.select) select(Math.abs(a-b)>.04?[Math.min(a,b),Math.max(a,b)]:null);
        }}
        onPointerUp={()=>{drag.current=null;}} onPointerCancel={()=>{drag.current=null;}}>
        <div className="cut-ruler">{Array.from({length:steps},(_,i)=><span key={i}>{stamp(i*duration/steps).slice(0,-3)}{duration/steps<1?stamp(i*duration/steps).slice(-3):""}</span>)}</div>
        <div className="cut-film">
          {parts.map((part,index)=>{
            const m=part[2];
            return <Lane key={part[0]} {...{part,index,base:shown,session,seek,select,snap,track,setTrack}}>
              {m.kind==="image"?<img src={m.url} alt=""/>:<Filmstrip url={m.url} filter={m.filter} from={m.from} reverse={m.reverse} duration={m.to-m.from}/>}
            </Lane>;
          })}
          {[...parts,[duration]].map(([a],i)=>{
            const from = i ? parts[i-1][1] : 0;
            return a>from && <div key={a} className="cut-gap" style={{left:pct(from/duration),width:pct((a-from)/duration)}}/>;
          })}
          {parts.map(([a,b])=><div key={a} className="cut-part" style={{left:pct(a/duration),width:pct((b-a)/duration)}}/>)}
          {base.locks.map(([a,b])=><span key={a} className="cut-protected" style={{left:pct(a/duration),width:pct((b-a)/duration)}}><Lock size={12}/></span>)}
          {candidate?.spans.map(([a,b])=><span key={a} className="cut-diff" style={{left:pct(a/duration),width:pct((b-a)/duration)}}>{candidate.label}</span>)}
          <div className="cut-range" style={{left:pct(start/duration),width:pct((end-start)/duration)}}/>
        </div>
        {cuts.map(j=><button key={j.at} className="cut-join" disabled={base.locked||!!candidate} title="编辑转场" aria-label={"转场 "+stamp(j.at)}
          data-set={transitions.some(t=>t.at===j.at)} style={{left:pct(j.at/duration)}} onClick={()=>transition(j)}><Blend/></button>)}
        {base.markers.map((t,i)=><button className="studio-marker" title={stamp(t)} key={t} style={{left:pct(t/duration),background:"hsl("+i*77+" 60% 54%)"}} onClick={()=>seek(t)}/>)}
        {shown.layers.map((part,index)=><div key={part[2].id} className="studio-row">
          <Lane layer {...{part,index,base:shown,session,seek,select,snap,track,setTrack}}/>
        </div>)}
        {!!captions.length && <div className="cut-subs">{trackCaptions.map((c,i)=>
          <button key={c.id} disabled={!!candidate} title={c.text} aria-label={c.text} data-dragging={moving?.id===c.id}
            style={{left:pct(c.start/duration),width:pct((c.end-c.start)/duration)}}
            onPointerDown={e=>grabCaption(e,c,i)} onPointerMove={dragCaption}
            onPointerUp={e=>releaseCaption(e)} onPointerCancel={e=>releaseCaption(e,true)}
            onLostPointerCapture={e=>releaseCaption(e,true)}
            onClick={e=>{if(e.detail===0)subtitle(c);}}>
            <span data-edge="start" title="调整开始时间"/>
            <Captions/><span className="truncate">{c.text}</span>
            <span data-edge="end" title="调整结束时间"/>
          </button>)}</div>}
        {draft?.insert && <div className="cut-guide" style={{left:pct(draft.at/duration)}}/>}
        <div className="cut-head" style={{left:pct(time/duration)}}/>
      </div>
    </div>
    <footer>
      <time>{stamp(moving?.start ?? start)} – {stamp(moving?.end ?? end)}</time>
      {moving ? <time>{(moving.end-moving.start).toFixed(2)} s</time> : <button onClick={cite}><MessageSquareQuote size={15}/>引用选区</button>}
      <span className="grow"/><time>{total.toFixed(2)} s</time>
    </footer>
  </section>;
  return <>
    <Program {...{player,transport,duration,time,speed,muted,tick,play,session}}
      doc={{...shown,captions:liveCaptions,transitions:fades}}/>
    {editor}
  </>;
}
