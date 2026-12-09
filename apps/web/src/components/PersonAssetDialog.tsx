import React, { useEffect, useRef, useState } from "react";
import { formatError } from "../workbench-state.js";
import { Modal } from "./Modal.js";
import { validatePersonPng } from "./person-png.js";

export function PersonAssetDialog({ open, projectTitle, scopeNotice, continueLabel, initialText,
  onImport, onOpenChatGpt, onBusy, onContinue, onClose }: {
  open: boolean;
  projectTitle: string;
  scopeNotice?: string;
  continueLabel?: string;
  initialText: string;
  onImport: (file: File) => Promise<string>;
  onOpenChatGpt: () => Promise<void>;
  onBusy?: (busy: boolean) => void;
  onContinue?: (assetId: string) => Promise<void>;
  onClose: () => void;
}) {
  const [description, setDescription] = useState(initialText);
  const [asset, setAsset] = useState<{ id: string; name: string } | null>(null);
  const [action, setAction] = useState<"copy" | "open" | "import" | "continue" | null>(null);
  const busy = action !== null;
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const working = useRef(false);
  const choosing = useRef(false);
  const picker = useRef<HTMLInputElement>(null);
  const descriptionField = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const input = picker.current;
    const cancel = () => { choosing.current = false; };
    input?.addEventListener("cancel", cancel);
    return () => { cancel(); input?.removeEventListener("cancel", cancel); };
  }, [open, asset]);

  async function perform(kind: NonNullable<typeof action>, operation: () => Promise<void>) {
    if (working.current) return;
    working.current = true;
    setAction(kind);
    onBusy?.(true);
    setError("");
    try {
      await operation();
    } catch (err) {
      setError(formatError(err));
    } finally {
      working.current = false;
      setAction(null);
      onBusy?.(false);
    }
  }

  async function copyDescription() {
    try {
      await navigator.clipboard.writeText(description.trim());
      setCopied(true);
    } catch {
      descriptionField.current?.focus();
      descriptionField.current?.select();
      throw new Error("人物描述已选中，请使用系统复制快捷键。");
    }
  }

  return (
    <Modal open={open} title="人物素材" onClose={onClose}>
      {asset ? (
        <p role="status">已将「{asset.name}」加入「{projectTitle}」的素材库。</p>
      ) : (
        <>
          <p className="ave-status-msg">AVE 可使用已登录的 ChatGPT 账号规划剪辑。当前登录授权不提供直接生图。你可以到 ChatGPT 粘贴人物描述，下载透明背景 PNG，再将图片导入当前项目。</p>
          <label className="ave-dialog-field">人物描述
            <textarea rows={4} maxLength={2000} ref={descriptionField} value={description}
              placeholder="例如，一位侧身坐着的白发老人，全身，暖色侧光，透明背景"
              onChange={event => { setDescription(event.currentTarget.value); setCopied(false); setError(""); }} />
          </label>
          <div className="ave-card-actions">
            <button type="button" className="secondary" disabled={busy || !description.trim()}
              onClick={() => void perform("copy", copyDescription)}>复制人物描述</button>
            <button type="button" className="secondary" disabled={busy}
              onClick={() => void perform("open", async () => {
                try { await onOpenChatGpt(); }
                catch { throw new Error("无法打开 ChatGPT，请在浏览器中访问 chatgpt.com。"); }
              })}>打开 ChatGPT</button>
          </div>
          {copied && <p role="status">已复制人物描述。</p>}
          <input type="file" ref={picker} accept="image/png,.png" aria-label="选择人物 PNG" hidden
            onChange={event => {
              choosing.current = false;
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (file) void perform("import", async () => {
                await validatePersonPng(file);
                const id = await onImport(file);
                if (!id) throw new Error("导入未返回素材编号，请检查项目素材库。");
                setAsset({ id, name: file.name });
              });
            }} />
        </>
      )}
      {scopeNotice && <p className="ave-status-msg">{scopeNotice}</p>}
      {error && <p role="alert">{error}</p>}
      <div className="ave-card-actions">
        {asset ? (
          <>
            {onContinue && <button type="button" className="primary" disabled={busy}
              onClick={() => void perform("continue", async () => { await onContinue(asset.id); onClose(); })}>
              {continueLabel ?? "使用这张图继续原编辑请求"}
            </button>}
            <button type="button" className="secondary" disabled={busy} onClick={() => {
              setAsset(null); setError(""); setCopied(false);
            }}>选择其他人物 PNG</button>
            <button type="button" className="secondary" onClick={onClose}>完成</button>
          </>
        ) : (
          <>
            <button type="button" className="primary" disabled={busy} onClick={() => {
              if (choosing.current || !picker.current) return;
              choosing.current = true;
              picker.current.click();
            }}>{action === "import" ? "正在导入…" : "导入人物 PNG"}</button>
            <button type="button" className="secondary" onClick={onClose}>取消</button>
          </>
        )}
      </div>
    </Modal>
  );
}
