import React, { useEffect, useMemo, useRef, useState } from "react";
import type { AveClient } from "@ave/client-sdk";
import type { ProjectSnapshot } from "@ave/contracts";
import { Modal } from "./Modal.js";

export type PaletteCategory =
  "all" | "navigation" | "actions" | "views" | "assets";

export interface PaletteCommand {
  id: string;
  label: string;
  category: Exclude<PaletteCategory, "all">;
  hint?: string;
  run: () => void;
}
interface Destination {
  projectId: string;
  conversationId?: string;
  label: string;
  hint: string;
}

function chatDestinations(snapshot: ProjectSnapshot): Destination[] {
  const { projectId, title } = snapshot;
  const chats: Destination[] = (snapshot.conversations ?? []).map((chat) => ({
    projectId,
    conversationId: chat.conversationId,
    label: chat.title,
    hint: title,
  }));
  if (snapshot.planningRuns?.some((run) => !run.conversationId)) {
    chats.push({
      projectId,
      conversationId: "legacy",
      label: "以前的对话",
      hint: title,
    });
  }
  return chats;
}

export function destinationId(projectId: string, conversationId?: string) {
  return JSON.stringify([projectId, conversationId ?? null]);
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  commands: PaletteCommand[];
  client: AveClient | null;
  current: ProjectSnapshot | null;
  recent: readonly string[];
  onNavigate: (projectId: string, conversationId?: string) => void;
}

const CATEGORIES: Array<{ id: PaletteCategory; label: string }> = [
  { id: "all", label: "全部" },
  { id: "navigation", label: "项目与聊天" },
  { id: "actions", label: "操作" },
  { id: "views", label: "视图" },
  { id: "assets", label: "素材" },
];
const PAGE_SIZE = 60;

export function CommandPalette({ open, ...props }: CommandPaletteProps) {
  return open ? <OpenCommandPalette {...props} /> : null;
}

function OpenCommandPalette({
  onClose,
  commands,
  client,
  current,
  recent,
  onNavigate,
}: Omit<CommandPaletteProps, "open">) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<PaletteCategory>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [destinations, setDestinations] = useState<Destination[]>([]);
  const [loading, setLoading] = useState(Boolean(client));
  const [loadError, setLoadError] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const currentId = current?.projectId;
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // v1 lists only authorized project summaries. Read chat names lazily while the
  // palette is open, dropping each full snapshot immediately after projection.
  useEffect(() => {
    setDestinations([]);
    setLoading(Boolean(client));
    setLoadError(!client);
    if (!client) return;
    let closed = false;
    async function loadDirectory(connected: AveClient) {
      const { projects } = await connected.listProjects();
      if (closed) return;
      setDestinations(
        projects.map(({ projectId, title }) => ({
          projectId,
          label: title,
          hint: "项目",
        })),
      );
      let next = 0;
      async function loadChats() {
        while (!closed && next < projects.length) {
          const { projectId } = projects[next++]!;
          if (projectId === currentId) continue;
          try {
            const snap = await connected.getProject(projectId);
            if (closed) return;
            const chats = chatDestinations(snap);
            if (chats.length) setDestinations((rows) => [...rows, ...chats]);
          } catch {
            if (!closed) setLoadError(true);
          }
        }
      }
      await Promise.all(
        Array.from({ length: Math.min(3, projects.length) }, loadChats),
      );
    }
    void loadDirectory(client)
      .catch(() => {
        if (!closed) setLoadError(true);
      })
      .finally(() => {
        if (!closed) setLoading(false);
      });
    return () => {
      closed = true;
    };
  }, [client, currentId]);

  const indexed = useMemo(() => {
    if (
      !current ||
      !destinations.some((row) => row.projectId === current.projectId)
    )
      return destinations;
    return [
      ...destinations.filter((row) => row.projectId !== current.projectId),
      { projectId: current.projectId, label: current.title, hint: "项目" },
      ...chatDestinations(current),
    ];
  }, [current, destinations]);

  const navigation = useMemo(
    () =>
      indexed.map((entry): PaletteCommand => ({
        id: destinationId(entry.projectId, entry.conversationId),
        label: entry.label,
        hint: entry.hint,
        category: "navigation",
        run: () => onNavigate(entry.projectId, entry.conversationId),
      })),
    [indexed, onNavigate],
  );
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const rows = [...commands, ...navigation].filter(
      (c) =>
        (category === "all" || c.category === category) &&
        (!q ||
          c.label.toLowerCase().includes(q) ||
          c.hint?.toLowerCase().includes(q)),
    );
    const rank = new Map(recent.map((id, index) => [id, index]));
    return rows.sort((a, b) => {
      if (q) {
        const score = (entry: PaletteCommand) =>
          entry.label.toLowerCase() === q
            ? 0
            : entry.label.toLowerCase().startsWith(q)
              ? 1
              : 2;
        const match = score(a) - score(b);
        if (match) return match;
      }
      return (rank.get(a.id) ?? rank.size) - (rank.get(b.id) ?? rank.size);
    });
  }, [commands, navigation, category, query, recent]);
  const index = Math.max(
    0,
    filtered.findIndex((row) => row.id === selectedId),
  );
  const start = Math.floor(index / limit) * limit;
  const end = start + limit;
  const selectCategory = (value: PaletteCategory) => {
    setCategory(value);
    setSelectedId(null);
    setLimit(PAGE_SIZE);
  };
  function run(cmd: PaletteCommand) {
    onClose();
    cmd.run();
  }
  return (
    <Modal open title="命令面板" onClose={onClose}>
      <div className="ave-palette" data-focus-scope="palette">
        <div className="ave-palette-tabs" role="tablist" aria-label="命令分类">
          {CATEGORIES.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={category === tab.id}
              className={`ave-pane-tab ${category === tab.id ? "active" : ""}`}
              onClick={() => selectCategory(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <input
          ref={inputRef}
          aria-label="搜索项目、聊天、素材或命令"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setSelectedId(null);
            setLimit(PAGE_SIZE);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Tab") {
              event.preventDefault();
              const i = CATEGORIES.findIndex((item) => item.id === category);
              selectCategory(
                CATEGORIES[
                  (i + (event.shiftKey ? -1 : 1) + CATEGORIES.length) %
                    CATEGORIES.length
                ]!.id,
              );
            } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              if (!filtered.length) return;
              const next =
                (index +
                  (event.key === "ArrowDown" ? 1 : -1) +
                  filtered.length) %
                filtered.length;
              setSelectedId(filtered[next]!.id);
              requestAnimationFrame(() =>
                listRef.current
                  ?.querySelector('[aria-selected="true"]')
                  ?.scrollIntoView({ block: "nearest" }),
              );
            } else if (event.key === "Enter" && filtered[index]) {
              event.preventDefault();
              run(filtered[index]);
            }
          }}
          placeholder="搜索项目、聊天、素材或命令…"
        />
        {(loading || loadError) &&
          (category === "all" || category === "navigation") && (
            <p className="ave-palette-note" role="status">
              {loading
                ? "正在读取项目聊天…"
                : client
                  ? "部分项目未能读取，重新打开搜索可重试。"
                  : "后台未连接，项目与聊天暂时无法读取。"}
            </p>
          )}
        <div
          ref={listRef}
          className="ave-palette-list"
          role="listbox"
          aria-label="命令列表"
        >
          {!filtered.length && !loading && (
            <p className="ave-palette-note">无匹配结果</p>
          )}
          {filtered.slice(start, end).map((cmd, i) => (
            <button
              key={cmd.id}
              type="button"
              role="option"
              aria-selected={start + i === index}
              className={`ave-palette-item ${start + i === index ? "selected" : ""}`}
              onMouseEnter={() => setSelectedId(cmd.id)}
              onClick={() => run(cmd)}
            >
              <span>{cmd.label}</span>
              {cmd.hint && <span className="ave-kbd">{cmd.hint}</span>}
            </button>
          ))}
          {filtered.length > end && (
            <button
              type="button"
              className="ghost"
              onClick={() => setLimit(limit + PAGE_SIZE)}
            >
              载入更多（{filtered.length - end}）
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}
