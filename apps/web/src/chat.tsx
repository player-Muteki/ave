import { previousPreviews, type PreviewRef } from "./chat-preview.js";
import { VideoText, VideoAttachment, VideoPanel, type Clip, type OpenClip } from "./chat-video.js";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { PanelRight, Activity, Aperture, ArrowUp, Bot, Check, Ellipsis, X, ChevronDown, Clapperboard, Atom, ChevronRight, Plus,
  Square, Terminal, Copy, Reply } from "lucide-react";
import { ReviewFrames } from "./review.jsx";
import { terminal, type ChatMessage, type Job, type Project, type Prompt, type Review, type Result } from "@ave/contracts";
import { versionOf, reviewEvidence, type LibraryState } from "@ave/client-sdk";
import { IconButton, StatusLabel, clock, type Run } from "./ui.js";
import { useComposerFiles } from "./composer-files.js";
import { brand } from "./logos.js";
import { library } from "./library.js";

type Provider = { name: string; logo: string; remaining: number };
const providers = (window.ave as typeof window.ave & { providers?: Record<string, Provider> }).providers;
function ModelIcon({ provider, label }: { provider?: string; label?: string }) {
  const info = brand(provider, label);
  return info ? <span className="model-logo" aria-hidden="true" title={info.name}
    style={{ maskImage: `url(${JSON.stringify(info.logo)})` }}/> : <Aperture/>;
}

function FrameLinks({ frames, jump }: { frames: number[]; jump?(frame: number): void }) {
  return <div className="frame-links">观察帧 {frames.map((frame, i) => jump
    ? <button key={i} onClick={() => jump(frame)}>#{frame}</button> : <code key={i}>#{frame}</code>)}</div>;
}

function MessageActions({ item, reply, run }: { item: ChatMessage; reply(text: string): void; run: Run }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return <div className="message-actions">
    <IconButton label={copied ? "已复制" : "复制"} icon={copied ? Check : Copy} onClick={() => run(async () => {
      await navigator.clipboard.writeText(item.text);
      setCopied(true);
    })}/>
    <IconButton label="回复这条消息" icon={Reply} onClick={() => reply(item.text)}/>
    <time>{clock(item.at)}</time>
  </div>;
}

function Message({ item, state, jump, reply, run, open, preview }: { preview?: PreviewRef; open: OpenClip; reply(text: string): void; run: Run; item: ChatMessage; state: LibraryState; jump?(frame: number): void }) {
  const { text, kind, frames, tool, elapsedMs } = item;
  if (kind === "tool" && item.status === "succeeded" && !frames?.length) return null;
  if (kind === "tool") return <details className="trace">
    <summary><Terminal/><span className="truncate">{tool}</span>
      {!!frames?.length && <span>{frames.length} 帧</span>}
      <span className="grow"/>{elapsedMs !== undefined && <code>{elapsedMs < 1000 ? elapsedMs + " ms" : (elapsedMs / 1000).toFixed(1) + " s"}</code>}
      <StatusLabel value={item.status}/><ChevronDown className="expand"/>
    </summary>
    <div className="trace-content"><code>{text}</code>{!!frames?.length && <FrameLinks frames={frames}/>}</div>
  </details>;
  if (kind === "review") {
    const evidence = reviewEvidence(item, state.reviews);
    return <details className="trace evidence">
      <summary><Clapperboard/><span>{text.split("\n")[0]}</span><span className="grow"/><ChevronDown className="expand"/></summary>
      <div className="trace-content">
        {evidence && <img loading="lazy" src={window.ave.media({ kind: "review", id: evidence.id })} alt="本轮自审回看帧"/>}
        {!!frames?.length && <FrameLinks frames={evidence?.frames ?? frames}
          jump={evidence?.revision && evidence.revision === state.project?.revision ? jump : undefined}/>}
        {evidence?.notes ? <Notes notes={evidence.notes}/> : <p>{text.split("\n").slice(1).join("\n")}</p>}
      </div>
    </details>;
  }
  const split = kind === "user" && text.startsWith("> ") ? text.indexOf("\n\n") : -1;
  return <article className={"message " + kind} aria-label={kind === "user" ? "你" : kind === "assistant" ? "AVE" : "工作站"}>
    {kind !== "user" && kind !== "assistant" && <header><Bot/><strong>工作站</strong></header>}
    {kind === "user" && <ReviewFrames item={item}/>}
    <div className="prose" dir="auto">{split < 0 ? <VideoText text={text} project={state.project} open={open}/> : <>
      <blockquote>{text.slice(0, split).replace(/^> /gm, "")}</blockquote><VideoText text={text.slice(split + 2)} project={state.project} open={open}/>
    </>}</div>
    <VideoAttachment item={item} open={open} state={state} preview={item.preview ?? preview} run={run}/>
    <MessageActions item={item} reply={reply} run={run}/>
  </article>;
}

function Notes({ notes }: { notes: NonNullable<Review["notes"]> }) {
  const labels = { rhythm: "节奏", continuity: "衔接", light: "光影", captions: "字幕", audio: "声音" };
  return <dl>{(Object.keys(labels) as (keyof typeof labels)[]).map(key =>
    <div key={key}><dt>{labels[key]}</dt><dd>{notes[key]}</dd></div>)}</dl>;
}

export function Approval({ job, stale, run }: { job: Job; stale: boolean; run: Run }) {
  if (job.status !== "waiting" || !job.approval) return null;
  const expired = job.approval.expiresAt <= Date.now();
  const decide = (allow: boolean) => run(() => window.ave.call("job.approve", {
    job: job.id, digest: job.approval!.digest, allow,
  }));
  return <div className="approval">
    <strong>{job.step}</strong>
    <p>{job.approval.summary}</p>
    {(stale || expired) && <p>{stale ? "工程版本已变化，请重新提交。" : "审批已过期，请重新提交。"}</p>}
    <div className="actions">
      <button className="outline" onClick={() => decide(false)}>驳回</button>
      <button className="primary" disabled={stale || expired} onClick={() => decide(true)}>
        {job.input.kind === "worker" ? "批准外发" : "批准导出"}
      </button>
    </div>
  </div>;
}

type Effort = NonNullable<Prompt["thinking"]>;
const effortLabels: Record<Effort, string> = {
  off: "关闭", minimal: "最低", low: "低", medium: "中", high: "高", xhigh: "超高", max: "最高",
};

function EffortMenu({ levels, value, choose }: {
  levels: Effort[]; value: Effort | undefined; choose(level: Effort | undefined): void;
}) {
  const [position, setPosition] = useState<"left" | "above">();
  function show(element: HTMLElement) {
    setPosition(element.getBoundingClientRect().left > 160 ? "left" : "above");
  }
  return <div className="effort" onPointerEnter={e => {
    if (e.pointerType === "mouse") show(e.currentTarget);
  }} onPointerLeave={e => {
    if (e.pointerType === "mouse" && !e.currentTarget.contains(document.activeElement)) setPosition(undefined);
  }} onBlur={e => {
    if (!e.currentTarget.contains(e.relatedTarget)) setPosition(undefined);
  }}>
    <button type="button" aria-expanded={!!position} onClick={e => show(e.currentTarget)}>
      <Atom/>推理强度<span>{value ? effortLabels[value] : "自动"}</span><ChevronRight/>
    </button>
    {position && <div className={"compose-menu efforts " + position} role="group" aria-label="推理强度">
      {[undefined, ...levels].map(level => <button type="button" key={level ?? "auto"}
        aria-pressed={level === value} onClick={() => choose(level)}>
        {level ? effortLabels[level] : "自动"}{level === value && <Check/>}
      </button>)}
    </div>}
  </div>;
}

export function Chat({ closeLast, active, p, state, run, send, settings, fork, jump, catalog, model, setModel, busy }: {
  active: boolean; p: Project; state: LibraryState; run: Run; busy: boolean;
  send(prompt: Prompt, source?: Project): Promise<void>; closeLast(): void; settings(): void; fork(): void; jump?(frame: number): void;
  catalog?: Result<"model.catalog">; model: string; setModel(id: string): void;
}) {
  const [clip, setClip] = useState<Clip>();
  const [lastClip, rememberClip] = useState<Clip | undefined>(clip);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const open: OpenClip = (video, button) => { trigger.current = button; rememberClip({...video,historyOpen:undefined}); setClip(video); };
  const close = useCallback(() => { setClip(undefined); trigger.current?.focus({preventScroll:true}); }, []);
  useEffect(() => { if (!active) setClip(undefined); }, [active]);
  const models = catalog?.models ?? [];
  const preferred = catalog?.preferred;
  const selected = models.find(m => m.id === (model || preferred || catalog?.automatic));
  const [efforts, setEfforts] = useState<Record<string, Effort | undefined>>({});
  const levels = selected?.thinkingLevels ?? [];
  const thinking = levels.find(level => level === efforts[selected?.id ?? ""]);
  const provider = brand(selected?.provider, selected?.label);
  const sample = selected && providers?.[selected.provider];
  const remaining = catalog?.subscription ? sample?.remaining ??
    (selected?.provider === "openai-codex" ? catalog.codexRemaining : undefined) : undefined;
  const draftKey = "ave.draft." + p.activeBranch;
  const [draft, setDraft] = useState(() => sessionStorage.getItem(draftKey) ?? "");
  const replyKey = draftKey + ".reply";
  const [quote, setQuote] = useState(() => sessionStorage.getItem(replyKey) ?? "");
  function reply(text: string) {
    const excerpt = text.length > 300 ? text.slice(0, 300) + "…" : text;
    setQuote(excerpt);
    if (excerpt) sessionStorage.setItem(replyKey, excerpt);
    else sessionStorage.removeItem(replyKey);
    field.current?.focus();
  }
  const modeKey = "ave.mode." + p.activeBranch;
  const mode = sessionStorage.getItem(modeKey) === "plan" ? "plan" : "edit";
  const [sending, setSending] = useState(false);
  const feed = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const stick = useRef(true);
  const { turn, messages, more } = state.conversation;
  const previous = previousPreviews(p, messages, state.reviews, state.jobs);
  const running = !!turn && !terminal(turn.status);
  const tabKey = (id: string) => "ave.tab.closed." + p.id + "." + id;
  const tabs = p.branches.filter(b => b.id === p.activeBranch || (!sessionStorage.getItem(tabKey(b.id))));
  const branchMenu = useRef<HTMLDivElement>(null);
  function selectBranch(id: string, closeCurrent = false) {
    branchMenu.current?.hidePopover();
    if (id === p.activeBranch) return field.current?.focus();
    run(async () => {
      const next = await window.ave.call("branch.switch", { ...versionOf(p), branch: id });
      if (closeCurrent) sessionStorage.setItem(tabKey(p.activeBranch), "1");
      library.adopt(next);
    });
  }
  const activeTab = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    sessionStorage.removeItem(tabKey(p.activeBranch));
    const tab = activeTab.current;
    if (!tab?.parentElement) return;
    const reveal = () => tab.scrollIntoView({ block: "nearest", inline: "nearest" });
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(tab.parentElement);
    return () => observer.disconnect();
  }, [p.activeBranch]);
  const waiting = state.jobs.find(j => j.status === "waiting" && j.branch === p.activeBranch);
  const files = useComposerFiles(p, run, busy || sending || running);
  const canSubmit = (draft.trim() || files.hasFiles) && !sending && !busy;
  const [menu, setMenu] = useState<"model" | "usage">();
  const controls = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const close = (e: Event) => { if (!controls.current?.contains(e.target as Node)) setMenu(undefined); };
    document.addEventListener("pointerdown", close);
    document.addEventListener("focusin", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("focusin", close);
    };
  }, [menu]);
  useLayoutEffect(() => {
    const node = feed.current;
    if (node && stick.current) node.scrollTop = node.scrollHeight;
  }, [messages, turn?.status, waiting?.id]);
  useEffect(() => {
    const focus = () => field.current?.focus();
    window.addEventListener("ave:focus", focus);
    return () => window.removeEventListener("ave:focus", focus);
  }, []);
  function change(value: string) {
    setDraft(value);
    if (value) sessionStorage.setItem(draftKey, value);
    else sessionStorage.removeItem(draftKey);
  }
  function submit() {
    if (!canSubmit) return;
    setSending(true);
    run(async () => {
      try {
        const text = files.text(quote ? "> " + quote.replaceAll("\n", "\n> ") + "\n\n" + draft : draft);
        if (running) await window.ave.call("chat.steer", { turn: turn.id, text });
        else await send({ text, mode, model: model || undefined, ...(thinking ? { thinking } : {}) }, await files.prepare?.());
        files.clear();
        reply("");
        stick.current = true;
        change("");
      } finally { setSending(false); field.current?.focus(); }
    });
  }
  return <><section className="chat column" aria-label="剪辑对话">
    <div className="chat-tabs">
      <nav aria-label="对话标签">
        {tabs.map((branch, i) => {
          const active = branch.id === p.activeBranch;
          const neighbor = tabs[i + 1] ?? tabs[i - 1];
          return <div className="chat-tab" key={branch.id} ref={active ? activeTab : undefined}>
            <button className="tab-title" title={branch.name}
              aria-current={active ? "page" : undefined} disabled={!active && busy}
              onClick={() => selectBranch(branch.id)}>
              {active && running && <Activity className="tab-activity" aria-label="处理中"/>}
              <ModelIcon provider={selected?.provider} label={selected?.label}/>
              <span className="truncate">{branch.name}</span>
            </button>
            {active && <IconButton className="tab-close" icon={X} label={"关闭标签 " + branch.name}
              disabled={busy} onClick={() => neighbor ? selectBranch(neighbor.id, true) : closeLast()}/>}
          </div>;
        })}
      </nav>
        <IconButton icon={Plus} label="新建分支" disabled={busy} onClick={fork}/>
        <IconButton icon={Ellipsis} label="所有对话" popoverTarget="branch-list" aria-haspopup="true"/>
        <IconButton icon={PanelRight} label={clip?"收起视频侧栏":"展开视频侧栏"} aria-expanded={!!clip}
          onClick={()=>clip ? close() : lastClip ? setClip(lastClip) : setClip({name:"",url:""})}/>
        <div id="branch-list" ref={branchMenu} popover="auto">
          {p.branches.map(b => <button key={b.id} disabled={busy} onClick={() => selectBranch(b.id)}>
            <span className="truncate">{b.name}</span>{b.id === p.activeBranch && <Check aria-hidden/>}
          </button>)}
        </div>
    </div>
    {turn && !running && turn.status !== "succeeded" && <StatusLabel value={turn.status}/>}
    <div className="chat-feed scroll" ref={feed} tabIndex={0} aria-label="对话记录"
      onScroll={e => { const el = e.currentTarget; stick.current = el.scrollHeight - el.clientHeight - el.scrollTop < 64; }}>
      {more && <button className="older" onClick={() => run(() => library.more("chat"))}>加载较早的消息</button>}
      {!messages.length && <div className="first-message">
        <h2><span aria-hidden="true">👋</span> {p.assets.length ? "这段素材想怎么剪？" : "Hi!今天有什么好想法吗？"}</h2>
      </div>}
      {messages.map(item => <Message open={open} preview={previous.get(item.id)} key={item.id} item={item} state={state} jump={jump} run={run} reply={reply}/>)}
      {turn?.error && <p role="alert" className="error">{turn.error}</p>}
      {state.moreReviews && <button onClick={() => run(() => library.more("reviews"))}>加载较早的回看帧</button>}
    </div>
    {waiting && <Approval job={waiting} stale={p.version !== waiting.version} run={run}/>}
    <form className="composer" onSubmit={e => { e.preventDefault(); submit(); }}>
      {quote && <div className="reply-preview"><Reply size={15}/><span className="truncate">{quote}</span>
        <IconButton icon={X} label="取消回复" onClick={() => reply("")}/>
      </div>}
      {files.attachments}
      <textarea id="chat-draft" aria-label={running ? "中途纠偏" : "剪辑指令"} rows={2} ref={field} maxLength={64000}
        value={draft} onChange={e => change(e.target.value)}
        placeholder={running ? "补充指令，纠正正在进行的剪辑…" : "写下你想改的地方…"}
        onKeyDown={e => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
            e.preventDefault(); submit();
          }
        }}/>
      <div className="compose-controls" ref={controls} onClick={e => {
        if (!(e.target as Element).closest(".compose-menu, [aria-expanded]")) setMenu(undefined);
      }} onKeyDown={e => {
        if (menu && e.key === "Escape") {
          controls.current?.querySelector<HTMLButtonElement>('[aria-expanded="true"]')?.focus();
          setMenu(undefined);
        }
      }}>
        {files.picker}
        {(running ? turn.mode : mode) === "plan" && <span>仅查看</span>}
        <span className="grow"/>
        <button className="model" type="button" aria-label="模型" disabled={running} aria-expanded={menu === "model"}
          onClick={() => models.length ? setMenu(menu === "model" ? undefined : "model") : settings()}>
          <ModelIcon provider={selected?.provider} label={selected?.label}/><span className="truncate">{selected?.label ?? "选择模型"}</span>
          {levels.length > 0 && <span>{thinking ? effortLabels[thinking] : "自动"}</span>}<ChevronDown/>
        </button>
        {menu === "model" && <div className="compose-menu models">
          <div className="model-list">
            {[{ id: "", label: "自动" }, ...models].map(m => <button type="button" key={m.id} aria-pressed={model === m.id}
              onClick={() => { setModel(m.id); setMenu(undefined); field.current?.focus(); }}>
              <ModelIcon label={m.label} provider={"provider" in m ? m.provider : catalog?.models.find(item => item.id === catalog.automatic)?.provider}/>
              <span className="truncate">{m.label}</span>{model === m.id && <Check/>}
            </button>)}
          </div>
          {selected && levels.length > 0 && <EffortMenu key={selected.id} levels={levels} value={thinking}
            choose={level => {
              setEfforts(previous => ({ ...previous, [selected.id]: level }));
              setMenu(undefined);
              field.current?.focus();
            }}/>}
        </div>}
        <button type="button" className="usage-toggle" aria-label="账户剩余用量" aria-expanded={menu === "usage"}
          onClick={() => setMenu(menu === "usage" ? undefined : "usage")}>
          <span style={{background: "conic-gradient(var(--muted) " + (remaining ?? 0) + "%, var(--stroke) 0)"}}/>
        </button>
        {menu === "usage" && <div className="compose-menu usage-panel">
          <header><ModelIcon provider={selected?.provider} label={selected?.label}/>{provider?.name ?? selected?.label ?? "账户用量"}
            {sample && <small>模拟</small>}</header>
          {remaining !== undefined ? <>
            <div>剩余用量<strong>{remaining}%</strong></div>
            <progress aria-label="剩余用量" value={remaining} max={100}/>
          </> : <span>{catalog?.subscription || selected ? "暂无用量数据" : "请先登录"}</span>}
        </div>}
        {!running && files.voice}
        {running && <button className="icon stop" type="button" title="停止剪辑" aria-label="停止剪辑"
          onClick={() => run(() => window.ave.call("chat.stop", { turn: turn.id }))}><Square size={13}/></button>}
        <button disabled={!canSubmit} className="send primary" type="submit" title={running ? "插话" : undefined} aria-label={running ? "插话" : "发送"}>
          <ArrowUp/>
        </button>
      </div>
    </form>
  </section>
  {active && clip && <VideoPanel key={clip.url + clip.name + (clip.historyOpen??0)} open={open} clip={clip} close={close} quote={reply} project={p} model={model}/>}
  </>;
}
