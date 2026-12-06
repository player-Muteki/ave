import React from "react";
import { Icon } from "./Icon.js";

/** Application navigation stays separate from the collapsible project list. */
export function AppNavRail({
  homeActive,
  projectsVisible,
  accountActive,
  connected,
  status,
  onHome,
  onToggleProjects,
  onSearch,
  onSettings,
  onAccount,
}: {
  homeActive: boolean;
  projectsVisible: boolean;
  accountActive: boolean;
  connected: boolean;
  status: string;
  onHome: () => void;
  onToggleProjects: () => void;
  onSearch: () => void;
  onSettings: () => void;
  onAccount: () => void;
}) {
  return (
    <nav
      className="ave-app-nav"
      aria-label="应用导航"
      data-focus-scope="navigation"
    >
      <div className="ave-app-nav-top">
        <button
          type="button"
          className={`ghost ave-app-nav-button ${homeActive ? "active" : ""}`}
          aria-label="主页"
          title="主页"
          aria-current={homeActive ? "page" : undefined}
          onClick={onHome}
        >
          <Icon name="home" />
        </button>
        <button
          type="button"
          className="ghost ave-app-nav-button ave-panel-toggle"
          aria-label="项目与聊天"
          title="显示或收起项目与聊天"
          aria-pressed={projectsVisible}
          onClick={onToggleProjects}
        >
          <Icon name="sidebarLeft" />
        </button>
        <button
          type="button"
          className="ghost ave-app-nav-button"
          aria-label="搜索与命令"
          title="搜索与命令 ⌘K"
          onClick={onSearch}
        >
          <Icon name="search" />
        </button>
      </div>
      <div className="ave-app-nav-bottom">
        <button
          type="button"
          className="ghost ave-app-nav-button"
          aria-label="侧栏应用设置"
          title="应用设置"
          onClick={onSettings}
        >
          <Icon name="settings" />
        </button>
        <span
          role="status"
          className={`ave-nav-connection ${connected ? "connected" : ""}`}
          aria-label={connected ? "后台已连接" : "后台未连接"}
          title={status}
        >
          <span
            className={`ave-status-dot ${connected ? "attention" : "needs_input"}`}
            aria-hidden="true"
          />
        </span>
        <button
          type="button"
          className={`ghost ave-app-nav-button ave-account-entry ${accountActive ? "active" : ""}`}
          aria-label="登录与模型授权"
          title="登录与模型授权"
          aria-pressed={accountActive}
          onClick={onAccount}
        >
          <Icon name="account" />
        </button>
      </div>
    </nav>
  );
}
