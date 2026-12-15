import { useEffect, useImperativeHandle, useRef, useState, type Ref, type ReactNode } from "react";
import { ArrowLeft, ArrowUpFromLine, Check, ChevronsLeftRight, Film, Import, Maximize, Pause, Play, RotateCcw,
  StepBack, StepForward, Volume2, VolumeX, LoaderCircle, LockKeyhole, AudioLines, Clapperboard } from "lucide-react";
import { isStill, terminal, type Asset, type Change, type Cursor, type Job, type Project } from "@ave/contracts";
import { previewAt, previewFrame, seekSeconds, sourceAt, selfReviewText, timecode, toFrame, toSeconds, versionOf, type LibraryState } from "@ave/client-sdk";
import { library } from "./library.js";
import { IconButton, type Run } from "./ui.js";

export type MonitorHandle = { pause(): Cursor; seek(n: number): void; review(n: number): void; toggle(): void; move(delta: number): void };
type Mode = "source" | "program" | "split";
const modes = { source: "原片", program: "成片", split: "对比" } as const;
const types = { add: "新增", remove: "移除", modify: "修改", track: "轨道", sequence: "序列" };
const clamp = (n: number, max: number) => Math.max(0, Math.min(n, Math.max(0, max - 1)));
const percent = (n: number) => (100 * n).toFixed(4) + "%";

function Ruler({ p, frame, seek, regions }: {
  p: Project; frame: number; seek(n: number): void; regions: ReturnType<typeof previewAt>["regions"];
}) {
  const { frames, fps, tracks } = p.timeline;
  const clips = tracks.filter(t => t.kind === "video" && !t.muted).flatMap(t => t.clips.filter(c => c.enabled));
  const step = Math.max(1, Math.ceil(frames / 6));
  const code = (n: number) => {
    const stamp = timecode(n, fps);
    if (frames < fps.num / fps.den * 60) return stamp.slice(6);
    if (frames < fps.num / fps.den * 3600) return stamp.slice(3, 8);
    return stamp.slice(0, 8);
  };
  return <div className="ruler">
    {frames > 0 && <>
      <div className="ticks" aria-hidden>
        {Array.from({ length: Math.ceil(frames / step) }, (_, i) => <span key={i}
          style={{ left: percent(i * step / frames) }}>{code(i * step)}</span>)}
      </div>
      <div className="spans" aria-hidden>
        {clips.map(c => <i key={c.id} style={{ left: percent(c.start / frames), width: percent((c.end - c.start) / frames) }}/>)}
        {p.changes.map((c, i) => <b key={i} style={{ left: percent(c.start / frames), width: percent((c.end - c.start) / frames) }}/>)}
      </div>
      {regions.map(({ job, range }) => <i key={job.id} className="rendered" aria-hidden
        style={{ left: percent(range.start / frames), width: percent((range.end - range.start) / frames) }}/>)}
      <i className="needle" style={{ left: percent(frame / Math.max(1, frames - 1)) }} aria-hidden/>
      <input aria-label="播放头" type="range" min="0" max={frames - 1} value={frame}
        onChange={event => seek(event.currentTarget.valueAsNumber)} aria-valuetext={timecode(frame, fps)}/>
    </>}
  </div>;
}

function Diff({ change: c, p, pick }: { change: Change; p: Project; pick(): void }) {
  return <button className="diff-row" onClick={pick}>
    <span className={"operation " + c.type}>{types[c.type]}</span>
    <span className="truncate">{c.name}</span><span className="track-label truncate">{c.track}</span>
    <code>{timecode(c.start, p.timeline.fps)} – {timecode(c.end, p.timeline.fps)}</code>
  </button>;
}

function Source({ asset, proxy, video, muted, loaded, failed }: {
  asset: Asset; proxy?: Job; video: React.RefObject<HTMLVideoElement | null>; muted: boolean; loaded(): void; failed(): void;
}) {
  const p = library.get().project!;
  const url = window.ave.media(proxy
    ? { kind: "job", id: proxy.id }
    : { kind: "source", project: p.id, revision: p.revision, asset: asset.id, rendition: "edit" });
  if (isStill(asset)) return <img src={url} alt={asset.name} onError={failed}/>;
  return <>
    <video ref={video} src={url} playsInline muted={muted} preload="auto"
      onLoadedMetadata={loaded} onError={failed} aria-label={proxy ? "原片代理" : "原片"}/>
    {!asset.info.video && <div className="sound"><AudioLines/>{asset.name}</div>}
  </>;
}

function ScreenNotice({ children }: { children: ReactNode }) {
  return <div className="screen-notice">{children}</div>;
}

export function Monitor({ openExport, ref, p, state, run, importFiles, accept, revise, back, tasks, busy }: {
  ref: Ref<MonitorHandle>; p: Project; state: LibraryState; run: Run; busy: boolean;
  openExport(): void; importFiles(): void; accept(): void; revise(): void; back(): void; tasks(): void;
}) {
  const { frames, fps, tracks } = p.timeline;
  const { jobs, decision } = state;
  const [frame, setFrame] = useState(clamp(p.cursor.frame, frames));
  const [playing, setPlaying] = useState(false);
  const playingJob = useRef<string>(undefined);
  const { job: preview, seconds, range, full, regions } = previewAt(p, jobs, frame, playing ? playingJob.current : undefined);
  const program = preview?.status === "succeeded" && !!preview.result?.qa;
  const rendering = full && !terminal(full.status);
  const [mode, setMode] = useState<Mode>(program || !p.assets.length ? "program" : "source");
  const [selection, setSelection] = useState(p.cursor.selection);
  const [split, setSplit] = useState(50);
  const [muted, setMuted] = useState(false);
  const [count, setCount] = useState(50);
  const [manual, setManual] = useState("");
  const [sourceError, setSourceError] = useState("");
  const [proxyError, setProxyError] = useState("");
  const [previewError, setPreviewError] = useState("");
  const screen = useRef<HTMLDivElement>(null);
  const a = useRef<HTMLVideoElement>(null);
  const b = useRef<HTMLVideoElement>(null);
  const mapped = sourceAt(p, frame);
  const asset = p.assets.find(s => s.id === manual) ?? mapped?.asset ?? (!frames ? p.assets[0] : undefined);
  const proxyJob = jobs.find(j => j.project === p.id && j.input.kind === "proxy" && j.input.asset === asset?.id &&
    (!terminal(j.status) || j.status === "succeeded"));
  const proxy = proxyJob?.status === "succeeded" ? proxyJob : undefined;
  const fallback = sourceError === asset?.id;
  const soundSource = mode === "source" || !program;
  const onTimeline = !manual && !!mapped;
  const sourceSeconds = onTimeline ? mapped.seconds : toSeconds(frame, fps);
  const visible = mode !== "program";
  const primary = mode === "source" ? a : b;
  const canPlay = !!frames && (mode === "source" ? !!asset && !isStill(asset) &&
    (!fallback || (!!proxy && proxyError !== proxy.id)) && !(onTimeline && mapped.clip.reverse)
    : program && previewError !== preview?.id);

  function position(video: HTMLVideoElement | null, seconds: number, tolerance = 1.5e-6) {
    const target = seekSeconds(seconds);
    if (video && video.readyState >= 1 && Number.isFinite(target) && Math.abs(video.currentTime - target) > tolerance)
      video.currentTime = target;
  }
  function pause(): Cursor {
    a.current?.pause(); b.current?.pause(); setPlaying(false);
    return { frame, selection };
  }
  function seek(value: number, ids?: number[]) {
    pause();
    const n = clamp(value, frames);
    setFrame(n);
    if (ids) setSelection(ids);
    if (!range || (n >= range.start && n < range.end))
      position(b.current, toSeconds(n - (range?.start ?? 0), fps));
    position(a.current, (!manual ? sourceAt(p, n)?.seconds : undefined) ?? toSeconds(n, fps));
  }
  function toggle() {
    if (playing) { pause(); return; }
    if (!canPlay || !primary.current) return;
    const local = mode === "source" ? undefined : range;
    if (frame === (local?.end ?? frames) - 1) seek(local?.start ?? 0);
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
    if (!playing) return;
    const master = primary.current;
    if (!master) { setPlaying(false); return; }
    const update = (t: number) => {
      let seconds = t;
      if (master === a.current && onTimeline && mapped.clip.speed > 0) {
        const start = toSeconds(mapped.clip.start, fps);
        seconds = start + (t - mapped.seconds) / mapped.clip.speed + toSeconds(frame - mapped.clip.start, fps);
      }
      const n = master === b.current ? previewFrame(p, seconds, range) : clamp(toFrame(seconds, fps), frames);
      if (master === a.current && onTimeline && n >= mapped.clip.end) {
        seek(n); return;
      }
      setFrame(n);
      if (n === (master === b.current && range ? range.end : frames) - 1) pause();
    };
    let handle = 0;
    const tick: VideoFrameRequestCallback = (_, metadata) => {
      update(metadata.mediaTime);
      if (!master.paused) handle = master.requestVideoFrameCallback(tick);
    };
    const onTime = () => { if (!master.videoWidth) update(master.currentTime); };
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
        if (source.paused && source.readyState >= 2) void source.play().catch(() => {});
      } else {
        source?.pause();
        if (source) source.playbackRate = 1;
        position(source, sourceSeconds);
      }
    }
    if (!playing) position(b.current, seconds);
  }, [frame, playing, visible, mode, program, asset?.id, sourceSeconds, seconds]);

  function display(m: Mode) {
    pause(); setManual(""); setMode(m);
  }
  function render() {
    display("program");
    run(async () => library.includeJob(await window.ave.call("job.preview", versionOf(p))));
  }
  function retry() {
    pause();
    run(async () => {
      const reply = await window.ave.call("job.preview", { ...versionOf(p), range });
      library.includeJob(reply);
      if (reply.id === preview?.id) { setPreviewError(""); b.current?.load(); }
    });
  }
  function makeProxy(asset: string) {
    pause();
    run(async () => {
      const reply = await window.ave.call("job.proxy", { ...versionOf(p), asset });
      library.includeJob(reply);
      if (reply.id === proxy?.id) { setProxyError(""); a.current?.load(); }
    });
  }
  const lastFailure = jobs.find(j => j.input.kind === "preview" && !j.input.range && j.revision === p.revision)?.error;
  const top = tracks.find(t => t.clips.some(c => selection.includes(c.id)));
  const accepted = decision?.choice === "accept";
  const blank = !frames && !p.assets.length;
  const fpsLabel = Number((fps.num / fps.den).toFixed(3)) + " fps";

  return <section className="monitor column" aria-label="审片监看">
    <div className="pane-head">
      <IconButton icon={ArrowLeft} label="返回项目列表" onClick={back}/>
      <div className="segment mini" role="group" aria-label="监看模式">
        {(Object.keys(modes) as Mode[]).map(m => <button key={m} aria-pressed={mode === m}
          disabled={m !== "program" && !p.assets.length} onClick={() => display(m)}>{modes[m]}</button>)}
      </div>
      <span className="grow"/>
      {range && mode !== "source" ?
        <button className="outline" disabled={busy} onClick={rendering ? tasks : render}>
          <Clapperboard/>{rendering ? "渲染进度" : "渲染全片"}
        </button> : p.assets.length > 0 && <select className="asset-select" aria-label="查看原片" value={manual}
        onChange={e => { pause(); setMode("source"); setManual(e.target.value); }}>
        <option value="">跟随时间线</option>
        {p.assets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>}
      <IconButton icon={ArrowUpFromLine} label="导出" disabled={busy || !p.timeline.frames} onClick={openExport}/>
      <span className="format">{p.timeline.width} × {p.timeline.height}  ·  {fpsLabel}</span>
    </div>

    <div ref={screen} className={"screen " + mode} data-testid="monitor">
      {program && <video ref={b} aria-label="成片预览" src={window.ave.media({ kind: "job", id: preview!.id })}
        preload="auto" muted={muted || soundSource} playsInline hidden={mode === "source"}
        onLoadedMetadata={() => position(b.current, seconds)}
        onError={() => { setPreviewError(preview!.id); if (mode !== "source") pause(); }} />}
      {visible && <div className="source-picture" style={mode === "split" ? { clipPath: "inset(0 " + (100 - split) + "% 0 0)" } : {}}>
        {asset ? <Source key={asset.id + (proxyError === proxy?.id ? proxyError : "")} asset={asset} proxy={fallback ? proxy : undefined} video={a} muted={muted || !soundSource}
          loaded={() => position(a.current, sourceSeconds)} failed={() => {
            if (fallback && proxy) setProxyError(proxy.id);
            else setSourceError(asset.id);
            if (mode === "source") pause();
          }}/>
          : <ScreenNotice>此处没有可对齐的原片</ScreenNotice>}
        {fallback && asset && (!proxy || proxyError === proxy.id) && <ScreenNotice>
          {proxyJob && !terminal(proxyJob.status) ? <button onClick={tasks}>{proxyJob.step}</button> : <>
            <span>{proxy ? "播放代理读取失败" : "当前格式无法直接播放"}</span>
            <button disabled={busy} onClick={() => makeProxy(asset.id)}>{proxy ? "重试代理" : "生成播放代理"}</button>
          </>}
        </ScreenNotice>}
      </div>}
      {range && mode !== "source" && <span className="mark local">局部预览 · #{range.start}–{range.end - 1}</span>}
      {mode === "split" && program && <>
        <span className="mark original">原片{fallback ? "代理" : ""}</span><span className="mark edited">成片</span>
        <span className="divider" style={{ left: split + "%" }}><ChevronsLeftRight size={16}/></span>
        <input type="range" aria-label="原片与成片分界" min="1" max="99" value={split} className="split-control"
          onChange={e => setSplit(e.currentTarget.valueAsNumber)}/>
      </>}
      {blank ? <ScreenNotice><Film size={30}/><span>导入视频、音频或图片开始剪辑</span>
        <button className="outline" onClick={importFiles}><Import/>导入素材</button></ScreenNotice>
      : mode !== "source" && !program ? <ScreenNotice>
        {rendering ? <><LoaderCircle className="spin"/><button onClick={tasks}>{preview!.step}</button></>
          : <><span>{lastFailure || (regions.length ? "播放头在局部预览之外" : frames ? "当前版本还没有成片预览" : "时间线暂无片段")}</span>
            {!!frames && <button onClick={render}><Clapperboard/>渲染预览</button>}</>}
        {!!regions.length && <button onClick={() => seek(regions[0].range.start)}>查看局部预览</button>}
      </ScreenNotice> : mode !== "source" && previewError === preview?.id && <ScreenNotice>
        <span>无法播放此版本</span>
        <button disabled={busy} onClick={retry}>重试预览</button>
      </ScreenNotice>}
      {mode === "source" && asset && <span className="mark original truncate">{fallback && proxy ? "代理 · " : ""}{asset.name}</span>}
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
        <IconButton icon={Maximize} label="全屏监看" onClick={() => run(() => screen.current!.requestFullscreen())}/>
      </div>
    </div>
    <Ruler p={p} frame={frame} seek={seek} regions={regions}/>
    <div className="change-title"><h2>时间线改动</h2><span>版本 {p.version}</span>
      {p.selfReview && <span data-verdict={p.selfReview}>{selfReviewText[p.selfReview]}</span>}<span className="grow"/>
      {top && <span>选中 {selection.length} 个片段</span>}
      {tracks.some(t => t.locked) && <span><LockKeyhole size={12}/> {tracks.filter(t => t.locked).length} 条轨道锁定</span>}
      {preview && program && <span title="独立全流解码">已复查 {preview.result!.qa!.decodedFrames} 帧</span>}
    </div>
    <div className="diff-list scroll" tabIndex={0} aria-label="改动明细">
      {!p.changes.length && <p className="muted">这条时间线还没有改动。</p>}
      {p.changes.slice(0, count).map((c, i) => <Diff key={i} p={p} change={c} pick={() => {
        const ids = tracks.filter(t => t.name === c.track).flatMap(t => t.clips.filter(item =>
          item.start === c.start && item.end === c.end).map(item => item.id));
        seek(c.start, ids);
      }}/>)}
      {p.changes.length > count && <button onClick={() => setCount(count + 50)}>查看更多改动</button>}
    </div>
    <footer className="decide">
      <button onClick={revise} disabled={!frames || busy}><RotateCcw/>回炉重修</button><span className="grow"/>
      <button className="primary" onClick={accept} disabled={!frames || busy || accepted}>
        <Check/>{accepted ? "已采纳" : "采纳此版"}
      </button>
    </footer>
  </section>;
}
