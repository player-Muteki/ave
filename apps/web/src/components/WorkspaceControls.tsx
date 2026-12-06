import React, { useRef } from "react";
import type { WorkspaceMode } from "../workspace-mode.js";
import { Icon } from "./Icon.js";

/** Keep drafts mounted while a hidden workspace stops reconciling streamed updates. */
export function RetainedView({
  active,
  children,
}: {
  active: boolean;
  children: React.ReactNode;
}) {
  const retained = useRef(children);
  if (active) retained.current = children;
  return <>{retained.current}</>;
}

export function ModeSwitch({
  mode,
  onChange,
  tabSwitch,
}: {
  mode: WorkspaceMode;
  onChange: (mode: WorkspaceMode) => void;
  tabSwitch: boolean;
}) {
  return (
    <nav className="ave-mode-switch" aria-label="工作模式">
      {(
        [
          ["ai", "审片"],
          ["manual", "精剪"],
        ] as const
      ).map(([value, title]) => (
        <button
          key={value}
          type="button"
          className="ghost"
          aria-pressed={mode === value}
          onClick={() => onChange(value)}
        >
          {title}
        </button>
      ))}
      {tabSwitch && <kbd title="非输入状态下切换工作模式">F6 切换</kbd>}
    </nav>
  );
}

export function ToolButton({
  icon,
  label,
  onClick,
  pressed,
  disabled,
  className = "",
}: {
  icon: React.ComponentProps<typeof Icon>["name"];
  label: string;
  onClick: () => void;
  pressed?: boolean;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      className={`ghost icon-button ${className}`.trim()}
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon name={icon} />
    </button>
  );
}
