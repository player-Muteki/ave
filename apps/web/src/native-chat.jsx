import { useEffect, useState } from "react";

/** Pi conversation bound to one isolated native candidate, refreshed by events. */
export function NativeChat({ call, projectId, syncKey = 0, onChanged }) {
  const [rows, setRows] = useState([]);
  const [selected, setSelected] = useState("");
  const [conversation, setConversation] = useState(null);
  const [text, setText] = useState("");
  const [mode, setMode] = useState("plan");
  const [model, setModel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    call("native.candidate.list", { project: projectId }).then(candidates => {
      if (live) setRows(candidates);
    }, cause => { if (live) setError(cause instanceof Error ? cause.message : "候选同步失败"); });
    return () => { live = false; };
  }, [call, projectId, syncKey]);
  useEffect(() => {
    if (!rows.some(row => row.id === selected && row.status === "open")) {
      setSelected(rows.find(row => row.status === "open")?.id ?? "");
    }
  }, [rows, selected]);
  useEffect(() => {
    let live = true;
    if (!selected) { setConversation(null); return () => { live = false; }; }
    call("native.chat.page", { project: projectId, candidate: selected }).then(page => {
      if (live) { setConversation(page); setError(""); }
    }, cause => { if (live) setError(cause instanceof Error ? cause.message : "会话同步失败"); });
    return () => { live = false; };
  }, [call, projectId, selected, syncKey]);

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

  return <section className="cut-decision" aria-label="原生 Pi 会话">
    <div className="cut-form">
      <label>候选<select aria-label="Pi 候选" value={selected} onChange={event => setSelected(event.target.value)}>
        {!rows.some(row => row.status === "open") && <option value="">请先创建候选</option>}
        {rows.filter(row => row.status === "open").map(row =>
          <option key={row.id} value={row.id}>{row.name} · v{row.version}</option>)}
      </select></label>
      <label>模式<select value={mode} onChange={event => setMode(event.target.value)}>
        <option value="plan">只分析</option><option value="edit">编辑候选</option>
      </select></label>
      <label>模型（留空用工作站默认）<input value={model} onChange={event => setModel(event.target.value)}/></label>
    </div>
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
      <textarea aria-label="Pi 指令" value={text} onChange={event => setText(event.target.value)}
        placeholder="先检查当前候选；需要修改时使用编辑候选模式" rows={3}/>
      <button type="submit" disabled={busy || !candidate || active}>发送</button>
      {active && <button type="button" disabled={busy} onClick={() => void run(async () => {
        await call("native.chat.stop", { project: projectId, candidate: selected, turn: turn.id });
      })}>喊停</button>}
    </form>
    {error && <div className="banner" role="alert">{error}</div>}
    <p className="muted">只分析模式零写入；编辑模式也只能写这个候选，不能采纳或审批导出。真实在线推理需要本机模型登录，失败会明确显示。</p>
    <div className="cut-versions" aria-live="polite">{conversation?.messages?.map(message => <div key={message.id}>
      <span><b>{message.kind}</b> · {message.status ?? ""}<br/><small className="chat-message-text">{message.text}</small></span>
    </div>)}</div>
  </section>;
}
