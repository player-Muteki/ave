import React from "react";
import type { CapabilitySet, ProjectSnapshot } from "@ave/contracts";
import { Icon } from "./Icon.js";
export type WorkspaceMode = "edit" | "object" | "delivery";
interface TopBarProps {
  workspace: WorkspaceMode;
  onWorkspaceChange: (mode: WorkspaceMode) => void;
  connected: boolean;
  snapshot: ProjectSnapshot | null;
  capabilities: CapabilitySet | null;
  showRail: boolean;
  showTimeline: boolean;
  showAgent: boolean;
  maximizedPane: "none" | "source" | "program";
  onToggleRail: () => void;
  onToggleTimeline: () => void;
  onToggleAgent: () => void;
  onToggleMaximize: () => void;
  onOpenPalette: () => void;
  onSettings: () => void;
  onExport: () => void;
}
export function TopBar(p: TopBarProps) {
  return (
    <header className="ave-topbar" aria-label="AVE Studio 顶栏">
      <div className="ave-brand" aria-label="AVE Studio">
        AVE
        <span className="ave-brand-divider" />
      </div>
      <div className="ave-project-title">
        <strong>{p.snapshot?.title ?? "未命名项目"}</strong>
        <span className="ave-status-msg">
          {p.snapshot
            ? `版本 ${p.snapshot.revision} · 原片保留`
            : "本地视频编辑"}
        </span>
      </div>
      <nav className="ave-workspaces" aria-label="工作区切换">
        {(
          [
            ["edit", "剪辑"],
            ["object", "对象编辑"],
            ["delivery", "审片与交付"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={`ghost ${p.workspace === id ? "active" : ""}`}
            aria-pressed={p.workspace === id}
            onClick={() => p.onWorkspaceChange(id)}
          >
            {label}
          </button>
        ))}
      </nav>
      <select
        className="ave-compact-workspaces"
        aria-label="切换工作区"
        value={p.workspace}
        onChange={(e) => p.onWorkspaceChange(e.target.value as WorkspaceMode)}
      >
        <option value="edit">剪辑</option>
        <option value="object">对象编辑</option>
        <option value="delivery">审片与交付</option>
      </select>
      <div className="ave-topbar-right">
        <span
          className={`ave-connection ${p.connected ? "connected" : ""}`}
          aria-label={p.connected ? "后台已连接" : "后台未连接"}
        >
          {p.connected ? "已连接" : "未连接"}
        </span>
        <button
          type="button"
          className="ghost icon-button"
          aria-label="命令 ⌘K"
          title="命令面板 · ⌘ / Ctrl K"
          onClick={p.onOpenPalette}
        >
          <Icon name="search" />
        </button>
        <details className="ave-view-menu">
          <summary aria-label="显示与布局" title="显示与布局">
            <Icon name="panels" />
          </summary>
          <div className="ave-menu-content">
            <button
              type="button"
              className="ghost"
              aria-pressed={p.showRail}
              onClick={p.onToggleRail}
            >
              素材栏
            </button>
            <button
              type="button"
              className="ghost"
              aria-pressed={p.showTimeline}
              onClick={p.onToggleTimeline}
            >
              时间线
            </button>
            <button
              type="button"
              className="ghost"
              aria-pressed={p.showAgent}
              onClick={p.onToggleAgent}
            >
              AI 协作栏
            </button>
            <button
              type="button"
              className="ghost"
              onClick={p.onToggleMaximize}
            >
              {p.maximizedPane === "none" ? "专注预览" : "还原布局"}
            </button>
          </div>
        </details>
        <button
          type="button"
          className="ghost icon-button"
          aria-label="应用设置"
          onClick={p.onSettings}
        >
          <Icon name="settings" />
        </button>
        <button
          type="button"
          className="ave-export-button"
          disabled={!p.snapshot}
          onClick={p.onExport}
        >
          <Icon name="export" />
          导出
        </button>
      </div>
    </header>
  );
}
