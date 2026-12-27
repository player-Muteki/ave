import { useEffect, useImperativeHandle, useRef, useState } from "react";
import { ArrowLeft, ArrowUpFromLine, Check, ChevronsLeftRight, Film, Import, Maximize, Pause, Play, RotateCcw, StepBack, StepForward, Volume2, VolumeX, LoaderCircle, LockKeyhole, AudioLines, Clapperboard } from "lucide-react";
import { IconButton } from "./ui.js";
const modes = { source: "原片", program: "成片", split: "对比" };
const types = { add: "新增", remove: "移除", modify: "修改", track: "轨道", sequence: "序列" };
const clamp = (n, max) => Math.max(0, Math.min(n, Math.max(0, max - 1)));
const percent = (n) => (100 * n).toFixed(4) + "%";
import { nativeCall, nativePreviewUrl } from "./native-data.js";
import { renderNativePreview } from "./cut/native-preview.js";
const toSeconds = (n, f) => n * f.den / f.num;
const toFrame = (s, f) => Math.floor(s * f.num / f.den + 1e-6);
function timecode(n, f) {
    const rate = Math.round(f.num / f.den), t = Math.floor(n / rate);
    return [Math.floor(t / 3600), Math.floor(t / 60) % 60, t % 60, n % rate].map(v => String(v).padStart(2, "0")).join(":");
}
function sourceAt(p, n) {
    for (const t of p.timeline.tracks) {
        if (t.muted || t.kind !== "video")
            continue;
        const clip = t.clips.find(c => c.enabled && n >= c.start && n < c.end);
        const asset = clip && p.assets.find(a => a.id === clip.assetId);
        if (asset)
            return { clip, asset, seconds: Number(clip.sourcePts[0]) * asset.tick + toSeconds(n - clip.start, p.timeline.fps) * clip.speed };
    }
}
function Ruler({ p, frame, seek, regions }) {
    const { frames, fps, tracks } = p.timeline;
    const clips = tracks.filter(t => t.kind === "video" && !t.muted).flatMap(t => t.clips.filter(c => c.enabled));
    const step = Math.max(1, Math.ceil(frames / 6));
    const code = (n) => {
        const stamp = timecode(n, fps);
        if (frames < fps.num / fps.den * 60)
            return stamp.slice(6);
        if (frames < fps.num / fps.den * 3600)
            return stamp.slice(3, 8);
        return stamp.slice(0, 8);
    };
    return <div className="ruler">
    {frames > 0 && <>
      <div className="ticks" aria-hidden>
        {Array.from({ length: Math.ceil(frames / step) }, (_, i) => <span key={i} style={{ left: percent(i * step / frames) }}>{code(i * step)}</span>)}
      </div>
      <div className="spans" aria-hidden>
        {clips.map(c => <i key={c.id} style={{ left: percent(c.start / frames), width: percent((c.end - c.start) / frames) }}/>)}
        {p.changes.map((c, i) => <b key={i} style={{ left: percent(c.start / frames), width: percent((c.end - c.start) / frames) }}/>)}
      </div>
      {regions.map(({ job, range }) => <i key={job.id} className="rendered" aria-hidden style={{ left: percent(range.start / frames), width: percent((range.end - range.start) / frames) }}/>)}
      <i className="needle" style={{ left: percent(frame / Math.max(1, frames - 1)) }} aria-hidden/>
      <input aria-label="播放头" type="range" min="0" max={frames - 1} value={frame} onChange={event => seek(event.currentTarget.valueAsNumber)} aria-valuetext={timecode(frame, fps)}/>
    </>}
  </div>;
}
function Diff({ change: c, p, pick }) {
    return <button className="diff-row" onClick={pick}>
    <span className={"operation " + c.type}>{types[c.type]}</span>
    <span className="truncate">{c.name}</span><span className="track-label truncate">{c.track}</span>
    <code>{timecode(c.start, p.timeline.fps)} – {timecode(c.end, p.timeline.fps)}</code>
  </button>;
}
function Source({ asset, proxy, video, muted, loaded, failed }) {
    const url = asset.url;
    return <>
    <video ref={video} src={url} playsInline muted={muted} preload="auto" onLoadedMetadata={loaded} onError={failed} aria-label={proxy ? "原片代理" : "原片"}/>
    {!asset.info.video && <div className="sound"><AudioLines />{asset.name}</div>}
  </>;
}
function ScreenNotice({ children }) {
    return <div className="screen-notice">{children}</div>;
}
export function TimelineMonitor({ p: project, run, openExport, accept, revise, back, importFiles, busy, tasks, ref }) {
    const [previous,setPrevious]=useState(null);
    useEffect(()=>{
        let live=true;
        if(project.revision.parent)run(async()=>{
            const old=JSON.parse(await nativeCall("native.project.snapshot",{project:project.id,revision:project.revision.parent}));
            if(live)setPrevious(old.sequence.tracks);
        });
        else setPrevious([]);
        return ()=>{live=false};
    },[project.id,project.revision.parent,run]);
    const changes = !previous ? [] : project.timeline.tracks.flatMap((t,i)=>{
      const before=new Map(previous.find(track=>track.id===t.id)?.clips?.map(c=>[c.id,c]));
      const removed=[...before.values()].filter(c=>!t.clips.some(now=>now.id===c.id));
      return [...t.clips,...removed].flatMap(clip=>{
        const prior=before.get(clip.id);
        if(prior&&prior!==clip&&JSON.stringify(prior)===JSON.stringify(clip.original))return [];

        const asset=project.assets.find(a=>a.id===clip.assetId);
        const item={type:prior===clip?"remove":prior?"modify":"add",name:asset?.name??clip.assetId,start:Number(clip.frames[0]),end:Number(clip.frames[1])};
        const rows=[{...item,track:t.name??"Video "+(i+1)}];
        if(asset?.info.audio&&t.linked)rows.push({...item,track:"Audio "+(i+1)});
        return rows;
      });
    });
    const p={...project,changes};
    const [preview, setPreview] = useState();
    const [rendering, setRendering] = useState(false);
    const [lastFailure, fail] = useState("");
    const { frames, fps, tracks } = p.timeline;
    const [frame, setFrame] = useState(clamp(p.cursor.frame, frames));
    const [playing, setPlaying] = useState(false);
    const playingJob = useRef(undefined);
    const range = preview && { start: preview.range[0], end: preview.range[1] };
    const regions = range ? [{ job: preview, range }] : [];
    const program = !!range && frame >= range.start && frame < range.end;
    const seconds = toSeconds(frame - (range?.start ?? 0), fps);
    const [mode, setMode] = useState(program || !p.assets.length ? "program" : "source");
    const [selection, setSelection] = useState(p.cursor.selection);
    const [split, setSplit] = useState(50);
    const [muted, setMuted] = useState(false);
    const [count, setCount] = useState(50);
    const [manual, setManual] = useState("");
    const [sourceError, setSourceError] = useState("");
    const [previewError, setPreviewError] = useState("");
    const screen = useRef(null);
    const a = useRef(null);
    const b = useRef(null);
    const mapped = sourceAt(p, frame);
    const asset = p.assets.find(s => s.id === manual) ?? mapped?.asset ?? (!frames ? p.assets[0] : undefined);
    const fallback = !!asset && sourceError === asset.id;
    const soundSource = mode === "source" || !program;
    const onTimeline = !manual && !!mapped;
    const sourceSeconds = onTimeline ? mapped.seconds : toSeconds(frame, fps);
    const visible = mode !== "program";
    const primary = mode === "source" ? a : b;
    const canPlay = !!frames && (mode === "source" ? !!asset &&
        !fallback && !(onTimeline && mapped.clip.reverse)
        : program && previewError !== preview?.id);
    function position(video, seconds, tolerance = 1.5e-6) {
        const target = Math.max(0, seconds);
        if (video && video.readyState >= 1 && Number.isFinite(target) && Math.abs(video.currentTime - target) > tolerance)
            video.currentTime = target;
    }
    function pause() {
        a.current?.pause();
        b.current?.pause();
        setPlaying(false);
        return { frame, selection };
    }
    function seek(value, ids) {
        pause();
        const n = clamp(value, frames);
        setFrame(n);
        if (ids)
            setSelection(ids);
        if (!range || (n >= range.start && n < range.end))
            position(b.current, toSeconds(n - (range?.start ?? 0), fps));
        position(a.current, (!manual ? sourceAt(p, n)?.seconds : undefined) ?? toSeconds(n, fps));
    }
    function toggle() {
        if (playing) {
            pause();
            return;
        }
        if (!canPlay || !primary.current)
            return;
        const local = mode === "source" ? undefined : range;
        if (frame === (local?.end ?? frames) - 1)
            seek(local?.start ?? 0);
        playingJob.current = mode === "source" ? undefined : preview?.id;
        run(async () => {
            await primary.current?.play();
            setPlaying(true);
        });
    }
    useImperativeHandle(ref, () => ({ pause, seek, toggle, move: delta => seek(frame + delta),
        review(n) { display("program"); seek(n); },
    }));
    useEffect(() => {
        if (!playing)
            return;
        const master = primary.current;
        if (!master) {
            setPlaying(false);
            return;
        }
        const update = (t) => {
            let seconds = t;
            if (master === a.current && onTimeline && mapped.clip.speed > 0) {
                const start = toSeconds(mapped.clip.start, fps);
                seconds = start + (t - mapped.seconds) / mapped.clip.speed + toSeconds(frame - mapped.clip.start, fps);
            }
            const n = master === b.current ? clamp(range.start + toFrame(seconds, fps), range.end) : clamp(toFrame(seconds, fps), frames);
            if (master === a.current && onTimeline && n >= mapped.clip.end) {
                seek(n);
                return;
            }
            setFrame(n);
            if (n === (master === b.current && range ? range.end : frames) - 1)
                pause();
        };
        let handle = 0;
        const tick = (_, metadata) => {
            update(metadata.mediaTime);
            if (!master.paused)
                handle = master.requestVideoFrameCallback(tick);
        };
        const onTime = () => { if (!master.videoWidth)
            update(master.currentTime); };
        const ended = () => pause();
        handle = master.requestVideoFrameCallback(tick);
        master.addEventListener("timeupdate", onTime);
        master.addEventListener("ended", ended);
        return () => {
            master.cancelVideoFrameCallback(handle);
            master.removeEventListener("timeupdate", onTime);
            master.removeEventListener("ended", ended);
        };
    }, [playing, mode, asset?.id, mapped?.clip.id, p.revision, mode === "source" ? undefined : preview?.id]);
    useEffect(() => {
        if (visible && (mode === "split" || !playing)) {
            const source = a.current;
            const speed = mapped?.clip.speed ?? 1;
            if (playing && source && mode === "split" && !mapped?.clip.reverse && speed >= .25 && speed <= 4) {
                source.playbackRate = speed;
                position(source, sourceSeconds, .055);
                if (source.paused && source.readyState >= 2)
                    void source.play().catch(() => { });
            }
            else {
                source?.pause();
                if (source)
                    source.playbackRate = 1;
                position(source, sourceSeconds);
            }
        }
        if (!playing)
            position(b.current, seconds);
    }, [frame, playing, visible, mode, program, asset?.id, sourceSeconds, seconds]);
    function display(m) {
        pause();
        setManual("");
        setMode(m);
    }
    async function render() {
        if (rendering)
            return;
        display("program");
        setRendering(true);
        fail("");
        setPreviewError("");
        try {
            setPreview(await renderNativePreview(nativeCall, nativePreviewUrl, {
                projectId: p.id, revision: p.revision.id, frame, format: "h264", fps: fps.num / fps.den, durationFrames: frames
            }));
        }
        catch (e) {
            fail(e.message);
        }
        finally {
            setRendering(false);
        }
    }
    const top = tracks.find(t=>t.clips.some(c=>selection.includes(c.id)));
    const accepted = false;
    const blank = !frames && !p.assets.length;
    const fpsLabel = Number((fps.num / fps.den).toFixed(3)) + " fps";
    return <section className="monitor column" aria-label="审片监看">
    <div className="pane-head">
      <IconButton icon={ArrowLeft} label="返回项目列表" onClick={back}/>
      <div className="segment mini" role="group" aria-label="监看模式">
        {Object.keys(modes).map(m => <button key={m} aria-pressed={mode === m} disabled={m !== "program" && !p.assets.length} onClick={() => display(m)}>{modes[m]}</button>)}
      </div>
      <span className="grow"/>
      {range && mode !== "source" ?
            <button className="outline" disabled={busy} onClick={rendering ? tasks : render}>
          <Clapperboard />{rendering ? "渲染进度" : "渲染预览"}
        </button> : p.assets.length > 0 && <select className="asset-select" aria-label="查看原片" value={manual} onChange={e => { pause(); setMode("source"); setManual(e.target.value); }}>
        <option value="">跟随时间线</option>
        {p.assets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>}
      <IconButton icon={ArrowUpFromLine} label="导出" disabled={busy || !p.timeline.frames} onClick={openExport}/>
      <span className="format">{p.timeline.width} × {p.timeline.height}  ·  {fpsLabel}</span>
    </div>

    <div ref={screen} className={"screen " + mode} data-testid="monitor">
      {program && <video ref={b} aria-label="成片预览" src={preview.url} preload="auto" muted={muted || soundSource} playsInline hidden={mode === "source"} onLoadedMetadata={() => position(b.current, seconds)} onError={() => { setPreviewError(preview.id); if (mode !== "source")
            pause(); }}/>}
      {visible && <div className="source-picture" style={mode === "split" ? { clipPath: "inset(0 " + (100 - split) + "% 0 0)" } : {}}>
          {asset ? <Source key={asset.id} asset={asset} video={a} muted={muted || !soundSource} loaded={() => position(a.current, sourceSeconds)} failed={() => {
                setSourceError(asset.id);
                if (mode === "source")
                    pause();
            }}/>
          : <ScreenNotice>此处没有可对齐的原片</ScreenNotice>}

        {fallback && asset && <ScreenNotice><span>当前格式无法直接播放</span><button onClick={render}>渲染预览</button></ScreenNotice>}
      </div>}
      {range && mode !== "source" && <span className="mark local">局部预览 · #{range.start}–{range.end - 1}</span>}
      {mode === "split" && program && <>
        <span className="mark original">原片{fallback ? "代理" : ""}</span><span className="mark edited">成片</span>
        <span className="divider" style={{ left: split + "%" }}><ChevronsLeftRight size={16}/></span>
        <input type="range" aria-label="原片与成片分界" min="1" max="99" value={split} className="split-control" onChange={e => setSplit(e.currentTarget.valueAsNumber)}/>
      </>}
      {blank ? <ScreenNotice><Film size={30}/><span>导入视频、音频或图片开始剪辑</span>
        <button className="outline" onClick={importFiles}><Import />导入素材</button></ScreenNotice>
            : mode !== "source" && !program ? <ScreenNotice>
        {rendering ? <><LoaderCircle className="spin"/><button onClick={tasks}>{"正在渲染"}</button></>
                    : <><span>{lastFailure || (regions.length ? "播放头在局部预览之外" : frames ? "当前版本还没有成片预览" : "时间线暂无片段")}</span>
            {!!frames && <button onClick={render}><Clapperboard />渲染预览</button>}</>}
        {!!regions.length && <button onClick={() => seek(regions[0].range.start)}>查看局部预览</button>}
      </ScreenNotice> : mode !== "source" && previewError === preview?.id && <ScreenNotice>
        <span>无法播放此版本</span>
        <button disabled={busy} onClick={render}>重试预览</button>
      </ScreenNotice>}
      {mode === "source" && asset && <span className="mark original truncate">{""}{asset.name}</span>}
    </div>

    <div className="transport">
      <code><strong>{timecode(frame, fps)}</strong><em> / {timecode(frames, fps)}</em></code>
      <div className="actions">
        <IconButton icon={StepBack} label="上一帧" disabled={!frame} onClick={() => seek(frame - 1)}/>
        <IconButton icon={playing ? Pause : Play} label={playing ? "暂停" : "播放"} disabled={!canPlay} onClick={toggle}/>
        <IconButton icon={StepForward} label="下一帧" disabled={frame + 1 >= frames} onClick={() => seek(frame + 1)}/>
      </div>
      <div className="actions right">
        <IconButton icon={muted ? VolumeX : Volume2} label={muted ? "开启声音" : "静音"} onClick={() => setMuted(!muted)}/>
        <IconButton icon={Maximize} label="全屏监看" onClick={() => run(() => screen.current.requestFullscreen())}/>
      </div>
    </div>
    <Ruler p={p} frame={frame} seek={seek} regions={regions}/>
    <div className="change-title"><h2>时间线改动</h2><span>版本 {p.version}</span>
      {top && <span>选中 {selection.length} 个片段</span>}
      {tracks.some(t => t.locked) && <span><LockKeyhole size={12}/> {tracks.filter(t => t.locked).length} 条轨道锁定</span>}
    </div>
    <div className="diff-list scroll" tabIndex={0} aria-label="改动明细">
      {!p.changes.length && <p className="muted">这条时间线还没有改动。</p>}
      {p.changes.slice(0, count).map((c, i) => <Diff key={i} p={p} change={c} pick={() => {
                const ids = tracks.filter(t => t.name === c.track).flatMap(t => t.clips.filter(item => item.start === c.start && item.end === c.end).map(item => item.id));
                seek(c.start, ids);
            }}/>)}
      {p.changes.length > count && <button onClick={() => setCount(count + 50)}>查看更多改动</button>}
    </div>
    <footer className="decide">
      <button onClick={revise} disabled={!frames || busy}><RotateCcw />回炉重修</button><span className="grow"/>
      <button className="primary" onClick={accept} disabled={!frames || busy || accepted}>
        <Check />{accepted ? "已采纳" : "采纳此版"}
      </button>
    </footer>
  </section>;
}
