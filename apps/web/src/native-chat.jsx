import { ChatFeed } from "./chat-render.jsx";
import { useEffect, useState } from "react";

/** Pi conversation bound to one isolated native candidate, refreshed by events. */
export function NativeChat({ call, projectId, syncKey = 0, onChanged, selected, setSelected, rows, connected }) {

  const [conversation, setConversation] = useState(null);
  const [text, setText] = useState("");
  const [mode, setMode] = useState("plan");
  const [model, setModel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!rows.some(row => row.id === selected && row.status === "open")) {
      setSelected(rows.find(row => row.status === "open")?.id ?? "");
    }
  }, [rows, selected]);
  useEffect(() => {
    let live = true;
    if (!selected) { setConversation(null); return () => { live = false; }; }
    if (!connected) return;
    call("native.chat.page", { project: projectId, candidate: selected }).then(page => {
      if (live) { setConversation(page); setError(""); }
    }, cause => { if (live) setError(cause instanceof Error ? cause.message : "会话同步失败"); });
    return () => { live = false; };
  }, [call, projectId, selected, syncKey, connected]);

  async function run(action) {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await action(); onChanged(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "会话未完成"); }
    finally { setBusy(false); }
  }
  const candidate = rows.find(row => row.id === selected);
  const turn = conversation?.turn;
  const active = turn && ["running", "waiting", "queued"].includes(turn.status);

  return <section className="pi-chat" aria-label="原生 Pi 会话">
    <div className="cut-form">
      <label>候选<select aria-label="Pi 候选" value={selected} onChange={event => setSelected(event.target.value)}>
        {!rows.some(row => row.status === "open") && <option value="">请先创建候选</option>}
        {rows.filter(row => row.status === "open").map(row =>
          <option key={row.id} value={row.id}>{row.name} · v{row.version}</option>)}
      </select></label>
      <label>模式<select value={mode} onChange={event => setMode(event.target.value)}>
        <option value="plan">只分析</option><option value="edit">编辑候选</option>
      </select></label>
      <label>模型<input placeholder="工作站默认" value={model} onChange={event => setModel(event.target.value)}/></label>
    </div>
    {candidate && !conversation?.messages?.length && <div className="welcome"><h1>想怎么剪这段视频？</h1></div>}
    <ChatFeed key={selected} messages={conversation?.turn?.branch === selected ? conversation.messages : []}
      call={call} project={projectId} revision={candidate?.head}/>
    <form className="cut-form" onSubmit={event => {
      event.preventDefault();
      void run(async () => {
        if (!candidate || !text.trim()) throw new Error("请选择候选并写下指令");
        await call("native.chat.ask", {
          project: projectId, candidate: candidate.id, version: candidate.version,
          prompt: { text: text.trim(), mode, ...(model.trim() ? { model: model.trim() } : {}) },
        });
        setText("");
      });
    }}>
      <textarea onKeyDown={e=>{
        if(e.key==="Enter"&&!e.shiftKey&&!e.nativeEvent.isComposing&&e.keyCode!==229){
          e.preventDefault();
          if(!busy&&connected&&candidate&&!active&&text.trim())e.currentTarget.form.requestSubmit();
        }
      }} aria-label="Pi 指令" value={text} onChange={event => setText(event.target.value)}
        placeholder="告诉 Ave 你想怎么剪…" rows={3}/>
      <button type="submit" disabled={busy || !connected || !candidate || active}>发送</button>
      {active && <button type="button" disabled={busy} onClick={() => void run(async () => {
        await call("native.chat.stop", { project: projectId, candidate: selected, turn: turn.id });
      })}>喊停</button>}
    </form>
    {error && <div className="banner" role="alert">{error}</div>}
    <p className="muted">编辑仅影响当前候选，采纳后才会更新主线。</p>
  </section>;
}
