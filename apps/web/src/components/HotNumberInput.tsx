import React, { useRef, useState } from "react";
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

  const onScrubDown = (e: React.PointerEvent<HTMLSpanElement>) => {
    e.preventDefault();
    startX.current = e.clientX;
    origStr.current = value;
    origVal.current = Number.parseFloat(value) || 0;
    setScrubbing(true);
    document.body.style.cursor = "ew-resize";

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX.current;
      const mult = ev.shiftKey ? 5 : ev.altKey ? 0.1 : 1;
      const next = Math.max(min, Math.min(max, origVal.current + (dx / 8) * step * mult));
      onChange(secondsToCleanString(next, 3));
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
      window.removeEventListener("keydown", onKey);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup);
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
        title={title}
      />
    </label>
  );
}
