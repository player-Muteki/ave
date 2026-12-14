import { useEffect, useRef, useState, type RefObject } from "react";
import { LoaderCircle, MonitorUp } from "lucide-react";
import { type Checkout, type Project } from "@ave/contracts";
import { versionOf, type Status } from "@ave/client-sdk";
import { WebEditor } from "./editor.js";
import { library } from "./library.js";
import { message } from "./ui.js";
import type { MonitorHandle } from "./monitor.js";

export function useCut(
  status: Status, monitor: RefObject<MonitorHandle | null>, feedback: (s: string, error?: boolean) => void,
  afterExport: () => void,
) {
  const [session, setSession] = useState<Checkout>();
  const [step, setStep] = useState("");
  const [fault, setFault] = useState("");
  const [drawer, setDrawer] = useState(false);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const bridge = useRef<WebEditor>(undefined);
  const view = useRef<HTMLIFrameElement>(null);
  const generation = useRef(0);
  const latest = useRef({ save, afterExport });
  latest.current = { save, afterExport };

  function attach(opened: Checkout) {
    generation.current = status.generation;
    setStep(opened.mode === "web" ? "正在启动 FilmCraft" : "");
    setSession(opened);
  }
  // The Daemon outlives the renderer. Reattach before creating a second
  // checkout, including when the previous page died during a save.
  useEffect(() => {
    if (!status.connected || session || lock.current) return;
    let cancelled = false;
    void window.ave.call("cut.current", {}).then(opened => {
      if (!opened || cancelled || lock.current) return;
      monitor.current?.pause();
      library.select(opened.project);
      attach(opened);
      feedback(opened.mode === "web" ? "已恢复上次保存的精剪版本，未保存的操作可能丢失" : "已重新连接原生精剪窗口");
    }).catch(error => { if (!cancelled) feedback(message(error), true); });
    return () => { cancelled = true; };
  }, [status.connected, status.generation]);

  async function enter(p: Project, mode: Checkout["mode"]) {
    if (session || lock.current) return;
    lock.current = true; setBusy(true); setFault("");
    const cursor = monitor.current?.pause() ?? p.cursor;
    try {
      const opened = await window.ave.call("cut.enter", { ...versionOf(p), mode, cursor });
      attach(opened);
    } finally { lock.current = false; setBusy(false); }
  }
  async function save(leave = true) {
    if (!session) return;
    if (lock.current || step || fault) throw new Error(fault || step || "正在同步工程");
    lock.current = true; setBusy(true);
    try {
      const p = session.mode === "native"
        ? await window.ave.saveCut({ project: session.project, version: session.version, lease: session.id, cursor: session.cursor, leave })
        : await bridge.current?.save(leave);
      if (!p) throw new Error("尚未连接精剪编辑器");
      library.adopt(p);
      if (leave) exit();
      else {
        setSession({ ...session, revision: p.revision, version: p.version, cursor: p.cursor });
        feedback("已保存到版本 " + p.version);
      }
      return p;
    } finally { lock.current = false; setBusy(false); }
  }
  function exit() {
    setSession(undefined); setDrawer(false); setStep(""); setFault("");
  }
  async function discard() {
    if (!session || lock.current) return;
    if (generation.current === status.generation)
      await window.ave.call("cut.discard", { project: session.project, lease: session.id });
    exit(); library.refresh();
  }

  useEffect(() => {
    if (session && generation.current !== status.generation) {
      setFault("工作站已重启。上次未保存的精剪副本无法直接覆盖当前版本，请返回审片核对。");
      setStep("");
    }
  }, [status.generation, session]);
  useEffect(() => {
    if (session?.mode !== "web" || !view.current) return;
    const editor = new WebEditor(view.current, session, setStep, kind => {
      if (kind === "changed") return;
      if (kind === "chat") return setDrawer(value => !value);
      if (kind === "import-request") return feedback("请先返回审片页导入新素材", true);
      void latest.current.save(kind !== "save-request").then(p => {
        if (p && kind === "export-request") latest.current.afterExport();
      }).catch(error => feedback(message(error), true));
    }, error => { setStep(""); setFault(message(error)); });
    bridge.current = editor;
    return () => { editor.close(); bridge.current = undefined; };
  }, [session?.id]);

  const content = session && <section className="editor" aria-label="FilmCraft 精剪">
    {session.mode === "web" ? <iframe title="FilmCraft" ref={view} sandbox="allow-scripts allow-same-origin"
      allow="autoplay" referrerPolicy="no-referrer"/> : <div className="native-info">
        <MonitorUp/><h2>正在原生 FilmCraft 窗口中精剪</h2><p>在这里保存并返回审片，时间线、选区和播放头会一起同步。</p>
      </div>}
    {(step || fault || busy) && <div className="editor-cover" role="status">
      {!fault && <LoaderCircle className="spin"/>}<p>{fault || step || "正在保存工作副本"}</p>
    </div>}
  </section>;

  return { session, content, busy, ready: !step && !fault, drawer, setDrawer, enter, save, discard,
    pause: () => bridge.current?.pause() };
}
