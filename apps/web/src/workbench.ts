import { remember } from "./recent.js";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Project, Prompt } from "@ave/contracts";
import { documentOptions, exportOptions } from "./export-options.js";
import { versionOf, type Status, type Progress } from "@ave/client-sdk";
import { type MonitorHandle } from "./monitor.js";
import { type Catalog, type Dialog, type FileActions } from "./dialogs.js";
import { library } from "./library.js";
import { message, type Run } from "./ui.js";

const themeKey = document.documentElement.dataset.themeKey ?? "ave.theme";

export function useWorkbench() {
  const state = useSyncExternalStore(library.subscribe, library.get);
  const p = state.project;
  const [status, setStatus] = useState<Status>({ connected: false, lan: false, relayConfigured: false, generation: 0 });
  const [toast, setToast] = useState<{ text: string; error: boolean }>();
  const [dialog, setDialog] = useState<Dialog>();
  const [quitReason, setQuitReason] = useState("");
  const [model, setModel] = useState("");
  const [catalog, setCatalog] = useState<Catalog>();
  const [pane, setPane] = useState<"chat" | "empty" | "review" | "tasks" | "热门素材" | "资料库" | "插件">(() => localStorage.getItem("ave.start")==="监看" ? "review" : "chat");
  const [progress, setProgress] = useState<Progress | null>(null);
  const [filePending, setFilePending] = useState(false);
  const [saved, setSaved] = useState<FileActions["saved"]>();
  const [light, setLight] = useState(() => (localStorage.getItem(themeKey) ?? document.documentElement.dataset.theme) === "light");
  const monitor = useRef<MonitorHandle>(null);
  useEffect(() => {
    if (pane !== "review") monitor.current?.pause();
  }, [pane]);
  const feedback = useCallback((text: string, error = false) => setToast({ text, error }), []);
  const [outputFrame, setOutputFrame] = useState(0);
  function openExport() {
    setOutputFrame(monitor.current?.pause().frame ?? library.get().project?.cursor.frame ?? 0);
    setDialog("export");
  }
  const run: Run = useCallback((action, success) => {
    void Promise.resolve().then(action).then(() => {
      if (success) feedback(success);
    }).catch(error => { feedback(message(error), true); library.refresh(); });
  }, [feedback]);
  const initialized = useRef(false);
  useEffect(() => {
    if (!status.connected || !state.loaded || initialized.current || !window.ave.chooseSource) return;
    initialized.current = true;
    if (state.selected || state.rows.length || state.error) return;
    run(async () => {
      const first = await window.ave.call("project.create", { name: "新聊天" });
      remember(first);
      if (!library.get().selected) library.adopt(first);
    });
  }, [status.connected, state.loaded, state.selected, state.rows.length, state.error, run]);
  useEffect(() => {
    document.documentElement.dataset.theme = light ? "light" : "dark";
    localStorage.setItem(themeKey, light ? "light" : "dark");
  }, [light]);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(undefined), toast.error ? 8500 : 3500);
    return () => clearTimeout(t);
  }, [toast]);
  useEffect(() => {
    let generation: number | undefined;
    const update = (s: Status) => {
      setStatus(s);
      if (s.connected && s.generation === generation) return;
      generation = s.connected ? s.generation : undefined;
      if (s.connected) library.open();
      else library.pause();
    };
    const off = [window.ave.onStatus(update), window.ave.onTransfer(setProgress), window.ave.onEvent(library.event)];
    void window.ave.status().then(update);
    return () => { off.forEach(fn => fn()); library.pause(); };
  }, []);
  useEffect(() => {
    if (!status.connected || status.signing) return;
    let current = true;
    void window.ave.call("model.catalog", {}).then(value => { if (current) setCatalog(value); })
      .catch(() => { if (current) setCatalog(undefined); });
    return () => { current = false; };
  }, [status.connected, status.generation, status.signing, state.conversation.turn?.status]);

  function pick(id: string) {
    run(async () => {
      monitor.current?.pause();
      setDialog(undefined);
      library.select(id);
      setPane("chat");
    });
  }
  async function send(prompt: Prompt, source?: Project) {
    if (!p) return;
    const base = source ?? p;
    await window.ave.call("chat.ask", { ...versionOf(base), prompt });
    remember(base, prompt.text);
  }
  // Progress starts after the native picker. Keep all file buttons locked
  // from the click through final publication, including across modal changes.
  function transfer(action: () => Promise<void>) {
    if (filePending || progress) return;
    setFilePending(true);
    setSaved(undefined);
    setToast(undefined);
    run(async () => {
      try { await action(); }
      finally { setFilePending(false); }
    });
  }
  const files: FileActions = {
    busy: filePending || !!progress, saved,
    save: (job, part) => transfer(async () => {
      if (await window.ave.saveFilm(job, part)) setSaved({ job, part });
    }),
  };
  function importFiles(drop = false, stay = false) {
    if (!p) { setDialog("new"); return; }
    monitor.current?.pause();
    transfer(async () => {
      const result = await window.ave.importFiles(versionOf(p), drop);
      if (result && library.get().selected === p.id) { library.adopt(result); if(!stay)setPane("review"); }
    });
  }
  const nav = (direction: "undo" | "redo") => p && run(async () => {
    monitor.current?.pause();
    const result = await window.ave.call("project.navigate", { ...versionOf(p), direction });
    library.adopt(result);
  });
  async function close() {
    monitor.current?.pause();
    const active = status.connected ? await window.ave.call("workstation.activity", {}).catch(() => undefined) : undefined;
    const reasons = active ? [
      active.jobs && active.jobs + " 项后台任务",
      active.approvals && active.approvals + " 项待审批",
      active.turns && active.turns + " 轮未结束的对话",
      active.phones && active.phones + " 台手机在线",
    ] : ["无法确认后台任务状态"];
    if (files.busy) reasons.push("正在传输文件");
    const summary = reasons.filter(Boolean).join("，");
    if (!summary) return window.ave.close();
    setQuitReason(summary);
    setDialog("quit");
  }

  useEffect(() => {
    const offSelect = window.ave.onSelect(pick);
    const offClose = window.ave.onClose(() => run(close));
    const offPause = window.ave.onPause(() => { monitor.current?.pause(); });
    const key = (e: KeyboardEvent) => {
      if (dialog || document.querySelector("dialog[open]") || e.isComposing || e.defaultPrevented) return;
      const command = e.ctrlKey || e.metaKey;
      if (command && e.key === "1") { e.preventDefault(); setPane("review"); return; }
      if (command && (e.key === "Enter" || e.key.toLowerCase() === "l")) {
        e.preventDefault();
        setPane("chat");
        requestAnimationFrame(() => window.dispatchEvent(new Event("ave:focus")));
        return;
      }
      if (!p || (e.target as HTMLElement)?.closest("input,textarea,select,button,summary,[contenteditable]")) return;
      if (command && e.key.toLowerCase() === "z") { e.preventDefault(); nav(e.shiftKey ? "redo" : "undo"); }
      if (pane !== "review") return;
      if (e.key === " ") { e.preventDefault(); monitor.current?.toggle(); }
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault(); monitor.current?.move((e.key === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 10 : 1));
      }
    };
    addEventListener("keydown", key);
    return () => { offSelect(); offClose(); offPause(); removeEventListener("keydown", key); };
  });

  async function submit(data: FormData) {
    const name = String(data.get("name") ?? "").trim();
    if (dialog === "new") {
      const [width, height] = String(data.get("size") ?? localStorage.getItem("ave.size") ?? "1920×1080").split("×").map(Number);
      const created = await window.ave.call("project.create", { name, width, height, fps: Number(data.get("fps") ?? localStorage.getItem("ave.fps") ?? 24) });
      const preview = window.ave as typeof window.ave & {
        projectOptions?(id: string, folders: string[], memory: string): void;
      };
      const folders = data.getAll("folder").map(String);
      const memory = String(data.get("memory") ?? "default");
      try {
        if (preview.projectOptions) preview.projectOptions(created.id, folders, memory);
        else await window.ave.setSources(created.id, folders, memory);
      } catch { feedback("项目已创建，源文件夹设置保存失败", true); }
      library.adopt(created); setPane("chat");
    } else if (dialog === "quit") {
      await window.ave.close();
    } else if (p) {
      const ref = versionOf(p);
      if (dialog === "branch") {
        const next = await window.ave.call("branch.fork", { ...ref, name });
        remember(next, "");
        library.adopt(next);
      }
      if (dialog === "export") {
        const command = documentOptions(data);
        if (command) await window.ave.call("job.document", { ...ref, command });
        else await window.ave.call("job.export", { ...ref, options: exportOptions(data, p.timeline.frames) });
        setDialog(undefined); setPane("tasks"); return;
      }
      if (dialog === "revise") {
        const feedback = String(data.get("feedback")).trim();
        if (!feedback) throw new Error("请写下修改意见");
        await window.ave.call("review.decide", { ...ref, choice: "revise", feedback });
        const turn = state.conversation.turn;
        if (turn && ["running", "waiting"].includes(turn.status))
          await window.ave.call("chat.steer", { turn: turn.id, text: feedback });
        else await send({ mode: "edit", text: feedback, model: model || undefined });
        setPane("chat");
      }
    }
    setDialog(undefined);
  }

  return {
    state, p, status, monitor, openExport, outputFrame, nav, send, pick, submit, run,
    dialog, setDialog, quitReason, model, setModel, catalog, setCatalog, pane, setPane, light, setLight,
    progress, files, importFiles, toast, setToast,
  };
}
