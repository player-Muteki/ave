import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { formatBytes, IconButton, Modal } from "./ui.js";
import { NativeBrowser } from "./native-browser.jsx";
import { nativeCloseReason } from "./native-close.js";

/** Application shell for the native-only workbench; no legacy auto-creation. */
export function NativeApp() {
  const [status, setStatus] = useState({ connected: false, lan: false, relayConfigured: false, generation: 0 });
  const [progress, setProgress] = useState(null);
  const [syncKey, setSyncKey] = useState(0);
  const [quitReason, setQuitReason] = useState("");
  const current = useRef({ status, progress });
  const closePending = useRef(false);
  current.current = { status, progress };
  useEffect(() => {
    let live = true;
    let received=false;
    const update = next => { received=true; if (live) setStatus(next); };
    const pause = () => document.querySelectorAll("video").forEach(video => video.pause());
    const off = [
      window.ave.onStatus(update),
      window.ave.onTransfer(value => { if (live) setProgress(value); }),
      window.ave.onEvent(() => { if (live) setSyncKey(value => value + 1); }),
      window.ave.onPause(pause),
      window.ave.onClose(() => {
        if (closePending.current) return;
        closePending.current = true;
        pause();
        void (async () => {
          const active = current.current.status.connected
            ? await window.ave.call("workstation.activity", {}).catch(() => undefined)
            : undefined;
          if (!live) return;
          const reason = nativeCloseReason(active, !!current.current.progress);
          if (!reason) { await window.ave.close(); return; }
          setQuitReason(reason);
        })().catch(() => {
          if (live) setQuitReason("无法确认后台任务状态");
        }).finally(() => { closePending.current = false; });
      }),
    ];
    window.ave.status().then(next=>{if(!received)update(next)}, cause => {
      if(received)return;
      if (live) setStatus(current => ({ ...current, error: cause instanceof Error ? cause.message : "连接失败" }));
    });
    return () => { live = false; off.forEach(unsubscribe => unsubscribe()); };
  }, []);

  const [pane, setPane] = useState("chat");
  return <main className="reviewing" data-pane={pane}>
    {(status.error || !status.connected) && <div className="banner" role="status">
      {status.error ?? "正在连接本机原生工作站…"}
    </div>}
    {progress && <div className="banner transfer">
      <span className="truncate">{progress.name}</span>
      <progress aria-label="文件传输" value={progress.bytes} max={progress.total}/>
      <code>{formatBytes(progress.bytes)} / {formatBytes(progress.total)}</code>
      <IconButton label="取消传输" icon={X} onClick={() => void window.ave.cancelTransfer()}/>
    </div>}
    <NativeBrowser pane={pane} setPane={setPane} status={status} syncKey={syncKey}/>
    {quitReason && <Modal title="退出工作站？" close={() => setQuitReason("")}>
      <form className="form" onSubmit={event => { event.preventDefault(); void window.ave.close(); }}>
        <p>{quitReason}。退出将中断任务和手机连接。最小化后工作站继续运行。</p>
        <footer><button type="button" onClick={() => setQuitReason("")}>取消</button>
          <button type="submit" className="danger outline">退出</button>
          <button type="button" data-focus className="primary" onClick={() => {
            setQuitReason("");
            void window.ave.minimize();
          }}>最小化并继续</button></footer>
      </form>
    </Modal>}
  </main>;
}
