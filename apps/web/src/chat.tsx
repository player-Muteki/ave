import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowUp, Bot, ChevronDown, Clapperboard, CornerDownRight, FilePenLine, MessagesSquare,
  Square, Terminal, UserRound } from "lucide-react";
import { terminal, type ChatMessage, type Job, type Project, type Prompt, type Review, type Result } from "@ave/contracts";
import { reviewEvidence, type LibraryState } from "@ave/client-sdk";
import { StatusLabel, clock, type Run } from "./ui.js";
import { library } from "./library.js";

function FrameLinks({ frames, jump }: { frames: number[]; jump?(frame: number): void }) {
  return <div className="frame-links">观察帧 {frames.map((frame, i) => jump
    ? <button key={i} onClick={() => jump(frame)}>#{frame}</button> : <code key={i}>#{frame}</code>)}</div>;
}

function Message({ item, state, jump }: { item: ChatMessage; state: LibraryState; jump?(frame: number): void }) {
  const { text, kind, frames, tool, elapsedMs } = item;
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
  const who = kind === "user" ? "你" : kind === "assistant" ? "AVE" : "工作站";
  return <article className={"message " + kind}>
    <header>{kind === "user" ? <UserRound/> : <Bot/>}<strong>{who}</strong><time>{clock(item.at)}</time></header>
    <div className="prose" dir="auto">{text}</div>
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

export function Chat({ p, state, run, send, settings, jump, catalog, model, setModel, busy, inCut }: {
  p: Project; state: LibraryState; run: Run; busy: boolean; inCut: boolean;
  send(prompt: Prompt): Promise<void>; settings(): void; jump?(frame: number): void;
  catalog?: Result<"model.catalog">; model: string; setModel(id: string): void;
}) {
  const models = catalog?.models ?? [];
  const preferred = catalog?.preferred;
  const selected = models.find(m => m.id === (preferred ?? catalog?.automatic));
  const draftKey = "ave.draft." + p.activeBranch;
  const [draft, setDraft] = useState(() => sessionStorage.getItem(draftKey) ?? "");
  const [mode, setMode] = useState<Prompt["mode"]>(inCut ? "plan" : "edit");
  const [sending, setSending] = useState(false);
  const feed = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const stick = useRef(true);
  const { turn, messages, more } = state.conversation;
  const running = !!turn && !terminal(turn.status);
  const branch = p.branches.find(b => b.id === p.activeBranch)!;
  const waiting = state.jobs.find(j => j.status === "waiting" && j.branch === p.activeBranch);
  const canSubmit = draft.trim() && !sending && !busy;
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
        if (running) await window.ave.call("chat.steer", { turn: turn.id, text: draft });
        else await send({ text: draft, mode, model: model || undefined });
        stick.current = true;
        change("");
      } finally { setSending(false); field.current?.focus(); }
    });
  }
  return <section className="chat column" aria-label="剪辑对话">
    <div className="pane-head"><MessagesSquare/><h2 className="truncate">{branch.name}</h2>
      <span className="grow"/><StatusLabel value={turn?.status}/>
    </div>
    <div className="chat-feed scroll" ref={feed} tabIndex={0} aria-label="对话记录"
      onScroll={e => { const el = e.currentTarget; stick.current = el.scrollHeight - el.clientHeight - el.scrollTop < 64; }}>
      {more && <button className="older" onClick={() => run(() => library.more("chat"))}>加载较早的消息</button>}
      {!messages.length && <div className="first-message">
        <CornerDownRight size={21}/>
        <h2>{p.assets.length ? "这段素材想怎么剪？" : "先聊聊你的剪辑思路"}</h2>
        <p>选择「只出方案」一起定节奏，或让 AVE 直接修改时间线。</p>
      </div>}
      {messages.map(item => <Message key={item.id} item={item} state={state} jump={jump}/>)}
      {turn?.error && <p role="alert" className="error">{turn.error}</p>}
      {state.moreReviews && <button onClick={() => run(() => library.more("reviews"))}>加载较早的回看帧</button>}
    </div>
    {waiting && <Approval job={waiting} stale={p.version !== waiting.version} run={run}/>}
    <form className="composer" onSubmit={e => { e.preventDefault(); submit(); }}>
      {inCut && !running && <p>{mode === "plan" ? "会话可查看上次保存的版本。" : "发送时会保存精剪并返回审片。"}</p>}
      <textarea id="chat-draft" aria-label={running ? "中途纠偏" : "剪辑指令"} rows={3} ref={field} maxLength={64000}
        value={draft} onChange={e => change(e.target.value)}
        placeholder={running ? "补充指令，纠正正在进行的剪辑…" : "写下你想改的地方…"}
        onKeyDown={e => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
            e.preventDefault(); submit();
          }
        }}/>
      <div className="compose-controls">
        <FilePenLine size={14} aria-hidden/>
        <select aria-label="剪辑模式" value={running ? turn.mode : mode} disabled={running}
          onChange={e => setMode(e.target.value as Prompt["mode"])}>
          <option value="plan">只出方案</option><option value="edit">直接动手</option>
        </select>
        {models.length ? <select aria-label="模型" title={model || selected?.id} className="model" value={model} onChange={e => setModel(e.target.value)} disabled={running}>
          <option value="">{preferred ? "默认" : "自动"} · {selected?.label ?? "不可用"}</option>
          {model && !models.some(m => m.id === model) && <option value={model} disabled>所选模型不可用</option>}
          {models.map(m => <option key={m.id} value={m.id}>{m.provider === "ave-local" ? "本机" : m.provider} · {m.label}{m.vision ? " · 视觉" : ""}</option>)}
        </select> : <button className="setup" type="button" onClick={settings}>配置模型</button>}
        <span className="grow"/>
        {running && <button className="icon stop" type="button" title="停止剪辑" aria-label="停止剪辑"
          onClick={() => run(() => window.ave.call("chat.stop", { turn: turn.id }))}><Square size={13}/></button>}
        <button disabled={!canSubmit} className="send primary" type="submit" aria-label={running ? "插话" : "发送"}>
          {running ? "插话" : <ArrowUp/>}
        </button>
      </div>
    </form>
  </section>;
}
