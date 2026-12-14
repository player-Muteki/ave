import { useEffect, useRef, type ReactNode, type ButtonHTMLAttributes } from "react";
import { X, type LucideIcon } from "lucide-react";
import type { JobStatus, ProjectRow } from "@ave/contracts";
import { statusText } from "@ave/client-sdk";

export function IconButton({ icon: Icon, label, ...props }: { icon: LucideIcon; label: string } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" aria-label={label} title={label} {...props} className={"icon " + (props.className ?? "")}>
    <Icon size={17} aria-hidden />
  </button>;
}

export function StatusLabel({ value }: { value?: JobStatus | null }) {
  return value ? <span className={"status " + value}><i aria-hidden />{statusText[value]}</span> : null;
}

export function activity(row?: ProjectRow, branch?: string) {
  const items = row?.activity.filter(a => !branch || a.branch === branch);
  if (items?.some(a => a.waiting || a.turn === "waiting")) return "waiting";
  if (items?.some(a => a.running || a.turn === "running")) return "running";
  if (items?.some(a => a.queued || a.turn === "queued")) return "queued";
  return items?.find(a => branch || a.branch === row?.activeBranch)?.turn;
}

export function Modal({ title, children, close, wide }: {
  title: string; children: ReactNode; close(): void; wide?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current!;
    const before = document.activeElement;
    node.showModal();
    node.querySelector<HTMLElement>("[data-focus]")?.focus();
    return () => {
      node.close();
      if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true });
    };
  }, []);
  return <dialog ref={dialog} className={wide ? "wide" : ""} aria-labelledby="dialog-heading"
    onCancel={e => { e.preventDefault(); close(); }}
    onClick={e => { if (e.target === dialog.current && (e.clientX < e.currentTarget.getBoundingClientRect().left ||
      e.clientX > e.currentTarget.getBoundingClientRect().right || e.clientY < e.currentTarget.getBoundingClientRect().top ||
      e.clientY > e.currentTarget.getBoundingClientRect().bottom)) close(); }}>
    <header><h2 id="dialog-heading">{title}</h2><IconButton label="关闭" icon={X} onClick={close}/></header>
    <div className="modal-body">{children}</div>
  </dialog>;
}

export const message = (error: unknown) => error instanceof Error ? error.message : "操作未完成";
export type Run = (action: () => Promise<unknown>, success?: string) => void;
export function formatBytes(bytes: number) {
  const i = Math.min(4, Math.floor(Math.log(Math.max(1, bytes)) / Math.log(1024)));
  return (bytes / 1024 ** i).toFixed(i ? 1 : 0) + " " + ["B", "KiB", "MiB", "GiB", "TiB"][i];
}
export const clock = (date: number) => new Date(date).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
