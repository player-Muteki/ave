import React, { useEffect, useRef } from "react";
import type { ProjectSnapshot } from "@ave/contracts";
import type { WorkspaceMode } from "../workspace-mode.js";
import { ModeSwitch, ToolButton } from "./WorkspaceControls.js";
import { Icon } from "./Icon.js";

interface TopBarProps {
  mode: WorkspaceMode;
  onModeChange: (mode: WorkspaceMode) => void;
  tabSwitch: boolean;
  connected: boolean;
  snapshot: ProjectSnapshot | null;
  chatTitle?: string;
  showRail: boolean;
  showTimeline: boolean;
  showPreview: boolean;
  compactPreview: boolean;
  onCompactPreview: () => void;
  maximizedPane: "none" | "source" | "program";
  onToggleRail: () => void;
  onToggleTimeline: () => void;
  onTogglePreview: () => void;
  onToggleMaximize: () => void;
  onOpenPalette: () => void;
  onOpenDesktopEditor?: () => void;
  onOpenPanel: (tab: "approvals" | "jobs" | "models") => void;
  onOpenRemoteDevices?: () => void;
  editorActions: React.ReactNode;
  onAssistant: () => void;
  onExport: () => void;
}

export function TopBar(p: TopBarProps) {
  const menuRef = useRef<HTMLDetailsElement>(null);
  const closeMenu = () => {
    const el = menuRef.current;
    if (el?.open) {
      el.open = false;
      if (document.activeElement instanceof HTMLElement && el.contains(document.activeElement)) {
        document.activeElement.blur();
      }
    }
  };
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const el = menuRef.current;
      if (el?.open && event.target instanceof Node && !el.contains(event.target)) {
        el.open = false;
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const el = menuRef.current;
      if (el?.open && event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeMenu();
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, []);
  const pending =
    p.snapshot?.approvals.filter((a) => a.status === "pending").length ?? 0;
  return (
    <header className="ave-topbar" aria-label="AVE Studio 顶栏">
      <ToolButton
        icon="sidebarLeft"
        className="ave-panel-toggle"
        label="显示或收起项目与素材"
        pressed={p.showRail}
        onClick={p.onToggleRail}
      />
      <span className="ave-brand" aria-label="AVE Studio">
        AVE
      </span>
      <ModeSwitch
        mode={p.mode}
        onChange={p.onModeChange}
        tabSwitch={p.tabSwitch}
      />
      <div className="ave-project-title">
        <strong>{p.snapshot?.title ?? "未命名项目"}</strong>
        {p.mode === "ai" && p.chatTitle && (
          <span
            className="ave-current-chat"
            aria-label="当前聊天"
            title={p.chatTitle}
          >
            {p.chatTitle}
          </span>
        )}
        <span className="ave-status-msg">
          {p.snapshot
            ? `版本 ${p.snapshot.revision} · 原片保留`
            : "本地视频编辑"}
        </span>
      </div>
      <div className="ave-topbar-right">
        {p.editorActions}
        {p.mode === "manual" && (
          <button className="ghost" onClick={p.onAssistant}>
            助手
          </button>
        )}
        {p.mode === "manual" && (
          <>
            <button
              type="button"
              className="ghost ave-pending-button"
              onClick={() => p.onOpenPanel("approvals")}
            >
              审批{pending > 0 && <span className="ave-count">{pending}</span>}
            </button>
            <button
              type="button"
              className="ghost"
              onClick={() => p.onOpenPanel("jobs")}
            >
              任务
            </button>
          </>
        )}
        {p.mode === "ai" && (
          <button
            type="button"
            className="ghost ave-compact-preview"
            aria-pressed={p.compactPreview}
            onClick={p.onCompactPreview}
          >
            {p.compactPreview ? "返回对话" : "查看视频"}
          </button>
        )}
        <ToolButton icon="search" label="命令 ⌘K" onClick={p.onOpenPalette} />
        <details ref={menuRef} className="ave-view-menu">
          <summary aria-label="显示与布局" title="显示与布局">
            <Icon name="panels" />
          </summary>
          <div
            className="ave-menu-content"
            onClick={(event) => {
              if (event.target instanceof Element && event.target.closest("button")) {
                closeMenu();
              }
            }}
          >
            {p.onOpenDesktopEditor && (
              <button
                type="button"
                className="ghost"
                onClick={p.onOpenDesktopEditor}
              >
                旧版独立草稿
              </button>
            )}

            <button
              type="button"
              className="ghost"
              aria-pressed={p.showRail}
              onClick={p.onToggleRail}
            >
              素材栏
            </button>
            {p.mode === "manual" ? (
              <button
                type="button"
                className="ghost"
                aria-pressed={p.showTimeline}
                onClick={p.onToggleTimeline}
              >
                时间线
              </button>
            ) : (
              <button
                type="button"
                className="ghost"
                aria-pressed={p.showPreview}
                onClick={p.onTogglePreview}
              >
                视频预览
              </button>
            )}
            <button
              type="button"
              className="ghost"
              onClick={p.onToggleMaximize}
            >
              {p.maximizedPane === "none" ? "专注预览" : "还原布局"}
            </button>
            <button
              type="button"
              className="ghost"
              onClick={() => p.onOpenPanel("models")}
            >
              模型与授权
            </button>
            {p.onOpenRemoteDevices && (
              <button
                type="button"
                className="ghost"
                onClick={p.onOpenRemoteDevices}
              >
                远程设备
              </button>
            )}
          </div>
        </details>

        <button
          type="button"
          className="ave-export-button"
          disabled={!p.snapshot}
          onClick={p.onExport}
        >
          <Icon name="export" />
          导出
        </button>
        <ToolButton
          icon="sidebarRight"
          className="ave-panel-toggle"
          label={p.mode === "ai" ? "显示或收起右侧视频预览" : "显示或收起右侧助手面板"}
          pressed={p.showPreview}
          onClick={p.mode === "ai" ? p.onTogglePreview : p.onAssistant}
        />
      </div>
    </header>
  );
}
