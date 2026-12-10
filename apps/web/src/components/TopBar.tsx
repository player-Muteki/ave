import React from "react";
import type { ProjectSnapshot } from "@ave/contracts";
import type { WorkspaceMode } from "../workspace-mode.js";
import { ModeSwitch, ToolButton } from "./WorkspaceControls.js";
import { Icon } from "./Icon.js";

interface TopBarProps {
  mode: WorkspaceMode;
  onModeChange: (mode: WorkspaceMode) => void;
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
  onOpenRemoteDevices?: () => void;
  editorActions: React.ReactNode;
  assistantButton: React.RefObject<HTMLButtonElement | null>;
  onAssistant: () => void;
  onExport: () => void;
}

export function TopBar(p: TopBarProps) {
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
            ? `版本 ${p.snapshot.revision}`
            : "本地视频编辑"}
        </span>
      </div>
      <div className="ave-topbar-right">
        {p.editorActions}
        <ToolButton icon="search" className="ave-topbar-btn" label="命令 ⌘K" onClick={p.onOpenPalette} />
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
          ref={p.mode === "manual" ? p.assistantButton : undefined}
          controls={p.mode === "manual" ? "workspace-conversation" : undefined}
          label={p.mode === "manual" ? "AI 会话" : "显示或收起右侧视频预览"}
          pressed={p.showPreview}
          onClick={p.mode === "manual" ? p.onAssistant : p.onTogglePreview}
        />
      </div>
    </header>
  );
}
