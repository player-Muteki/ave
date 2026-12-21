import { useState } from "react";
import { Plus } from "lucide-react";
import { Modal } from "./ui.js";
import { nativeCreateSettings } from "./native-create.js";

const initial = { name: "未命名项目", width: "1920", height: "1080", fps: "25", audioRate: "48000" };

/** Create through the main-process read-only, chunked media picker. */
export function NativeCreate({ onCreated }) {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(() => { const [width,height]=(localStorage.getItem("ave.size") ?? "1920×1080").split("×"); return {...initial,width,height,fps:localStorage.getItem("ave.fps") ?? initial.fps}; });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const update = event => setForm(current => ({ ...current, [event.target.name]: event.target.value }));

  async function create(dropped) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const settings = nativeCreateSettings(form);
      const created = await window.ave.createNativeProject(settings, dropped);
      if (!created) return;
      setOpen(false);
      onCreated(created);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "创建未完成");
    } finally {
      setBusy(false);
    }
  }

  return <div className="native-create"
    onDragOver={event => { event.preventDefault(); event.dataTransfer.dropEffect = "copy"; }}
    onDrop={event => { event.preventDefault(); void create(true); }}>
    <button type="button" className="rv-project" disabled={busy} onClick={() => { setError(""); setOpen(true); }}>
      <Plus/><span>新建项目</span><small>拖入媒体</small>
    </button>
    {busy && <span className="muted" role="status">正在只读分块上传并创建工程…</span>}
    {error && <div className="banner" role="alert">{error}</div>}
    {open && <Modal title="新建项目" close={() => { if (!busy) setOpen(false); }}>
      <form className="cut-form native-picker" onSubmit={event => { event.preventDefault(); void create(false); }}>
        <label>名称<input data-focus name="name" value={form.name} maxLength={180} onChange={update} required/></label>
        <label>宽<input name="width" type="number" min="16" max="16384" value={form.width} onChange={update} required/></label>
        <label>高<input name="height" type="number" min="16" max="16384" value={form.height} onChange={update} required/></label>
        <label>帧率<input name="fps" type="number" min="0.001" step="any" value={form.fps} onChange={update} required/></label>
        <label>采样率<input name="audioRate" type="number" min="1" max="768000" value={form.audioRate} onChange={update} required/></label>
        <button type="submit" disabled={busy}>选择媒体并创建</button>
        <p className="muted">将媒体导入本机项目，原文件保持不变。</p>
      </form>
    </Modal>}
  </div>;
}
