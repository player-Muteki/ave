import React, { useEffect, useRef, useState } from "react";

interface ResizeHandleProps {
  axis: "x" | "y";
  ariaLabel: string;
  onDelta: (deltaPx: number) => void;
  onReset?: () => void;
}

export function ResizeHandle({
  axis,
  ariaLabel,
  onDelta,
  onReset,
}: ResizeHandleProps) {
  const [dragging, setDragging] = useState(false);
  const draggingRef = useRef(false);
  const lastPos = useRef(0);
  useEffect(
    () => () => {
      draggingRef.current = false;
      document.body.style.cursor = "";
    },
    [],
  );

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !e.isPrimary) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    lastPos.current = axis === "x" ? e.clientX : e.clientY;
    draggingRef.current = true;
    setDragging(true);
    document.body.style.cursor = axis === "x" ? "col-resize" : "row-resize";
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    const current = axis === "x" ? e.clientX : e.clientY;
    const delta = current - lastPos.current;
    if (delta !== 0) {
      lastPos.current = current;
      onDelta(delta);
    }
  };

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    draggingRef.current = false;
    setDragging(false);
    document.body.style.cursor = "";
  };

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label={ariaLabel}
      aria-orientation={axis === "x" ? "vertical" : "horizontal"}
      className={`ave-resize-handle ${axis} ${dragging ? "dragging" : ""}`}
      title={`${ariaLabel}（拖拽或方向键调整，双击或 Home 重置）`}
      onKeyDown={(event) => {
        const negative = axis === "x" ? "ArrowLeft" : "ArrowUp";
        const positive = axis === "x" ? "ArrowRight" : "ArrowDown";
        if (
          event.key === negative ||
          event.key === positive ||
          event.key === "Home"
        ) {
          event.preventDefault();
          event.stopPropagation();
          if (event.key === "Home") onReset?.();
          else
            onDelta(
              (event.key === negative ? -1 : 1) * (event.shiftKey ? 50 : 10),
            );
        }
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onDoubleClick={() => onReset?.()}
    />
  );
}
