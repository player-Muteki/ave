import { useState } from "react";
import { Plus } from "lucide-react";
import { Modal } from "./ui.js";
import { nativeCreateSettings } from "./native-create.js";

const initial = { name: "未命名原生工程", width: "1920", height: "1080", fps: "25", audioRate: "48000" };

/** Create through the main-process read-only, chunked media picker. */
export function NativeCreate({ onCreated }) {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(initial);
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
      <Plus/><span>新建原生 .ave 工程</span><small>选择或拖入媒体</small>
    </button>
    {busy && <span className="muted" role="status">正在只读分块上传并创建工程…</span>}
    {error && <div className="banner" role="alert">{error}</div>}
    {open && <Modal title="新建原生工程" close={() => { if (!busy) setOpen(false); }}>
      <form className="cut-form" onSubmit={event => { event.preventDefault(); void create(false); }}>
        <label>名称<input data-focus name="name" value={form.name} maxLength={180} onChange={update} required/></label>
        <label>宽<input name="width" type="number" min="16" max="16384" value={form.width} onChange={update} required/></label>
        <label>高<input name="height" type="number" min="16" max="16384" value={form.height} onChange={update} required/></label>
        <label>帧率<input name="fps" type="number" min="0.001" step="any" value={form.fps} onChange={update} required/></label>
        <label>采样率<input name="audioRate" type="number" min="1" max="768000" value={form.audioRate} onChange={update} required/></label>
        <button type="submit" disabled={busy}>选择媒体并创建</button>
        <p className="muted">媒体由桌面主进程以只读、有界分块上传；宿主路径不会进入页面或工程快照。</p>
      </form>
    </Modal>}
  </div>;
}
