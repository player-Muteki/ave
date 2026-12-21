import { useCallback, useEffect, useState } from "react";
import { newRequestId } from "./native-export.js";

/** Candidate lifecycle; model edits happen only in the assigned Pi candidate. */
export function NativeCandidates({ call, projectId, syncKey = 0, onChanged }) {
  const [project, setProject] = useState(null);
  const [rows, setRows] = useState([]);
  const [reports, setReports] = useState({});
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const refresh = useCallback(async () => {
    const [current, candidates] = await Promise.all([
      call("native.project.get", { project: projectId }),
      call("native.candidate.list", { project: projectId }),
    ]);
    setProject(current);
    setRows(candidates);
  }, [call, projectId]);
  useEffect(() => {
    let live = true;
    Promise.all([
      call("native.project.get", { project: projectId }),
      call("native.candidate.list", { project: projectId }),
    ]).then(([current, candidates]) => {
      if (!live) return;
      setProject(current);
      setRows(candidates);
      setError("");
    }, cause => { if (live) setError(cause instanceof Error ? cause.message : "同步失败"); });
    return () => { live = false; };
  }, [call, projectId, syncKey]);

  async function run(action) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "操作未完成"); }
    finally { setBusy(false); }
  }

  return <section className="cut-decision" aria-label="原生候选">
    <form className="cut-form" onSubmit={event => {
      event.preventDefault();
      void run(async () => {
        if (!project || !name.trim()) throw new Error("请先命名候选");
        await call("native.candidate.create", { project: projectId, version: project.version, name: name.trim() });
        setName("");
        await refresh();
        onChanged();
        setNotice("候选已从当前工作版本隔离创建，主线未改变。");
      });
    }}>
      <input data-focus aria-label="候选名称" value={name} maxLength={180} placeholder="候选名称"
        onChange={event => setName(event.target.value)}/>
      <button type="submit" disabled={busy || !project}>创建候选</button>
      <button type="button" disabled={busy} onClick={() => void run(refresh)}>同步</button>
    </form>
    {error && <div className="banner" role="alert">{error}</div>}
    {notice && <div className="banner" role="status">{notice}</div>}
    <p className="muted">手动字幕编辑仍提交主线；Pi 只能修改下方指定的隔离候选。采纳会重新核对当前工作版本，并可一步撤销。</p>
    <div className="cut-versions">{rows.map(row => <div key={row.id} data-candidate-id={row.id}>
      <span><b>{row.name}</b> · {row.status} · v{row.version}<br/>
        <small>基线 {row.baseRevision} · head {row.head}</small></span>
      <button type="button" disabled={busy} onClick={() => void run(async () => {
        const report = await call("native.candidate.status", { project: projectId, candidate: row.id });
        setReports(current => ({ ...current, [row.id]: report }));
      })}>检查冲突</button>
      {row.status === "open" && <>
        <button type="button" disabled={busy || !project} onClick={() => void run(async () => {
          await call("native.candidate.adopt", {
            project: projectId, candidate: row.id, version: project.version, requestId: newRequestId(),
          });
          await refresh();
          onChanged();
          setNotice("候选已作为新修订采纳，主线可一步撤销。");
        })}>采纳</button>
        <button type="button" disabled={busy} onClick={() => void run(async () => {
          await call("native.candidate.discard", { project: projectId, candidate: row.id });
          await refresh();
          onChanged();
        })}>丢弃</button>
      </>}
      {reports[row.id] && <small className="change-list">{reports[row.id].stale
        ? `已过期：主线 ${reports[row.id].workingRevision}，候选基线 ${reports[row.id].baseRevision}；冲突 ${reports[row.id].conflicts.join("、") || "无"}`
        : "候选与当前工作基线一致"}</small>}
    </div>)}</div>
  </section>;
}
