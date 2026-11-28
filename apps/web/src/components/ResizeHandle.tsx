import React, { useRef, useState } from "react";

interface ResizeHandleProps {
  axis: "x" | "y";
  ariaLabel: string;
  onDelta: (deltaPx: number) => void;
  onReset?: () => void;
}

export function ResizeHandle({ axis, ariaLabel, onDelta, onReset }: ResizeHandleProps) {
  const [dragging, setDragging] = useState(false);
  const lastPos = useRef(0);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    lastPos.current = axis === "x" ? e.clientX : e.clientY;
    setDragging(true);
    document.body.style.cursor = axis === "x" ? "col-resize" : "row-resize";
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    const current = axis === "x" ? e.clientX : e.clientY;
    const delta = current - lastPos.current;
    if (delta !== 0) {
      lastPos.current = current;
      onDelta(delta);
    }
  };

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setDragging(false);
    document.body.style.cursor = "";
  };

  return (
    <div
      role="separator"
      aria-label={ariaLabel}
      aria-orientation={axis === "x" ? "vertical" : "horizontal"}
      className={`ave-resize-handle ${axis} ${dragging ? "dragging" : ""}`}
      title={`${ariaLabel}（拖拽调整，双击重置）`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={() => onReset?.()}
    />
  );
}
