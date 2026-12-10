import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";

/** The inspector can share a row only while both the chat and the edit surface fit. */
export function useManualConversation({ enabled, rail, gesture, setOpen, unmaximize }: {
  enabled: boolean;
  rail: number;
  gesture: RefObject<boolean>;
  setOpen: (open: boolean) => void;
  unmaximize: () => void;
}) {
  const query = `(min-width: ${48 + rail + 600 + 320}px)`;
  const [fits, setFits] = useState(() => window.matchMedia(query).matches);
  const trigger = useRef<HTMLButtonElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const origin = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!enabled) return;
    const media = window.matchMedia(query);
    const update = () => { if (!gesture.current) setFits(media.matches); };
    const afterGesture = () => queueMicrotask(update);
    update();
    media.addEventListener("change", update);
    window.addEventListener("pointerup", afterGesture);
    window.addEventListener("pointercancel", afterGesture);
    window.addEventListener("blur", afterGesture);
    return () => {
      media.removeEventListener("change", update);
      window.removeEventListener("pointerup", afterGesture);
      window.removeEventListener("pointercancel", afterGesture);
      window.removeEventListener("blur", afterGesture);
    };
  }, [enabled, query, gesture]);
  const open = useCallback((intent: "read" | "write") => {
    const active = document.activeElement;
    origin.current = active instanceof HTMLElement && !active.closest('dialog, .ave-agent-slot') ? active : trigger.current;
    unmaximize();
    setOpen(true);
    requestAnimationFrame(() => {
      const target = intent === "write" ? composer.current : trigger.current;
      target?.focus({ preventScroll: true });
    });
  }, [setOpen, unmaximize]);
  const close = useCallback(() => {
    setOpen(false);
    requestAnimationFrame(() => {
      const el = origin.current;
      (el?.isConnected && el.getClientRects().length ? el : trigger.current)?.focus({ preventScroll: true });
    });
  }, [setOpen]);
  return { trigger, composer, open, close, docked: fits };
}
