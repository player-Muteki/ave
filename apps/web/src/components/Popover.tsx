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
  const close = () => {
    panel.current?.hidePopover();
    setOpen(false);
    anchor.current?.focus();
  };
  useLayoutEffect(() => {
    if (!open || !panel.current || !anchor.current) return;
    const popup = panel.current;
    const place = () => {
      const rect = anchor.current!.getBoundingClientRect();
      const width = Math.min(side === "right" ? 340 : 280, innerWidth - 24);
      popup.style.width = `${width}px`;
      popup.style.maxHeight = `${Math.min(400, innerHeight - 32)}px`;
      const height = popup.offsetHeight;
      const left = side === "right" ? rect.right + 8 : rect.right - width;
      popup.style.left = `${Math.max(12, Math.min(left, innerWidth - width - 12))}px`;
      const top = side === "right" ? rect.top : rect.top - height - 8;
      popup.style.top = `${Math.max(12, Math.min(top, innerHeight - height - 12))}px`;
    };
    popup.showPopover();
    place();
    const observer = new ResizeObserver(place);
    observer.observe(popup);
    const selected =
      popup.querySelector<HTMLElement>(
        '[aria-checked="true"]:not(:disabled)',
      ) ?? popup.querySelector<HTMLElement>("button:not(:disabled),input");
    selected?.focus({ preventScroll: true });
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      popup.hidePopover();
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
        popover="auto"
        role={role}
        aria-label={label}
        className={`ave-popover ${className}`}
        onToggle={(event) => {
          const shown = (event.nativeEvent as ToggleEvent).newState === "open";
          setOpen(shown);
        }}
        onKeyDown={(event) => {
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
