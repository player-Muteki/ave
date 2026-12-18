import { Shelf,Split } from "./cut/shelf.jsx";
import { cutSession } from "./cut/cut-session.js";
import { versionOf } from "@ave/client-sdk";
import { VersionTools } from "./cut/versions.jsx";
import { PanelRight } from "lucide-react";
import { ManualCut } from "./cut/manual-cut.jsx";
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, CircleHelp, Film, Fullscreen, FastForward, Rewind, PictureInPicture2, Folder, FolderOpen, MessageSquarePlus, Pause, Pencil, Play, Plus, Send, StepBack, StepForward, Trash2, Volume2, VolumeX } from "lucide-react";
import { IconButton, Modal } from "./ui.js";
import { library } from "./library.js";
import * as desktop from "./review-data.js";
const adapter = window.ave.reviewAdapter ?? desktop;
import "./review.css";

function clock(t) {
  const pad = n => String(n).padStart(2, "0");
  return pad(Math.floor(t/60)) + ":" + pad(Math.floor(t%60)) + "." + pad(Math.floor(t*100)%100);
}
function useSource(video) {
  const [url, set] = useState(video.url);
  useEffect(() => {
    if (!video.file) return;
    const src = URL.createObjectURL(video.file);
    set(src);
    return () => URL.revokeObjectURL(src);
  }, [video]);
  return url;
}
function VideoCard({ video, open }) {
  const url = useSource(video);
  const [duration, set] = useState(0);
  return <button className="rv-card" onClick={open} title={video.path || video.name}>
    <div><video muted preload="metadata" playsInline src={url} onLoadedMetadata={e => {
      set(e.target.duration); e.target.currentTime = Math.min(.25, e.target.duration / 3);
    }}/>{duration > 0 && <time>{clock(duration).slice(0,-3)}</time>}</div>
    <span className="truncate">{video.name}</span>
    {video.notes.length > 0 && <small>{video.notes.length} 条批注</small>}
  </button>;
}

export function ReviewBrowser({ chat, model, state, timeline }) {
  const [projectId, select] = useState("");
  const [videoId, watch] = useState("");
  const [revision, refresh] = useState(0);
  const [loaded, setLoaded] = useState(null);
  const [error, warn] = useState("");
  const native = adapter === desktop;
  useEffect(() => {
    if (!native || !projectId) return;
    let live = true;
    desktop.loadProject(projectId).then(p => { if(live) setLoaded(p); }, e => { if(live) warn(e.message); });
    return () => {live = false;};
  }, [projectId,revision,state.rows]);
  async function add(file) {
    if (!native) return picker.current.click();
    try {
      warn("");
      const next = await desktop.addVideo(projectId, file);
      if(next !== undefined) { refresh(n=>n+1); if(file) watch(next); }
    } catch(e) { warn(e.message); }
  }
  const picker = useRef(null);
  const projects = native ? desktop.projectRows(state) : adapter.reviewProjects();
  const project = native ? loaded : projects.find(p => p.id === projectId);
  const video = project?.videos.find(v => v.id === videoId);
  function go(id = "") { warn(""); if (id !== projectId) setLoaded(null); select(id); watch(""); }
  return <section className="review-browser column" aria-label="监看">
    {project && <header>
      <IconButton icon={ArrowLeft} label="返回上一级" onClick={() => go(video ? project.id : "")}/>
      {video && <span className="truncate">{video.name}</span>}
      {!video && <>
        {native && <button className="rv-timeline" onClick={()=>desktop.openTimeline(project.id).then(timeline,e=>warn(e.message))}>时间线</button>}
        <input hidden ref={picker} type="file" multiple accept="video/*" onChange={e => {
          adapter.importVideos(project.id, Array.from(e.target.files)); e.target.value = ""; refresh(n => n+1);
        }}/>
        <button className="rv-import" onClick={() => add()}><Plus/>添加视频</button>
      </>}
    </header>}
    {error && <div role="alert" className="banner">{error}</div>}
    {video ? <Player model={model} key={video.id} project={project} video={video} chat={chat}/> :
      <div className="scroll rv-library">
        <h2>{project ? "工作区文件" : "项目"}</h2>
        {!project ? projects.map(p => <button className="rv-project" key={p.id} onClick={() => go(p.id)}>
          <Folder/><span className="truncate">{p.name}</span>{p.videos && <small>{p.videos.length} 个视频</small>}<ChevronRight/>
        </button>) : project.videos.length || project.files?.length ? <div className="rv-grid">
          {project.videos.map(v => <VideoCard key={v.id} video={v} open={() => watch(v.id)}/>)}
          {project.files?.map(file => <button key={file.token} className="rv-card" title={file.name} onClick={()=>add(file)}>
            <div className="rv-file"><Film/>导入并打开</div><span className="truncate">{file.name}</span>
          </button>)}
        </div> : <button className="rv-empty" onClick={() => add()}><FolderOpen/>添加工作区视频</button>}
      </div>}
  </section>;
}

const pct = value => (value * 100).toFixed(1) + "%";
const position = n => ({ left: pct(n.x), top: pct(n.y), width: pct(n.w), height: pct(n.h) });
function noteText(n, i) {
  return (i+1) + ". [" + clock(n.time) + " · " + n.kind + "] " + n.text +
    "\n位置 " + pct(n.x) + ", " + pct(n.y) + (n.w ? " · 范围 " + pct(n.w) + " × " + pct(n.h) : "");
}
function captureFrame(el, filter) {
  const width = el.videoWidth ?? el.width, height = el.videoHeight ?? el.height;
  if (!width || !height || el.readyState < 2) return;
  const canvas = document.createElement("canvas");
  const scale = Math.min(1,480/Math.max(width,height));
  canvas.width = Math.round(width*scale);
  canvas.height = Math.round(height*scale);
  const context = canvas.getContext("2d");
  if (filter) context.filter = filter;
  context.drawImage(el,0,0,canvas.width,canvas.height);
  try { return canvas.toDataURL("image/jpeg",.8); }
  catch (err) {
    if (err.name !== "SecurityError") throw err;
    // Cross-origin media may play without allowing a frame capture.
    return undefined;
  }
}
export function ReviewFrames({ item }) {
  const frames = item.reviewFrames ?? desktop.framesFor(item.turn);
  if (!frames) return null;
  return <div className="rv-frames">{frames.map((n,i)=>n.frame &&
    <div key={i}><img alt={"批注 "+(i+1)} src={n.frame}/>
      <div className="rv-area" style={position(n)} data-box={!!n.w}><b>{i+1}</b></div>
    </div>)}</div>;
}
export function ClipReview({ project, clip, model, quote, closePanel, openClip }) {
  const video = adapter.reviewVideo(project.id, clip);
  const activity = library.get().rows.find(row => row.id === project.id)?.activity;
  const threads = project.branches.map(branch => ({ ...branch, busy:
    ["running", "queued", "waiting"].includes(activity?.find(a => a.branch === branch.id)?.turn) }));
  return <Player project={{ id: project.id, name: project.name, active: project.activeBranch, threads, source: project }}
    openClip={openClip} closePanel={closePanel} video={video} model={model} clip={clip} quote={quote}/>;
}
// Carry the video's colours into the controls without covering subtitles or annotation targets.
function TransportTint({player}) {
  const tint = useRef(null);
  useEffect(()=>{
    const el=player.current, canvas=tint.current;
    const ctx=canvas.getContext("2d");
    function paint() {
      if (el.readyState>=2 && ctx) ctx.drawImage(el,0,0,canvas.width,canvas.height);
    }
    paint();
    el.addEventListener("loadeddata",paint);
    el.addEventListener("timeupdate",paint);
    return ()=>{
      el.removeEventListener("loadeddata",paint);
      el.removeEventListener("timeupdate",paint);
    };
  },[player]);
  return <canvas ref={tint} aria-hidden="true" width={32} height={8}/>;
}

function Player({ project, video, chat, model, clip, quote, closePanel, openClip }) {
  const transport=useRef(null);
  const [programLength,setProgramLength]=useState(0);
  const [manual, setManual] = useState(false);
  const url = useSource(video);
  const player = useRef(null), origin = useRef(null);
  function pausePreview() {
    if (transport.current) transport.current.pause();
    else player.current?.pause();
  }
  useEffect(() => window.ave.onPause(pausePreview), []);
  const [time, tick] = useState(0), [duration, length] = useState(0);
  const [playing, play] = useState(false), [muted, mute] = useState(true);
  const [error, warn] = useState(""), [notes, update] = useState(video.notes);
  const [draft, edit] = useState(null), [box, draw] = useState(null);
  const [posting, post] = useState(false);
  const [sendError, setSendError] = useState("");
  const [sending, send] = useState(false);
  const [target, setTarget] = useState(project.threads.find(t => t.id === project.active && !t.busy)?.id ?? "new");
  const viewport=useRef(null), idle=useRef(), pendingNote=useRef();
  const [visible,show]=useState(false),[full,fullscreen]=useState(false);
  const session=clip&&duration>0&&Number.isFinite(duration)?cutSession(project.active,clip,duration):null;
  function wake(event){
    show(true);
    clearTimeout(idle.current);
    // The first move can target the annotation surface before the controls appear.
    const x=event?.clientX, y=event?.clientY;
    idle.current=setTimeout(()=>{
      const hit=x == null ? null : document.elementFromPoint(x,y);
      if (!viewport.current?.contains(hit) || !hit?.closest(".transport-row > div")) show(false);
    },1500);
  }
  function expand(){
    clearTimeout(pendingNote.current);
    (document.fullscreenElement?document.exitFullscreen():viewport.current.requestFullscreen()).catch(()=>warn("无法进入全屏"));
  }
  useEffect(()=>{
    if(!clip)return;
    const sync=()=>{fullscreen(document.fullscreenElement===viewport.current);wake()};
    // The manual editor portals its canvas here, outside the player's React event tree.
    const el=viewport.current;
    const hide=()=>{clearTimeout(idle.current);show(false)};
    el.addEventListener("pointermove",wake);
    el.addEventListener("pointerenter",wake);
    el.addEventListener("pointerleave",hide);
    document.addEventListener("fullscreenchange",sync);
    return ()=>{
      clearTimeout(idle.current);
      clearTimeout(pendingNote.current);
      el.removeEventListener("pointermove",wake);
      el.removeEventListener("pointerenter",wake);
      el.removeEventListener("pointerleave",hide);
      document.removeEventListener("fullscreenchange",sync);
    };
  },[clip]);
  async function importFiles(){
    try {
      const result=await window.ave.importFiles(versionOf(project.source),false);
      if(result&&library.get().selected===project.id)library.adopt(result);
    }catch(e){warn(e.message)}
  }
  const pending = notes.filter(n => !n.sent);
  function save(next) { video.notes = next; update(next); }
  const span=programLength || duration;
  function seek(t) {
    if(transport.current)return transport.current.seek(t);
    player.current.pause();
    tick(player.current.currentTime = Math.min(duration, Math.max(0,t)));
  }
  function toggle() {
    if(transport.current)return transport.current.toggle();
    const el = player.current;
    if (el.paused) el.play().catch(() => warn("无法播放视频")); else el.pause();
  }
  useEffect(() => {
    function key(e) {
      if(clip && e.key.toLowerCase()==="f" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.repeat && !document.querySelector("dialog[open]") && !e.target.closest("input,textarea,select,[contenteditable]")){e.preventDefault();expand();return}
      if (draft || sending || document.querySelector("dialog[open]") || e.target.closest("input,button,textarea,select")) return;
      if (![" ", "ArrowLeft", "ArrowRight"].includes(e.key) || !duration) return;
      e.preventDefault();
      if (e.key === " ") toggle(); else seek((transport.current?.time?.() ?? player.current.currentTime) + (e.key === "ArrowRight" ? .1 : -.1));
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [draft, sending, duration]);
  function start(region) {
    pausePreview();
    edit({ id: crypto.randomUUID(), time: transport.current?.time() ?? player.current.currentTime, text: "", kind: "改变", ...region });
  }
  function point(e) {
    const r = e.currentTarget.getBoundingClientRect();
    const unit = v => Math.min(1,Math.max(0,v));
    return { x: unit((e.clientX-r.left)/r.width), y: unit((e.clientY-r.top)/r.height) };
  }
  function region(e) {
    const a = origin.current, b = point(e);
    const w = Math.abs(a.x-b.x), h = Math.abs(a.y-b.y);
    return w < .015 || h < .015 ? { ...a, w:0,h:0 } :
      { x:Math.min(a.x,b.x), y:Math.min(a.y,b.y), w,h };
  }
  function commit() {
    if (!draft?.text.trim()) return;
    save([...notes.filter(n => n.id !== draft.id), {...draft, frame:draft.frame || captureFrame(transport.current?.node ?? player.current, transport.current ? undefined : clip?.filter), text:draft.text.trim(), sent:false}].sort((a,b)=>a.time-b.time));
    edit(null);
  }
  const scrubber = (
      <div className="rv-seek">
        <input type="range" aria-label="播放位置" min={0} max={span} step="any" value={time} onChange={e=>seek(+e.target.value)}/>
        {!manual && duration>0 && notes.map((n,i)=><button key={n.id} style={{left:pct(n.time/span)}} title={n.text}
          aria-label={"跳到批注 "+(i+1)} onClick={()=>seek(n.time)}/>)}
      </div>
  );
  return <>
    {clip && <header>
      <nav className="cut-tabs" aria-label="视频工具">
        <button aria-pressed={!manual} onClick={()=>setManual(false)}>批注{notes.length || ""}</button>
        <button aria-pressed={manual} disabled={!Number.isFinite(duration)||!duration} onClick={()=>setManual(true)}>手动编辑</button>
      </nav>
      <strong className="truncate" title={clip.name}>{clip.name}</strong>
      <div className="version-actions">
        {duration>0 && Number.isFinite(duration) && <VersionTools {...{project,clip,duration,seek,pausePreview,openClip}}/>}
        <IconButton className="compact-close" icon={PanelRight} label="收起视频" onClick={closePanel}/>
      </div>
    </header>}
    <div className="rv-layout" data-manual={manual}>
    <div className="rv-player" ref={viewport}>
      <div className="rv-stage" onDoubleClick={e=>{if(clip&&!e.target.closest("button"))expand()}}>
        {clip&&(<div className="transport-row" data-show={visible&&!origin.current&&!box}>
          <div>
            <IconButton icon={muted?VolumeX:Volume2} label={muted?"开启声音":"静音"} onClick={()=>mute(!muted)}/>
            {!full && !manual && <IconButton label="批注" icon={MessageSquarePlus} disabled={!duration} onClick={()=>start({x:.5,y:.5,w:0,h:0})}/>}
          </div>
          <div className="transport-center">
            <IconButton icon={Rewind} label="后退 0.1 秒" disabled={!duration} onClick={()=>seek(time-.1)}/>
            <IconButton className="transport-play" icon={playing?Pause:Play} label={playing?"暂停":"播放"} disabled={!duration} onClick={toggle}/>
            <IconButton icon={FastForward} label="前进 0.1 秒" disabled={!duration} onClick={()=>seek(time+.1)}/>
          </div>
          <div>
            {!manual && !transport.current && document.pictureInPictureEnabled && <IconButton icon={PictureInPicture2} label="画中画" disabled={!duration}
              onClick={async()=>{try {
                if(document.pictureInPictureElement===player.current) await document.exitPictureInPicture();
                else await player.current.requestPictureInPicture();
              } catch {warn("无法开启画中画");}}}/>}
            {<IconButton icon={Fullscreen} label={full?"退出全屏":"全屏播放"}
              onClick={expand}/>}
          </div>
        </div>
)}
        <div className="rv-image">
          <video ref={player} src={url} aria-label={clip?.name ?? video.name} style={{filter:clip?.filter}} playsInline muted={muted} onTimeUpdate={e=>{if(!transport.current)tick(e.target.currentTime)}}
            onLoadedMetadata={e=>{length(e.target.duration);e.target.style.width="min(100cqw, " + (100*e.target.videoWidth/e.target.videoHeight) + "cqh)";}} onPause={()=>{if(!transport.current)play(false)}} onPlay={()=>play(true)}
            onError={()=>warn("浏览器无法播放此视频")}/>
          {video.effects.map(n => Math.abs(time-n.time)<.5 && <div key={n.id} className="rv-effect"
            style={{...(n.w ? position(n) : {inset:0}),backdropFilter:n.filter}}/>)}
          {!manual && duration > 0 && <div className="rv-surface" onPointerDown={e=>{
            if(e.button!==0 || !e.isPrimary) return;
            clearTimeout(pendingNote.current);pausePreview(); origin.current=point(e); e.currentTarget.setPointerCapture(e.pointerId);
          }} onPointerMove={e=>{if(origin.current && e.isPrimary) draw(region(e));}}
          onPointerCancel={()=>{origin.current=null;draw(null);}}
          onPointerUp={e=>{
            if(!origin.current || !e.isPrimary) return;
            const area=region(e);
            if(clip&&!area.w){
              clearTimeout(pendingNote.current);
              pendingNote.current=setTimeout(()=>full?toggle():start(area),260);
            }else start(area);
            origin.current=null;draw(null);
          }}/>}
          {!manual && notes.map((n,i)=>Math.abs(n.time-time)<.15 && n.id!==draft?.id &&
            <div key={n.id} className="rv-area" style={position(n)} data-box={!!n.w}>
              <button title={n.text} onClick={()=>{seek(n.time);edit(n);}}>{i+1}</button>
            </div>)}
          {!manual && (box || draft) && <div className="rv-area" style={position(box || draft)} data-box={!!(box || draft).w}>
            {draft && <b>{notes.findIndex(n=>n.id===draft.id)+1 || notes.length+1}</b>}
          </div>}
        </div>
        {error && <span role="alert">{error}</span>}
      </div>
      {clip ? <div className="clip-transport">
        <TransportTint player={player}/>
        <div className="transport-progress">
          <time>{clock(time).split(".")[0]}</time>
          {scrubber}
          <time>{clock(span).split(".")[0]}</time>
        </div>
      </div> : <>
        {scrubber}
      <div className="rv-tools">
        <IconButton icon={playing?Pause:Play} label={playing?"暂停":"播放"} disabled={!duration} onClick={toggle}/>
        <IconButton icon={StepBack} label="后退 0.1 秒" disabled={!duration} onClick={()=>seek(time-.1)}/>
        <IconButton icon={StepForward} label="前进 0.1 秒" disabled={!duration} onClick={()=>seek(time+.1)}/>
        <time>{clock(time)} / {clock(duration)}</time>
        <IconButton icon={muted?VolumeX:Volume2} label={muted?"开启声音":"静音"} onClick={()=>mute(!muted)}/>
        {!manual && <button disabled={!duration} onClick={()=>start({x:.5,y:.5,w:0,h:0})}><MessageSquarePlus/>批注</button>}
      </div>
      </>}
    {clip&& !full && <Shelf manual={manual} assets={project.source.assets} {...{clip,project,session,time,seek,setManual,importFiles,pausePreview,openClip}}/>}
    </div>
    {clip&&<Split/>}
    {clip && <ManualCut project={project.id} branch={project.active} {...{manual, setManual, transport, setProgramLength, tick, play, muted, player, time, duration, seek, clip, quote, count:notes.length}}/>}
    {!manual && <aside className="column">
      {!clip && <h3>批注 <small>{notes.length}</small></h3>}
      <div className="scroll">
        {!notes.length && <div className="rv-hint"><Film/>点击画面或拖框批注</div>}
        {notes.map((n,i)=><div key={n.id} className="rv-note" data-active={Math.abs(time-n.time)<.15}>
          <button onClick={()=>seek(n.time)}><small>{i+1}　{clock(n.time)} · {n.kind}{n.sent?" · 已发送":""}</small>{n.text}</button>
          <IconButton icon={Pencil} label="编辑批注" onClick={()=>{seek(n.time);edit(n);}}/>
          <IconButton icon={Trash2} label="删除批注" onClick={()=>save(notes.filter(t=>t!==n))}/>
        </div>)}
      </div>
      <button className="primary" disabled={!pending.length} onClick={()=>{
        setTarget(project.threads.find(t => t.id === project.active && !t.busy)?.id ?? "new");
        setSendError("");pausePreview();send(true);
      }}><Send/>发送到聊天{pending.length ? " · "+pending.length : ""}</button>
    </aside>}
    {draft && <Modal title={"批注 · "+clock(draft.time)} close={()=>edit(null)}>
      <form className="form rv-editor" onSubmit={e=>{e.preventDefault();commit();}}>
        <textarea data-focus aria-label="批注内容" placeholder="写下修改意见或问题…" rows={4} value={draft.text}
          onChange={e=>edit({...draft,text:e.target.value})} onKeyDown={e=>{
            if((e.metaKey||e.ctrlKey)&&e.key==="Enter"&&!e.nativeEvent.isComposing)commit();
          }}/>
        <div className="segment">{["改变","疑问"].map((kind,i)=><button key={kind} type="button" aria-pressed={draft.kind===kind}
          onClick={()=>edit({...draft,kind})}>{i?<CircleHelp/>:<Pencil/>}{kind}</button>)}</div>
        <footer><button type="button" onClick={()=>edit(null)}>取消</button><button className="primary" disabled={!draft.text.trim()}>
          <MessageSquarePlus/>{notes.some(n=>n.id===draft.id)?"保存":"添加"} <kbd>⌘ ↵</kbd></button></footer>
      </form>
    </Modal>}
    {sending && <Modal title="发送到聊天" close={()=>{if(!posting)send(false);}}>
      <form className="form" onSubmit={async e=>{
        e.preventDefault();
        const text = (clip?.name ?? video.name) + " · " + pending.length + " 条批注\n\n" + pending.map(noteText).join("\n\n");
        if(posting) return;
        post(true);
        try {await adapter.sendReview(project.id,video,pending,target,text,model);send(false);chat?.();}
        catch(err){setSendError(err.message);}
        finally {post(false);}
      }}>
        <label>{project.name}<select data-focus aria-label="目标会话" value={target} onChange={e=>setTarget(e.target.value)}>
          <option value="new">＋ 新建聊天</option>
          {project.threads.map(t=><option value={t.id} key={t.id} disabled={t.busy}>{t.name}{t.busy?"（进行中）":""}</option>)}
        </select></label>
        <div className="rv-summary">{pending.map((n,i)=><p key={n.id}>{noteText(n,i)}</p>)}</div>
        {sendError && <p className="error" role="alert">{sendError}</p>}
        <footer><button type="button" disabled={posting} onClick={()=>send(false)}>取消</button><button disabled={posting} className="primary"><Send/>发送</button></footer>
      </form>
    </Modal>}
  </div></>;
}
