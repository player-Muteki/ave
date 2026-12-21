import { useCallback, useEffect, useState } from "react";
import { nativeExportRequest, newRequestId } from "./native-export.js";

const stateText = { pending: "等待审批", claimed: "正在执行", approved: "已获批并复查", refused: "已拒绝", expired: "已过期" };

/** Native export request, separate approval, then main-process controlled save. */
export function NativeExport({ call, projectId, syncKey = 0 }) {
  const [project, setProject] = useState(null);
  const [rows, setRows] = useState([]);
  const [format, setFormat] = useState(localStorage.getItem("ave.format")==="hevc"?"hevc":"h264");
  const [quality, setQuality] = useState(80);
  const [frame, setFrame] = useState(0);
  const [burnCaptions, setBurnCaptions] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const refresh = useCallback(async () => {
    const [current, exports] = await Promise.all([
      call("native.project.get", { project: projectId }),
      call("native.export.list", { project: projectId }),
    ]);
    setProject(current);
    setRows(exports);
  }, [call, projectId]);
  useEffect(() => {
    let live = true;
    setError("");
    Promise.all([
      call("native.project.get", { project: projectId }),
      call("native.export.list", { project: projectId }),
    ]).then(([current, exports]) => {
      if (!live) return;
      setProject(current);
      setRows(exports);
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

  return <section className="cut-export" aria-label="原生导出">
    <form className="cut-form" onSubmit={event => {
      event.preventDefault();
      void run(async () => {
        const params = nativeExportRequest(project, {
          format, quality, frame, burnCaptions, requestId: newRequestId(),
        });
        await call("native.export.request", params);
        await refresh();
        setNotice("导出请求已登记；尚未渲染或交付，请明确审批。");
      });
    }}>
      <label>格式<select value={format} onChange={event => setFormat(event.target.value)}>
        {["h264", "hevc", "prores", "png", "lossless", "wav", "flac"].map(value =>
          <option key={value} value={value}>{value}</option>)}
      </select></label>
      {(format === "h264" || format === "hevc") && <label>质量<input type="number" min="0" max="100"
        value={quality} onChange={event => setQuality(Number(event.target.value))}/></label>}
      {format === "png" && <label>帧<input type="number" min="0" value={frame}
        onChange={event => setFrame(Number(event.target.value))}/></label>}
      {format !== "wav" && format !== "flac" && <label><input type="checkbox" checked={burnCaptions}
        onChange={event => setBurnCaptions(event.target.checked)}/>烧录字幕</label>}
      <button type="submit" disabled={busy || !project}>登记导出请求</button>
      <button type="button" disabled={busy} onClick={() => void run(refresh)}>同步</button>
    </form>
    {error && <div className="banner" role="alert">{error}</div>}
    {notice && <div className="banner" role="status">{notice}</div>}
    <div className="cut-versions">{rows.map(row => <div key={row.digest} data-digest={row.digest}>
      <span><b>{row.format ?? "导出"}</b> · {stateText[row.state] ?? row.state}<br/>
        <small>{row.summary}</small></span>
      {row.state === "pending" && <>
        <button type="button" disabled={busy} onClick={() => void run(async () => {
          await call("native.export.approve", { project: projectId, digest: row.digest, allow: true });
          await refresh();
          setNotice("审批已执行；只有独立复查通过的结果才显示保存入口。");
        })}>批准</button>
        <button type="button" disabled={busy} onClick={() => void run(async () => {
          await call("native.export.approve", { project: projectId, digest: row.digest, allow: false });
          await refresh();
        })}>拒绝</button>
      </>}
      {row.state === "approved" && row.result && <>
        <small>{row.result.qa.decodedFrames} 帧 · 视频 {row.result.qa.video ? "是" : "否"} · 音频 {row.result.qa.audio ? "是" : "否"}</small>
        <button type="button" disabled={busy} onClick={() => void run(async () => {
          const saved = await window.ave.saveNativeExport({ project: projectId, digest: row.digest });
          setNotice(saved ? "已保存并逐包校验，未覆盖同名文件。" : "已取消保存。");
        })}>保存到本机</button>
      </>}
    </div>)}</div>
  </section>;
}
