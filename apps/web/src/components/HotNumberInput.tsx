import React, { useEffect, useRef, useState } from "react";
import { secondsToCleanString } from "../workbench-state.js";

interface HotNumberInputProps {
  label: string;
  ariaLabel: string;
  value: string;
  onChange: (next: string) => void;
  min?: number;
  max?: number;
  step?: number;
  title?: string;
}

export function HotNumberInput({
  label,
  ariaLabel,
  value,
  onChange,
  min = 0,
  max = 36000,
  step = 0.04,
  title,
}: HotNumberInputProps) {
  const [scrubbing, setScrubbing] = useState(false);
  const startX = useRef(0);
  const origVal = useRef(0);
  const origStr = useRef(value);
  const cleanupRef = useRef<(() => void) | null>(null);
  useEffect(
    () => () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    },
    [],
  );

  const clampFormat = (raw: number) => {
    const clamped = Math.max(min, Math.min(max, raw));
    const adjusted = clamped === min && min > 0 ? Math.ceil(min * 1000) / 1000 : clamped;
    return secondsToCleanString(adjusted, 3);
  };

  const onScrubDown = (e: React.PointerEvent<HTMLSpanElement>) => {
    if (e.button !== 0 || !e.isPrimary) return;
    e.preventDefault();
    cleanupRef.current?.();
    startX.current = e.clientX;
    origStr.current = value;
    const parsed = Number.parseFloat(value);
    origVal.current = Math.max(min, Math.min(max, Number.isFinite(parsed) ? parsed : min));
    setScrubbing(true);
    document.body.style.cursor = "ew-resize";

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX.current;
      const mult = ev.shiftKey ? 5 : ev.altKey ? 0.1 : 1;
      onChange(clampFormat(origVal.current + (dx / 8) * step * mult));
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        onChange(origStr.current);
        cleanup();
      }
    };
    const cleanup = () => {
      setScrubbing(false);
      document.body.style.cursor = "";
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      window.removeEventListener("blur", cleanup);
      window.removeEventListener("keydown", onKey);
      if (cleanupRef.current === cleanup) cleanupRef.current = null;
    };
    cleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
    window.addEventListener("blur", cleanup);
    window.addEventListener("keydown", onKey);
  };

  return (
    <label className="ave-field-inline" title={title ?? `${ariaLabel}（按住标签左右拖动可微调，Shift 粗调 / Alt 精调）`}>
      <span
        className={`ave-hot-label ${scrubbing ? "scrubbing" : ""}`}
        onPointerDown={onScrubDown}
      >
        {label}
      </span>
      <input
        className="num-input ave-hot-input"
        aria-label={ariaLabel}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={(e) => {
          const parsed = Number.parseFloat(e.target.value);
          onChange(clampFormat(Number.isFinite(parsed) ? parsed : min));
        }}
        title={title}
      />
    </label>
  );
}
