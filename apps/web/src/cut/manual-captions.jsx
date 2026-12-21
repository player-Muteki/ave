import { daemonSession } from "./daemon-session.js";
import { captionMoveGesture, clampedCaptionMove, dragFrameDelta, moveCaption } from "./operations.js";
import { renderNativePreview } from "./native-preview.js";
import { useSyncExternalStore, useEffect, useRef, useState } from "react";
import { Captions, Undo2, Redo2, RefreshCw } from "lucide-react";
import { IconButton } from "../ui.js";
import "./manual-cut.css";

const pct = n => n * 100 + "%";
function stamp(n) {
  const ticks = Math.round(n*100);
  return String(Math.floor(ticks/6000)).padStart(2,"0") + ":" + (ticks%6000/100).toFixed(2).padStart(5,"0");
}

/**
 * The daemon-backed native caption editor: a real .ave project's caption track, driven
 * entirely by the daemon session.
 *
 * There is no local history here. The panel renders the version the daemon
 * confirmed — the project metadata and the snapshot at that exact revision —
 * a gesture is local only while it is happening, and releasing it forms
 * exactly one native.project.edit carrying the real cue id and the base
 * version on screen. A failed submission drops the gesture and restores the
 * confirmed view; a successful one reads the new snapshot back from the
 * daemon instead of keeping a local copy of what was sent.
 *
 * Preview is rendered separately at that same confirmed revision. Its bytes
 * stream through the desktop main process; this panel receives only a URL.
 */
export function ManualCutCaptions({ call, projectId, previewUrl, syncKey = 0 }) {
  const ref = useRef(null);
  if (!ref.current || ref.current.projectId !== projectId || ref.current.call !== call) {
    ref.current = { projectId, call, api: daemonSession(call, projectId) };
  }
  const session = ref.current.api;
  const state = useSyncExternalStore(session.subscribe, session.read);
  // Event-driven sync never interrupts an uncommitted gesture or submission.
  useEffect(() => {
    if (!state.gesture && !state.submitting) void session.refresh();
  }, [session, syncKey]);
  const track = useRef(null);
  const drag = useRef(null);
  const confirmed = state.confirmed;
  const cues = state.cues ?? [];
  const fps = state.fps ?? 25;
  const durationFrames = state.durationFrames ?? Math.round(fps);
  const duration = state.duration ?? durationFrames / fps;
  const player = useRef(null);
  const [frame, setFrame] = useState(0);
  const [rendered, setRendered] = useState(null);
  const [rendering, setRendering] = useState(false);
  const [renderError, setRenderError] = useState("");
  // A preview is evidence for one revision only; never leave it beside a new head.
  useEffect(() => {
    player.current?.pause();
    setRendered(null);
    setRenderError("");
    setFrame(0);
  }, [projectId, confirmed?.revision.id]);
  const previewEpoch=useRef(0);
  useEffect(()=>{
    const epoch=++previewEpoch.current;
    setRendering(false);
    if(confirmed && previewUrl && durationFrames>0) void render("png",0,epoch);
    return ()=>{previewEpoch.current++};
  },[projectId,confirmed?.revision.id]);
  async function render(format, at=frame, epoch=previewEpoch.current) {
    if (!confirmed || !previewUrl) return;
    setRendering(true);
    setRenderError("");
    player.current?.pause();
    try {
      const next = await renderNativePreview(call, previewUrl, {
        projectId, revision: confirmed.revision.id, frame:at, format, fps, durationFrames,
      });
      if(epoch===previewEpoch.current) setRendered(next);
    } catch (cause) {
      if(epoch!==previewEpoch.current)return;
      setRendered(null);
      setRenderError(cause instanceof Error ? cause.message : "预览未完成");
    } finally {
      if(epoch===previewEpoch.current)setRendering(false);
    }
  }
  // While a gesture is happening the cue shows its local preview; the moment
  // it ends, only the daemon-confirmed frames are rendered.
  const shown = cues.map(cue => {
    const preview = state.gesture?.id === cue.id ? state.preview : undefined;
    return preview ? { ...cue, frames: [preview.start, preview.end] } : cue;
  });
  function grab(e, cue) {
    if (e.button !== 0 || !e.isPrimary || state.submitting || !confirmed) return;
    player.current?.pause();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { pointerId: e.pointerId, cue, x: e.clientX, moved: false, begun: false, next: undefined };
  }
  function dragMove(e) {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const dx = e.clientX - d.x;
    if (!d.moved && Math.abs(dx) < 3) return;
    d.moved = true;
    const width = track.current?.getBoundingClientRect().width ?? 0;
    const next = clampedCaptionMove(d.cue.frames, dragFrameDelta(dx, width, durationFrames), durationFrames);
    d.next = next;
    if (!d.begun) { session.begin(captionMoveGesture(d.cue.id, d.cue.frames[0], d.cue.frames[1])); d.begun = true; }
    // Local feedback only; nothing is sent until the pointer is released.
    session.move({ preview: { start: next[0], end: next[1] } });
  }
  function release(e, cancel = false) {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    drag.current = null;
    if (!d.begun) return;
    if (cancel || !d.moved || !d.next ||
        (d.next[0] === d.cue.frames[0] && d.next[1] === d.cue.frames[1])) {
      session.cancel();
      return;
    }
    const [start, end] = d.next;
    // Releasing forms exactly one request with the real cue id.
    session.move({ start, end, operations: moveCaption(d.cue.id, start, end), preview: { start, end } });
    void session.commit().catch(() => {});
  }
  function keyMove(e, cue) {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    if (state.submitting || !confirmed) return;
    player.current?.pause();
    const step = (e.key === "ArrowRight" ? 1 : -1) * (e.shiftKey ? Math.round(fps) : 1);
    const [start, end] = clampedCaptionMove(cue.frames, step, durationFrames);
    if (start === cue.frames[0] && end === cue.frames[1]) return;
    // One key press is one complete gesture: exactly one request.
    session.begin(captionMoveGesture(cue.id, start, end));
    void session.commit().catch(() => {});
  }
  const steps = Math.max(1, Math.round(duration));
  return <section className="cut-editor cut-captions" aria-label="字幕剪辑">
    <div className="cut-tools">
      <span className="muted" data-version={confirmed?.version ?? ""}
        title={confirmed ? "已连接本机工作站版本" : "正在连接本机工作站…"}>
        {confirmed ? "v" + confirmed.version : "连接中…"}
      </span>
      <IconButton label="撤销剪辑" icon={Undo2}
        disabled={!confirmed?.canUndo || state.submitting} onClick={() => void session.undo()}/>
      <IconButton label="重做剪辑" icon={Redo2}
        disabled={!confirmed?.canRedo || state.submitting} onClick={() => void session.redo()}/>
      <i/>
      <IconButton label="同步最新版本" icon={RefreshCw}
        disabled={state.submitting} onClick={() => void session.refresh()}/>
      <span className="grow"/>
      {state.submitting && <span className="muted" role="status">正在提交…</span>}
    </div>
    <div className="cut-tools native-preview-tools">
      <input type="range" aria-label="预览位置" min={0} max={Math.max(0,durationFrames-1)} value={frame}
        disabled={!confirmed||rendering} onChange={e=>setFrame(Number(e.target.value))}
        onPointerUp={e=>void render("png",Number(e.currentTarget.value))} onKeyUp={()=>void render("png")}/>
      <label>预览帧<input aria-label="预览帧" type="number" min="0" max={Math.max(0, durationFrames - 1)}
        value={frame} disabled={!confirmed || rendering}
        onChange={event => setFrame(Number(event.target.value))}/></label>
      <button type="button" disabled={!confirmed || !previewUrl || rendering || frame < 0 || frame >= durationFrames}
        onClick={() => void render("png")}>渲染单帧</button>
      <button type="button" disabled={!confirmed || !previewUrl || rendering || frame < 0 || frame >= durationFrames}
        onClick={() => void render("h264")}>渲染短片</button>
      {rendering && <span className="muted" role="status">正在渲染并独立复查…</span>}
    </div>
    {renderError && <div className="banner" role="alert">{renderError}</div>}
    {!rendered && <div className="native-preview">{rendering?"正在准备画面…":"暂无预览"}</div>}
    {rendered && <figure className="native-preview" key={rendered.id} data-revision={confirmed?.revision.id}>
      {rendered.format === "png"
        ? <img src={rendered.url} alt={`第 ${rendered.range[0]} 帧的原生预览`}/>
        : <video ref={player} src={rendered.url} controls playsInline preload="metadata"/>}
      <figcaption>第 {rendered.range[0]} 帧起 · 绑定 v{confirmed?.version} · 工程修改后须重新渲染</figcaption>
    </figure>}
    {state.error && <div className="banner" role="alert">{state.error}</div>}
    {!confirmed && !state.error && <p className="muted">正在读取工程字幕…</p>}
    {confirmed && !state.cues && !state.error && <p className="muted">字幕快照不可用。</p>}
    {confirmed && !!state.cues && !cues.length && <p className="muted">这个工程还没有字幕。</p>}
    {!!cues.length && <div className="cut-scroll">
      <div ref={track} className="cut-track">
        <div className="cut-ruler">{Array.from({length: steps}, (_, i) =>
          <span key={i}>{stamp(i * duration / steps).slice(0, -3)}</span>)}</div>
        <div className="cut-subs">{shown.map(cue =>
          <button key={cue.id} data-cue-id={cue.id} title={cue.text} aria-label={cue.text}
            data-dragging={state.gesture?.id === cue.id || undefined}
            style={{left: pct(cue.frames[0] / durationFrames), width: pct((cue.frames[1] - cue.frames[0]) / durationFrames)}}
            onPointerDown={e => grab(e, cue)} onPointerMove={dragMove}
            onPointerUp={e => release(e)} onPointerCancel={e => release(e, true)}
            onLostPointerCapture={e => release(e, true)}
            onKeyDown={e => keyMove(e, cue)}>
            <Captions/><span className="truncate">{cue.text}</span>
          </button>)}
        </div>
      </div>
    </div>}
    <footer>
      <span className="muted">拖动字幕，或聚焦后按 ← → 移动一帧（Shift 移动一秒）；松手或按键提交一次修改。预览绑定当前 revision，编辑后需重新渲染。</span>
    </footer>
  </section>;
}

