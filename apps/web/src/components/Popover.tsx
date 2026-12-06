import React, { useId, useLayoutEffect, useRef, useState } from "react";

/** Native top-layer popover: escapes panel clipping and inherits studio tokens. */
export function Popover({
  label,
  trigger,
  children,
  className = "",
  triggerClassName = "",
  side = "top",
  role = "dialog",
  onOpen,
}: {
  label: string;
  trigger: React.ReactNode;
  children: (close: () => void) => React.ReactNode;
  className?: string;
  triggerClassName?: string;
  side?: "top" | "right";
  role?: "dialog" | "menu";
  onOpen?: () => void;
}) {
  const id = useId();
  const anchor = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  openRef.current = open;
  const close = (restoreFocus = true) => {
    if (!openRef.current) return;
    try {
      panel.current?.hidePopover();
    } catch {
      // ignore if already hidden
    }
    setOpen(false);
    if (restoreFocus) anchor.current?.focus();
  };
  useLayoutEffect(() => {
    if (!open || !panel.current || !anchor.current) return;
    const popup = panel.current;
    const place = () => {
      if (!anchor.current) return;
      const rect = anchor.current.getBoundingClientRect();
      const width = Math.min(side === "right" ? 340 : 280, innerWidth - 24);
      popup.style.width = `${width}px`;
      popup.style.maxHeight = `${Math.min(400, innerHeight - 32)}px`;
      const height = popup.offsetHeight;
      const left = side === "right" ? rect.right + 8 : rect.right - width;
      popup.style.left = `${Math.max(12, Math.min(left, innerWidth - width - 12))}px`;
      const top = side === "right" ? rect.top : rect.top - height - 8;
      popup.style.top = `${Math.max(12, Math.min(top, innerHeight - height - 12))}px`;
    };
    try {
      popup.showPopover();
    } catch {
      // ignore if already open
    }
    place();
    const observer = new ResizeObserver(place);
    observer.observe(popup);
    const selected =
      popup.querySelector<HTMLElement>(
        '[aria-checked="true"]:not(:disabled)',
      ) ?? popup.querySelector<HTMLElement>("button:not(:disabled),input");
    selected?.focus({ preventScroll: true });
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (popup.contains(target) || anchor.current?.contains(target)) return;
      close(false);
    };
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
      try {
        popup.hidePopover();
      } catch {
        // ignore if already hidden
      }
    };
  }, [open, side]);
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className={`ghost ${triggerClassName}`}
        aria-label={label}
        title={label}
        aria-haspopup={role}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          if (open) close();
          else {
            setOpen(true);
            onOpen?.();
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setOpen(true);
            onOpen?.();
          }
        }}
      >
        {trigger}
      </button>
      <div
        id={id}
        ref={panel}
        popover="manual"
        role={role}
        aria-label={label}
        className={`ave-popover ${className}`}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.key === "Process" || event.keyCode === 229) return;
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close();
          }
          if (
            !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) ||
            event.target instanceof HTMLInputElement
          )
            return;
          const items = [
            ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
              "button:not(:disabled)",
            ),
          ];
          if (!items.length) return;
          event.preventDefault();
          const current = items.indexOf(
            document.activeElement as HTMLButtonElement,
          );
          const index =
            event.key === "Home"
              ? 0
              : event.key === "End"
                ? items.length - 1
                : current < 0
                  ? event.key === "ArrowDown"
                    ? 0
                    : items.length - 1
                  : (current +
                      (event.key === "ArrowDown" ? 1 : -1) +
                      items.length) %
                    items.length;
          items[index]?.focus();
        }}
      >
        {open && children(close)}
      </div>
    </>
  );
}
