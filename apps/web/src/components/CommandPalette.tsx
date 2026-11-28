import React, { useEffect, useMemo, useRef, useState } from "react";

export type PaletteCategory = "all" | "actions" | "views" | "assets";

export interface PaletteCommand {
  id: string;
  label: string;
  category: Exclude<PaletteCategory, "all">;
  hint?: string;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  commands: PaletteCommand[];
}

const CATEGORIES: Array<{ id: PaletteCategory; label: string }> = [
  { id: "all", label: "全部" },
  { id: "actions", label: "操作" },
  { id: "views", label: "视图" },
  { id: "assets", label: "素材" },
];

export function CommandPalette({ open, onClose, commands }: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<PaletteCategory>("all");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return commands.filter((c) => {
      if (category !== "all" && c.category !== category) return false;
      if (!q) return true;
      return c.label.toLowerCase().includes(q) || (c.hint ?? "").toLowerCase().includes(q);
    });
  }, [commands, query, category]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [query, category, open]);

  useEffect(() => {
    if (!open) return;
    previousFocus.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setQuery("");
    setCategory("all");
    setSelectedIdx(0);
    inputRef.current?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "Tab") {
        e.preventDefault();
        setCategory((curr) => {
          const idx = CATEGORIES.findIndex((c) => c.id === curr);
          return CATEGORIES[(idx + 1) % CATEGORIES.length]!.id;
        });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      previousFocus.current?.focus?.();
    };
  }, [open, onClose]);

  if (!open) return null;

  const activeIndex = filtered.length > 0 ? Math.min(selectedIdx, filtered.length - 1) : -1;

  const runSelected = (idx: number) => {
    const cmd = filtered[idx];
    if (!cmd) return;
    onClose();
    cmd.run();
  };

  return (
    <div
      className="ave-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="命令面板"
      data-focus-scope="palette"
      onClick={onClose}
    >
      <div className="ave-palette" onClick={(e) => e.stopPropagation()}>
        <div className="ave-palette-tabs" role="tablist" aria-label="命令分类">
          {CATEGORIES.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={category === tab.id}
              className={`ave-pane-tab ${category === tab.id ? "active" : ""}`}
              onClick={() => setCategory(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setSelectedIdx((i) => (filtered.length ? (i + 1) % filtered.length : 0));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setSelectedIdx((i) =>
                filtered.length ? (i - 1 + filtered.length) % filtered.length : 0,
              );
            } else if (e.key === "Enter" && activeIndex >= 0) {
              e.preventDefault();
              runSelected(activeIndex);
            }
          }}
          placeholder="搜索命令（↑/↓ 选择 · Tab 切换分类 · Enter 执行 · Esc 关闭）"
        />
        <div className="ave-palette-list" role="listbox" aria-label="命令列表">
          {filtered.length === 0 ? (
            <p className="ave-status-msg" style={{ padding: 10 }}>
              无匹配命令
            </p>
          ) : (
            filtered.map((cmd, idx) => (
              <button
                key={cmd.id}
                type="button"
                role="option"
                aria-selected={idx === activeIndex}
                className={`ave-palette-item ${idx === activeIndex ? "selected" : ""}`}
                onMouseEnter={() => setSelectedIdx(idx)}
                onClick={() => runSelected(idx)}
              >
                <span>{cmd.label}</span>
                {cmd.hint && <span className="ave-kbd">{cmd.hint}</span>}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
