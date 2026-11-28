import React from "react";
import type { CapabilitySet, ProjectSnapshot } from "@ave/contracts";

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
}

export function TopBar({
  workspace,
  onWorkspaceChange,
  connected,
  snapshot,
  capabilities,
  showRail,
  showTimeline,
  showAgent,
  maximizedPane,
  onToggleRail,
  onToggleTimeline,
  onToggleAgent,
  onToggleMaximize,
  onOpenPalette,
}: TopBarProps) {
  const ffmpegReady = capabilities?.deterministicBackends?.some(
    (b) => b.id === "ffmpeg" && b.available,
  );
  const gpuReady = Boolean(
    capabilities?.workerProfiles?.some(
      (w) => /gpu|cuda|vace|sam2/i.test(w.engine) || Boolean(w.modelDigest),
    ),
  );

  return (
    <header className="ave-topbar" aria-label="AVE Studio 顶栏">
      <div className="ave-topbar-left">
        <div className="ave-brand">
          <span className="ave-brand-mark" aria-hidden="true">
            A
          </span>
          <span>AVE Studio</span>
        </div>

        <nav className="ave-segmented" aria-label="工作区切换">
          <button
            type="button"
            className={workspace === "edit" ? "active" : ""}
            onClick={() => onWorkspaceChange("edit")}
          >
            剪辑 Edit
          </button>
          <button
            type="button"
            className={workspace === "object" ? "active" : ""}
            onClick={() => onWorkspaceChange("object")}
          >
            对象编辑 Object
          </button>
          <button
            type="button"
            className={workspace === "delivery" ? "active" : ""}
            onClick={() => onWorkspaceChange("delivery")}
          >
            审片与交付 Delivery
          </button>
        </nav>
      </div>

      <div className="ave-topbar-center">
        {snapshot ? (
          <div className="ave-project-pill" title={`项目 ID: ${snapshot.projectId}`}>
            <span>{snapshot.title}</span>
            <span className="ave-badge accent">rev {snapshot.revision}</span>
          </div>
        ) : (
          <span className="ave-status-msg">未选择项目 · 请在左侧新建或切换项目</span>
        )}
        {ffmpegReady && <span className="ave-badge ok">FFmpeg</span>}
        {capabilities && (
          <span className={`ave-badge ${gpuReady ? "violet" : ""}`}>
            {gpuReady ? "GPU Ready" : "CPU Mode"}
          </span>
        )}
      </div>

      <div className="ave-topbar-right">
        <span className={`ave-badge ${connected ? "ok" : "warn"}`}>
          {connected ? "● 已连接" : "○ 未连接"}
        </span>
        <button
          type="button"
          className={`ghost sm ${maximizedPane !== "none" ? "active" : ""}`}
          onClick={onToggleMaximize}
          title="最大化/还原当前监视器 (`)"
        >
          {maximizedPane !== "none" ? "还原视图" : "专注"}
        </button>
        <button
          type="button"
          className="ghost sm"
          onClick={onOpenPalette}
          title="打开命令面板 (Ctrl/Cmd+K)"
        >
          命令 <span className="ave-kbd">⌘K</span>
        </button>
        <div className="ave-segmented" aria-label="面板显示开关">
          <button
            type="button"
            className={showRail ? "active" : ""}
            onClick={onToggleRail}
            title="切换项目与素材栏"
          >
            素材栏
          </button>
          <button
            type="button"
            className={showTimeline ? "active" : ""}
            onClick={onToggleTimeline}
            title="切换底部时间线"
          >
            时间线
          </button>
          <button
            type="button"
            className={showAgent ? "active" : ""}
            onClick={onToggleAgent}
            title="切换右侧 Agent 与审批栏"
          >
            Agent
          </button>
        </div>
      </div>
    </header>
  );
}
