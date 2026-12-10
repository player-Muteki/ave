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
}: {
  mode: WorkspaceMode;
  onChange: (mode: WorkspaceMode) => void;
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
    </nav>
  );
}

export function ToolButton({
  icon,
  label,
  onClick,
  pressed,
  controls,
  ref,
  disabled,
  className = "",
}: {
  icon: React.ComponentProps<typeof Icon>["name"];
  label: string;
  onClick: () => void;
  pressed?: boolean;
  controls?: string;
  ref?: React.Ref<HTMLButtonElement>;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      className={`ghost icon-button ${className}`.trim()}
      aria-label={label}
      title={label}
      ref={ref}
      aria-controls={controls}
      aria-expanded={controls ? pressed : undefined}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon name={icon} />
    </button>
  );
}
