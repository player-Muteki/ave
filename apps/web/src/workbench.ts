import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Prompt } from "@ave/contracts";
import { documentOptions, exportOptions } from "./export-options.js";
import { versionOf, type Status, type Progress } from "@ave/client-sdk";
import { type MonitorHandle } from "./monitor.js";
import { type Catalog, type Dialog, type FileActions } from "./dialogs.js";
import { useCut } from "./cut-view.js";
import { library } from "./library.js";
import { message, type Run } from "./ui.js";

export function useWorkbench() {
  const state = useSyncExternalStore(library.subscribe, library.get);
  const p = state.project;
  const [status, setStatus] = useState<Status>({ connected: false, lan: false, relayConfigured: false, generation: 0 });
  const [toast, setToast] = useState<{ text: string; error: boolean }>();
  const [dialog, setDialog] = useState<Dialog>();
  const [quitReason, setQuitReason] = useState("");
  const [model, setModel] = useState("");
  const [catalog, setCatalog] = useState<Catalog>();
  const [pane, setPane] = useState<"projects" | "chat" | "review">("review");
  const [progress, setProgress] = useState<Progress | null>(null);
  const [filePending, setFilePending] = useState(false);
  const [saved, setSaved] = useState<FileActions["saved"]>();
  const [light, setLight] = useState(() => localStorage.getItem("ave.theme") === "light");
  const monitor = useRef<MonitorHandle>(null);
  const feedback = useCallback((text: string, error = false) => setToast({ text, error }), []);
  const [outputFrame, setOutputFrame] = useState(0);
  function openExport() {
    setOutputFrame(monitor.current?.pause().frame ?? library.get().project?.cursor.frame ?? 0);
    setDialog("export");
  }
  const cut = useCut(status, monitor, feedback, openExport);
  const run: Run = useCallback((action, success) => {
    void Promise.resolve().then(action).then(() => {
      if (success) feedback(success);
    }).catch(error => { feedback(message(error), true); library.refresh(); });
  }, [feedback]);
  useEffect(() => {
    document.documentElement.dataset.theme = light ? "light" : "dark";
    localStorage.setItem("ave.theme", light ? "light" : "dark");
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
  }, [status.connected, status.generation, status.signing]);
  useEffect(() => { document.title = (p?.name ?? "AVE") + (cut.session ? " · FilmCraft" : " · 审片"); }, [p?.name, cut.session]);

  function pick(id: string) {
    run(async () => {
      if (cut.session) await cut.save();
      monitor.current?.pause();
      setDialog(undefined);
      library.select(id);
      setPane("review");
    });
  }
  async function send(prompt: Prompt) {
    if (!p) return;
    const base = cut.session && prompt.mode === "edit" ? await cut.save() : p;
    if (!base) throw new Error("请先保存精剪");
    await window.ave.call("chat.ask", { ...versionOf(base), prompt });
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
  function importFiles(drop = false) {
    if (!p) { setDialog("new"); return; }
    monitor.current?.pause();
    transfer(async () => {
      const result = await window.ave.importFiles(versionOf(p), drop);
      if (result && library.get().selected === p.id) library.adopt(result);
    });
  }
  const nav = (direction: "undo" | "redo") => p && run(async () => {
    monitor.current?.pause();
    const result = await window.ave.call("project.navigate", { ...versionOf(p), direction });
    library.adopt(result);
  });
  const enter = (mode: "web" | "native" = "web") => p && run(() => cut.enter(p, mode));
  const back = () => run(() => cut.save());
  async function close() {
    if (cut.session) await cut.save();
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
    const offPause = window.ave.onPause(() => { monitor.current?.pause(); cut.pause(); });
    const key = (e: KeyboardEvent) => {
      if (dialog || e.isComposing || e.defaultPrevented) return;
      const command = e.ctrlKey || e.metaKey;
      if (command && e.key === "1") { e.preventDefault(); if (cut.session) back(); else setPane("review"); return; }
      if (command && e.key === "2") { e.preventDefault(); if (!cut.session) enter(); return; }
      if (command && (e.key === "Enter" || e.key.toLowerCase() === "l")) {
        e.preventDefault();
        if (cut.session) cut.setDrawer(!cut.drawer);
        else setPane("chat");
        requestAnimationFrame(() => window.dispatchEvent(new Event("ave:focus")));
        return;
      }
      if (command && e.key.toLowerCase() === "s" && cut.session) { e.preventDefault(); run(() => cut.save(false)); return; }
      if (cut.session || !p || (e.target as HTMLElement)?.closest("input,textarea,select,button,summary,[contenteditable]")) return;
      if (command && e.key.toLowerCase() === "z") { e.preventDefault(); nav(e.shiftKey ? "redo" : "undo"); }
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
      const [width, height] = String(data.get("size")).split("×").map(Number);
      const created = await window.ave.call("project.create", { name, width, height, fps: Number(data.get("fps")) });
      library.adopt(created); setPane("review");
    } else if (dialog === "quit") {
      await window.ave.close();
    } else if (p) {
      const ref = versionOf(p);
      if (dialog === "branch") library.adopt(await window.ave.call("branch.fork", { ...ref, name }));
      if (dialog === "discard") await cut.discard();
      if (dialog === "export") {
        const command = documentOptions(data);
        if (command) await window.ave.call("job.document", { ...ref, command });
        else await window.ave.call("job.export", { ...ref, options: exportOptions(data, p.timeline.frames) });
        setDialog("tasks"); return;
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
    state, p, status, cut, monitor, openExport, outputFrame, nav, enter, back, send, pick, submit, run,
    dialog, setDialog, quitReason, model, setModel, catalog, setCatalog, pane, setPane, light, setLight,
    progress, files, importFiles, toast, setToast,
  };
}
