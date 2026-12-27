import {ClipReview,ReviewFrames} from "./review.jsx";
import {VersionBadge} from "./cut/versions.jsx";
import {CirclePlay,History} from "lucide-react";
function Link({clip,open}) {
  const menu=useRef(null);
  return <><button className="clip-link" title={clip.name} onContextMenu={e=>{
    e.preventDefault();const el=menu.current;
    el.style.left=Math.min(innerWidth-180,e.clientX)+"px";el.style.top=Math.min(innerHeight-60,e.clientY)+"px";el.showPopover();
  }} onClick={e => open(clip, e.currentTarget)}>
    <CirclePlay size={16}/><span className="truncate">{clip.name}</span>
  </button><button className="version-badge" title="查看版本历史" onClick={e=>open({...clip,historyOpen:Date.now()},e.currentTarget)}><VersionBadge clip={clip}/></button>
  <div className="version-menu" popover="auto" ref={menu}><button onClick={e=>{menu.current?.hidePopover();open({...clip,historyOpen:Date.now()},e.currentTarget)}}><History/>查看版本历史</button></div></>;
}
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { PanelRight, Activity, Aperture, ArrowUp, Bot, Check, Ellipsis, X, ChevronDown, Clapperboard, Atom, ChevronRight, Plus, Square, Terminal, Copy, Reply } from "lucide-react";
import { IconButton, StatusLabel, clock } from "./ui.js";
import { brand } from "./logos.js";
import { Reply as RichReply } from "./chat-render.jsx";
import { Mic, Paperclip } from "lucide-react";
const nav = { link: url => { if (confirm("打开链接？ " + url))
        window.ave.openWeb(url).catch(e => alert(e.message)); } };
const providers = window.ave.providers;
function ModelIcon({ provider, label }) {
    const info = brand(provider, label);
    return info ? <span className="model-logo" aria-hidden="true" title={info.name} style={{ maskImage: `url(${JSON.stringify(info.logo)})` }}/> : <Aperture />;
}
function FrameLinks({ frames, jump }) {
    return <div className="frame-links">观察帧 {frames.map((frame, i) => jump
            ? <button key={i} onClick={() => jump(frame)}>#{frame}</button> : <code key={i}>#{frame}</code>)}</div>;
}
function MessageActions({ item, reply, run }) {
    const [copied, setCopied] = useState(false);
    useEffect(() => {
        if (!copied)
            return;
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
function Message({ item, state, jump, reply, run, open, preview }) {
    const { text, kind, frames, tool, elapsedMs } = item;
    if (kind === "tool" && item.status === "succeeded" && !frames?.length)
        return null;
    if (kind === "tool")
        return <details className="trace">
    <summary><Terminal /><span className="truncate">{tool}</span>
      {!!frames?.length && <span>{frames.length} 帧</span>}
      <span className="grow"/>{elapsedMs !== undefined && <code>{elapsedMs < 1000 ? elapsedMs + " ms" : (elapsedMs / 1000).toFixed(1) + " s"}</code>}
      <StatusLabel value={item.status}/><ChevronDown className="expand"/>
    </summary>
    <div className="trace-content"><code>{text}</code>{!!frames?.length && <FrameLinks frames={frames}/>}</div>
  </details>;
    const split = kind === "user" && text.startsWith("> ") ? text.indexOf("\n\n") : -1;
    return <article className={"message " + kind} aria-label={kind === "user" ? "你" : kind === "assistant" ? "AVE" : "工作站"}>
    {kind !== "user" && kind !== "assistant" && <header><Bot /><strong>工作站</strong></header>}
    {kind==="user"&&<ReviewFrames item={item}/>}
    <div className="prose" dir="auto">{kind === "assistant" ? <RichReply text={text} running={item.status === "running"} nav={nav}/> : split < 0 ? text.split("\n").map((line,i)=>{
       const a=state.project.assets.find(a=>line==="📎 "+a.name);
       return <span key={i}>{i>0&&"\n"}{a?<Link clip={{...a,branch:state.project.activeBranch}} open={open}/>:line}</span>;
    }) : <><blockquote>{text.slice(0, split).replace(/^> /gm, "")}</blockquote>{text.slice(split + 2)}</>}</div>
    <MessageActions item={item} reply={reply} run={run}/>
  </article>;
}
const effortLabels = {
    off: "关闭", minimal: "最低", low: "低", medium: "中", high: "高", xhigh: "超高", max: "最高",
};
function EffortMenu({ levels, value, choose }) {
    const [position, setPosition] = useState();
    function show(element) {
        setPosition(element.getBoundingClientRect().left > 160 ? "left" : "above");
    }
    return <div className="effort" onPointerEnter={e => {
            if (e.pointerType === "mouse")
                show(e.currentTarget);
        }} onPointerLeave={e => {
            if (e.pointerType === "mouse" && !e.currentTarget.contains(document.activeElement))
                setPosition(undefined);
        }} onBlur={e => {
            if (!e.currentTarget.contains(e.relatedTarget))
                setPosition(undefined);
        }}>
    <button type="button" aria-expanded={!!position} onClick={e => show(e.currentTarget)}>
      <Atom />推理强度<span>{value ? effortLabels[value] : "自动"}</span><ChevronRight />
    </button>
    {position && <div className={"compose-menu efforts " + position} role="group" aria-label="推理强度">
      {[undefined, ...levels].map(level => <button type="button" key={level ?? "auto"} aria-pressed={level === value} onClick={() => choose(level)}>
        {level ? effortLabels[level] : "自动"}{level === value && <Check />}
      </button>)}
    </div>}
  </div>;
}
export function Chat({ closeLast, active, p, state, run, send, settings, fork, catalog, model, setModel, busy, select, morePage, files, changeFiles, add, watch }) {
    const [clip, setClip] = useState();
    const [lastClip, rememberClip] = useState(clip);
    const trigger = useRef(null);
    const open = (video, button) => { trigger.current = button; rememberClip({ ...video, historyOpen: undefined }); setClip(video); };
    const close = useCallback(() => { setClip(undefined); trigger.current?.focus({ preventScroll: true }); }, []);
    useEffect(() => { if (!active)
        setClip(undefined); }, [active]);
    const models = catalog?.models ?? [];
    const preferred = catalog?.preferred;
    const selected = models.find(m => m.id === (model || preferred || catalog?.automatic));
    const [efforts, setEfforts] = useState({});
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
    function reply(text) {
        const excerpt = text.length > 300 ? text.slice(0, 300) + "…" : text;
        setQuote(excerpt);
        if (excerpt)
            sessionStorage.setItem(replyKey, excerpt);
        else
            sessionStorage.removeItem(replyKey);
        field.current?.focus();
    }
    const modeKey = "ave.mode." + p.activeBranch;
    const mode = sessionStorage.getItem(modeKey) === "plan" ? "plan" : "edit";
    const [sending, setSending] = useState(false);
    const feed = useRef(null);
    const field = useRef(null);
    const stick = useRef(true);
    const { turn, messages, more } = state.conversation;
    const running = turn && ["running", "queued", "waiting"].includes(turn.status);
    const tabKey = (id) => "ave.tab.closed." + p.id + "." + id;
    const tabs = p.branches.filter(b => b.id === p.activeBranch || (!sessionStorage.getItem(tabKey(b.id))));
    const branchMenu = useRef(null);
    function selectBranch(id, closeCurrent = false) {
        branchMenu.current?.hidePopover();
        if (id === p.activeBranch)
            return field.current?.focus();
        run(async () => {
            if (closeCurrent)
                sessionStorage.setItem(tabKey(p.activeBranch), "1");
            select(id);
        });
    }
    const activeTab = useRef(null);
    useLayoutEffect(() => {
        sessionStorage.removeItem(tabKey(p.activeBranch));
        const tab = activeTab.current;
        if (!tab?.parentElement)
            return;
        const reveal = () => tab.scrollIntoView({ block: "nearest", inline: "nearest" });
        reveal();
        const observer = new ResizeObserver(reveal);
        observer.observe(tab.parentElement);
        return () => observer.disconnect();
    }, [p.activeBranch]);
    const disabled = busy || sending || running;
    const canSubmit = !disabled && !!(draft.trim() || files.length);
    const [menu, setMenu] = useState();
    const controls = useRef(null);
    useEffect(() => {
        if (!menu)
            return;
        const close = (e) => { if (!controls.current?.contains(e.target))
            setMenu(undefined); };
        document.addEventListener("pointerdown", close);
        document.addEventListener("focusin", close);
        return () => {
            document.removeEventListener("pointerdown", close);
            document.removeEventListener("focusin", close);
        };
    }, [menu]);
    useLayoutEffect(() => {
        const node = feed.current;
        if (node && stick.current)
            node.scrollTop = node.scrollHeight;
    }, [messages, turn?.status]);
    useEffect(() => {
        const focus = () => field.current?.focus();
        window.addEventListener("ave:focus", focus);
        return () => window.removeEventListener("ave:focus", focus);
    }, []);
    function change(value) {
        setDraft(value);
        if (value)
            sessionStorage.setItem(draftKey, value);
        else
            sessionStorage.removeItem(draftKey);
    }
    function submit() {
        if (!canSubmit)
            return;
        setSending(true);
        run(async () => {
            try {
                const text = quote ? "> " + quote.replaceAll("\n", "\n> ") + "\n\n" + draft : draft;
                await send({ text: [...files.map(f => "📎 " + f.name), text].filter(Boolean).join("\n"), mode, model: model || undefined, ...(thinking ? { thinking } : {}) });
                reply("");
                stick.current = true;
                change("");
            }
            finally {
                setSending(false);
                field.current?.focus();
            }
        });
    }
    return <><section className="chat column" aria-label="剪辑对话">
    <div className="chat-tabs">
      <nav aria-label="对话标签">
        {tabs.map((branch, i) => {
            const active = branch.id === p.activeBranch;
            const neighbor = tabs[i + 1] ?? tabs[i - 1];
            return <div className="chat-tab" key={branch.id} ref={active ? activeTab : undefined}>
            <button className="tab-title" title={branch.name} aria-current={active ? "page" : undefined} disabled={!active && busy} onClick={() => selectBranch(branch.id)}>
              {active && running && <Activity className="tab-activity" aria-label="处理中"/>}
              <ModelIcon provider={selected?.provider} label={selected?.label}/>
              <span className="truncate">{branch.name}</span>
            </button>
            {active && <IconButton className="tab-close" icon={X} label={"关闭标签 " + branch.name} disabled={busy} onClick={() => neighbor ? selectBranch(neighbor.id, true) : closeLast()}/>}
          </div>;
        })}
      </nav>
        <IconButton icon={Plus} label="新建分支" disabled={busy} onClick={fork}/>
        <IconButton icon={Ellipsis} label="所有对话" popoverTarget="branch-list" aria-haspopup="true"/>
        <IconButton icon={PanelRight} label={clip ? "收起视频侧栏" : "展开视频侧栏"} aria-expanded={!!clip} onClick={() => clip ? close() : lastClip ? setClip(lastClip) : setClip({ name: "", url: "" })}/>
        <div id="branch-list" ref={branchMenu} popover="auto">
          {p.branches.map(b => <button key={b.id} disabled={busy} onClick={() => selectBranch(b.id)}>
            <span className="truncate">{b.name}</span>{b.id === p.activeBranch && <Check aria-hidden/>}
          </button>)}
        </div>
    </div>
    {turn && !running && turn.status !== "succeeded" && <StatusLabel value={turn.status}/>}
    <div className="chat-feed scroll" ref={feed} tabIndex={0} aria-label="对话记录" onScroll={e => { const el = e.currentTarget; stick.current = el.scrollHeight - el.clientHeight - el.scrollTop < 64; }}>
      {more && <button className="older" onClick={() => run(() => morePage())}>加载较早的消息</button>}
      {!messages.length && <div className="first-message">
        <h2><span aria-hidden="true">👋</span> {p.assets.length ? "这段素材想怎么剪？" : "Hi!今天有什么好想法吗？"}</h2>
      </div>}
      {messages.map(item => <Message open={open} key={item.id} item={item} state={state} run={run} reply={reply}/>)}
      {turn?.error && <p role="alert" className="error">{turn.error}</p>}
    </div>
    <form className="composer" onSubmit={e => { e.preventDefault(); submit(); }}>
      {quote && <div className="reply-preview"><Reply size={15}/><span className="truncate">{quote}</span>
        <IconButton icon={X} label="取消回复" onClick={() => reply("")}/>
      </div>}
      {files.length > 0 && <div className="attachments">
      {files.map(file => <div key={file.token} title={file.name}>
        <Paperclip size={15}/><span className="truncate">{file.name}</span>
        <IconButton disabled={disabled} label={"移除 " + file.name} icon={X} onClick={() => changeFiles(files.filter(f => f !== file))}/>
      </div>)}
    </div>}
      <textarea id="chat-draft" aria-label={running ? "中途纠偏" : "剪辑指令"} rows={2} ref={field} maxLength={64000} value={draft} onChange={e => change(e.target.value)} placeholder={running ? "补充指令，纠正正在进行的剪辑…" : "写下你想改的地方…"} onKeyDown={e => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                submit();
            }
        }}/>
      <div className="compose-controls" ref={controls} onClick={e => {
            if (!e.target.closest(".compose-menu, [aria-expanded]"))
                setMenu(undefined);
        }} onKeyDown={e => {
            if (menu && e.key === "Escape") {
                controls.current?.querySelector('[aria-expanded="true"]')?.focus();
                setMenu(undefined);
            }
        }}>
        <IconButton className="add-file" label="上传文件" icon={Plus} disabled={disabled} onClick={() => add(false)}/>
        {(running ? turn.mode : mode) === "plan" && <span>仅查看</span>}
        <span className="grow"/>
        <button className="model" type="button" aria-label="模型" disabled={running} aria-expanded={menu === "model"} onClick={() => models.length ? setMenu(menu === "model" ? undefined : "model") : settings()}>
          <ModelIcon provider={selected?.provider} label={selected?.label}/><span className="truncate">{selected?.label ?? "选择模型"}</span>
          {levels.length > 0 && <span>{thinking ? effortLabels[thinking] : "自动"}</span>}<ChevronDown />
        </button>
        {menu === "model" && <div className="compose-menu models">
          <div className="model-list">
            {[{ id: "", label: "自动" }, ...models].map(m => <button type="button" key={m.id} aria-pressed={model === m.id} onClick={() => { setModel(m.id); setMenu(undefined); field.current?.focus(); }}>
              <ModelIcon label={m.label} provider={"provider" in m ? m.provider : catalog?.models.find(item => item.id === catalog.automatic)?.provider}/>
              <span className="truncate">{m.label}</span>{model === m.id && <Check />}
            </button>)}
          </div>
          {selected && levels.length > 0 && <EffortMenu key={selected.id} levels={levels} value={thinking} choose={level => {
                    setEfforts(previous => ({ ...previous, [selected.id]: level }));
                    setMenu(undefined);
                    field.current?.focus();
                }}/>}
        </div>}
        <button type="button" className="usage-toggle" aria-label="账户剩余用量" aria-expanded={menu === "usage"} onClick={() => setMenu(menu === "usage" ? undefined : "usage")}>
          <span style={{ background: "conic-gradient(var(--muted) " + (remaining ?? 0) + "%, var(--stroke) 0)" }}/>
        </button>
        {menu === "usage" && <div className="compose-menu usage-panel">
          <header><ModelIcon provider={selected?.provider} label={selected?.label}/>{provider?.name ?? selected?.label ?? "账户用量"}
            {sample && <small>模拟</small>}</header>
          {remaining !== undefined ? <>
            <div>剩余用量<strong>{remaining}%</strong></div>
            <progress aria-label="剩余用量" value={remaining} max={100}/>
          </> : <span>{catalog?.subscription || selected ? "暂无用量数据" : "请先登录"}</span>}
        </div>}
        {!running && <IconButton icon={Mic} label="添加语音" disabled={disabled} onClick={() => add(true)}/>}
        {running && <button className="icon stop" type="button" title="停止剪辑" aria-label="停止剪辑" onClick={() => run(() => window.ave.call("native.chat.stop", { project: p.id, candidate: p.activeBranch, turn: turn.id }))}><Square size={13}/></button>}
        <button disabled={!canSubmit} className="send primary" type="submit" title={running ? "插话" : undefined} aria-label={running ? "插话" : "发送"}>
          <ArrowUp />
        </button>
      </div>
    </form>
  </section>
  {active && clip && <VideoPanel watch={watch} key={clip.url + clip.name + (clip.historyOpen ?? 0)} open={open} clip={clip} close={close} quote={reply} project={p} model={model}/>}
  </>;
}
export function VideoPanel({ watch, clip, close, project, model, quote, open }) {
    const panel = useRef(null);
    useEffect(() => {
        panel.current?.querySelector("button")?.focus({ preventScroll: true });
        const escape = (event) => {
            if (event.key === "Escape" && document.fullscreenElement) {
                event.preventDefault();
                void document.exitFullscreen();
                return;
            }
            if (event.key === "Escape" && !event.defaultPrevented && !document.fullscreenElement &&
                !document.querySelector("dialog[open], :popover-open"))
                close();
        };
        document.addEventListener("keydown", escape);
        return () => document.removeEventListener("keydown", escape);
    }, [close]);
    return <><PreviewDivider /><aside className="clip-panel" aria-label="视频预览" ref={panel}>
      {clip.url?<ClipReview project={project} clip={clip} model={model} quote={quote} closePanel={close} openClip={open}/>:<>
      <header><strong>选择视频</strong><span /><IconButton className="compact-close" icon={PanelRight} label="收起视频" onClick={close}/></header>
      <div className="scroll video-picker"><p>点击对话中的视频，或选择项目素材</p>
    {project.assets.map(a => <Link key={a.id} open={open} clip={{...a,branch:project.activeBranch}}/>)}
    </div></>}
  </aside></>;
}
const splitKey = "ave.preview.chatPercent";
function PreviewDivider() {
    const ref = useRef(null);
    const drag = useRef(0);
    useEffect(() => {
        const el = ref.current;
        const work = el.parentElement;
        const saved = Number(localStorage.getItem(splitKey));
        if (saved > 0 && saved < 100)
            work.style.setProperty("--chat-width", saved + "%");
        const observer = new ResizeObserver(() => {
            if (work.clientWidth)
                el.setAttribute("aria-valuenow", String(Math.round(el.previousElementSibling.clientWidth / work.clientWidth * 100)));
        });
        observer.observe(el.previousElementSibling);
        return () => { observer.disconnect(); work.style.removeProperty("--chat-width"); };
    }, []);
    function resize(x) {
        const work = ref.current.parentElement.getBoundingClientRect();
        const percent = Math.max(320, Math.min(work.width - 380, x - work.left)) / work.width * 100;
        ref.current.parentElement.style.setProperty("--chat-width", percent + "%");
        return percent;
    }
    return <div className="preview-divider" ref={ref} role="separator" tabIndex={0} aria-label="对话与视频宽度" aria-orientation="vertical" title="拖动调整对话和视频宽度，双击恢复默认" onPointerDown={e => {
            if (!e.isPrimary || e.button !== 0)
                return;
            drag.current = e.clientX - e.currentTarget.getBoundingClientRect().left - 5;
            e.currentTarget.setPointerCapture(e.pointerId);
        }} onPointerMove={e => {
            if (e.currentTarget.hasPointerCapture(e.pointerId))
                resize(e.clientX - drag.current);
        }} onLostPointerCapture={e => {
            const width = e.currentTarget.parentElement.style.getPropertyValue("--chat-width");
            if (width)
                localStorage.setItem(splitKey, String(parseFloat(width)));
        }} onDoubleClick={e => {
            e.currentTarget.parentElement.style.removeProperty("--chat-width");
            localStorage.removeItem(splitKey);
        }} onKeyDown={e => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight")
                return;
            e.preventDefault();
            const x = e.currentTarget.getBoundingClientRect().left + 5;
            localStorage.setItem(splitKey, String(resize(x + (e.key === "ArrowLeft" ? -12 : 12))));
        }}/>;
}
