import React, {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { PlanningRunSummary, ProjectSnapshot } from "@ave/contracts";
import { conversationTranscript, type LocalAgentMessage } from "../conversation-feed.js";
import { conversationReply } from "../agent-requests.js";
import { Modal } from "./Modal.js";
import { Icon } from "./Icon.js";

type Kind = "request" | "message";
interface Item {
  target?: { selector: string; index?: number; query?: string };
  kind: Kind;
  id: string;
}
interface Anchor {
  item?: Item;
  offset: number;
  top: number;
}
interface Page {
  size: number;
  end: number | null;
}
interface Position {
  pages: Record<Kind, Page>;
  anchor?: Anchor;
  follow: boolean;
  disclosures: Map<string, boolean>;
}
const sizes = { request: 20, message: 100 };
const sessions = new Map<string, Position>();
const disclosureContext = createContext<Map<string, boolean> | undefined>(
  undefined,
);
export const ConversationDisclosureProvider = disclosureContext.Provider;

function freshPage(kind: Kind): Page {
  return { size: sizes[kind], end: null };
}
function readSession(key?: string): Position {
  const previous = key ? sessions.get(key) : undefined;
  if (previous) return previous;
  return {
    pages: { request: freshPage("request"), message: freshPage("message") },
    follow: true,
    disclosures: new Map(),
  };
}

export function useToolDisclosure(runId: string, active: boolean) {
  const prefs = useContext(disclosureContext);
  const [manual, setManual] = useState(() => prefs?.get(runId));
  return [
    manual ?? active,
    (open: boolean) => {
      if (prefs) {
        prefs.delete(runId);
        prefs.set(runId, open);
        if (prefs.size > 128) prefs.delete(prefs.keys().next().value!);
      }
      setManual(open);
    },
  ] as const;
}

function itemOf(row: HTMLElement): Item {
  return row.hasAttribute("data-request-id")
    ? { kind: "request", id: row.dataset.requestId! }
    : { kind: "message", id: row.dataset.messageId! };
}
function captureAnchor(el: HTMLElement): Anchor {
  const top = el.getBoundingClientRect().top;
  const rows = el.querySelectorAll<HTMLElement>(
    "[data-request-id], [data-message-id]",
  );
  // Rows are in DOM/visual order. Avoid measuring the entire transcript on scroll.
  let left = 0,
    right = rows.length;
  while (left < right) {
    const mid = Math.floor((left + right) / 2);
    if (rows[mid].getBoundingClientRect().bottom <= top) left = mid + 1;
    else right = mid;
  }
  const row = rows[left];
  return {
    item: row ? itemOf(row) : undefined,
    offset: row ? row.getBoundingClientRect().top - top : 0,
    top: el.scrollTop,
  };
}
function findRow(el: HTMLElement, item: Item) {
  return el.querySelector<HTMLElement>(
    `[data-${item.kind}-id="${CSS.escape(item.id)}"]`,
  );
}
function align(el: HTMLElement, row: HTMLElement | Range, offset: number) {
  el.scrollTop +=
    row.getBoundingClientRect().top - el.getBoundingClientRect().top - offset;
}

function locateText(element: HTMLElement, query: string): Range | undefined {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  const text = nodes.map((node) => node.data).join("");
  const start = text.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
  if (start < 0) return;
  const targetEnd = Math.min(text.length, start + query.length);
  const range = document.createRange();
  let before = 0;
  let started = false;
  try {
    for (const node of nodes) {
      const end = before + node.length;
      if (!started && before <= start && start < end) {
        range.setStart(node, Math.max(0, Math.min(node.length, start - before)));
        started = true;
      }
      if (started && before < targetEnd && end >= targetEnd) {
        range.setEnd(node, Math.max(0, Math.min(node.length, targetEnd - before)));
        return range;
      }
      before = end;
    }
  } catch {
    return undefined;
  }
}
export function useConversationReader(
  key: string | undefined,
  enabled: boolean,
  records: { request: PlanningRunSummary[]; message: LocalAgentMessage[] },
  revision: unknown,
) {
  const counts = {
    request: records.request.length,
    message: records.message.length,
  };
  const state = useMemo(() => readSession(key), [key]);
  const [pages, setPages] = useState(state.pages);
  const [nearBottom, setNearBottom] = useState(state.follow);
  const streamRef = useRef<HTMLDivElement>(null);
  const pending = useRef<{ anchor: Anchor; focus?: boolean } | null>(null);
  const anchorToRestore = useRef<Anchor | undefined>(state.anchor);
  const previousTop = useRef<number | null>(null);
  const [, wake] = useState(0);

  useLayoutEffect(() => {
    if (!key) return;
    sessions.delete(key);
    sessions.set(key, state);
    if (sessions.size > 32) sessions.delete(sessions.keys().next().value!);
  }, [key, state]);
  useLayoutEffect(() => {
    const el = streamRef.current;
    if (!el || !enabled) return;
    anchorToRestore.current = state.follow ? undefined : state.anchor;
    return () => {
      CSS.highlights?.delete("ave-reading-match");
      if (!state.follow && el.clientHeight > 0)
        state.anchor = captureAnchor(el);
    };
  }, [enabled, state]);
  useLayoutEffect(() => {
    state.pages = pages;
    const el = streamRef.current;
    if (!enabled || !el || !el.clientHeight) return;
    const anchor = pending.current?.anchor ?? anchorToRestore.current;
    if (!anchor) return;
    const row = anchor.item && findRow(el, anchor.item);
    if (row) {
      align(el, row, anchor.offset);
      if (pending.current?.focus) {
        const target = anchor.item?.target;
        const part =
          target &&
          row.querySelectorAll<HTMLElement>(target.selector)[target.index ?? 0];
        CSS.highlights?.delete("ave-reading-match");
        if (part) {
          align(el, part, anchor.offset);
          const match = target.query
            ? locateText(part, target.query)
            : undefined;
          if (match) {
            if (CSS.highlights && typeof Highlight === "function")
              CSS.highlights.set("ave-reading-match", new Highlight(match));
            const clipped = part.querySelector<HTMLElement>(
              '.ave-user-prompt-body[data-expanded="false"]',
            );
            if (
              clipped &&
              match.getBoundingClientRect().bottom >
                clipped.getBoundingClientRect().bottom
            ) {
              // Native find and the chat index reveal the same expandable prompt.
              clipped
                .querySelector("p")
                ?.dispatchEvent(new Event("beforematch"));
              requestAnimationFrame(() => {
                if (
                  streamRef.current === el &&
                  row.contains(document.activeElement)
                )
                  align(el, match, anchor.offset);
              });
            } else align(el, match, anchor.offset);
          }
        }
        row.tabIndex = -1;
        row.focus({ preventScroll: true });
      }
    } else if (
      !anchor.item ||
      el.querySelector("[data-request-id],[data-message-id]")
    ) {
      const item = anchor.item;
      if (item) {
        const index =
          item.kind === "request"
            ? records.request.findIndex((run) => run.runId === item.id)
            : records.message.findIndex((message) => message.id === item.id);
        const page = bounds(item.kind);
        if (index >= 0 && (index < page.start || index >= page.end)) {
          setPages((current) => ({
            ...current,
            [item.kind]: {
              ...current[item.kind],
              end: Math.min(
                counts[item.kind],
                index + Math.ceil(current[item.kind].size / 2),
              ),
            },
          }));
          return;
        }
      }
      el.scrollTop = anchor.top;
    } else return; // Project snapshot is still hydrating.
    pending.current = null;
    anchorToRestore.current = undefined;
    previousTop.current = el.scrollTop;
  });
  useLayoutEffect(() => {
    const el = streamRef.current;
    if (enabled && el && state.follow) el.scrollTop = el.scrollHeight;
  }, [enabled, state, revision, counts.request, counts.message, pages]);

  // Streamed tool text and wrapped Markdown can change the last turn's height
  // without changing the message count. Follow the tail only while it is pinned.
  useLayoutEffect(() => {
    const el = streamRef.current;
    if (!enabled || !el) return;
    const onWheel = (ev: WheelEvent) => {
      if (ev.deltaY < 0 && state.follow) {
        state.follow = false;
        setNearBottom(false);
      }
    };
    const observer = new ResizeObserver(() => {
      if (state.follow && el.clientHeight) el.scrollTop = el.scrollHeight;
    });
    el.addEventListener("wheel", onWheel, { passive: true });
    observer.observe(el);
    if (el.lastElementChild) observer.observe(el.lastElementChild);
    return () => {
      el.removeEventListener("wheel", onWheel);
      observer.disconnect();
    };
  }, [enabled, state, counts.request, counts.message, pages]);

  const bounds = (kind: Kind) => {
    const end = Math.min(pages[kind].end ?? counts[kind], counts[kind]);
    return { start: Math.max(0, end - pages[kind].size), end };
  };
  const hasNewer = (["request", "message"] as const).some(
    (kind) => bounds(kind).end < counts[kind],
  );
  const preserve = () => {
    const el = streamRef.current;
    if (!el) return;
    pending.current = { anchor: captureAnchor(el) };
    state.follow = false;
    setNearBottom(false);
  };
  const loadEarlier = (kinds: Kind[]) => {
    if (pending.current || !kinds.length) return;
    preserve();
    setPages((current) => {
      const next = { ...current };
      for (const kind of kinds)
        next[kind] = {
          ...current[kind],
          size: current[kind].size + sizes[kind],
        };
      return next;
    });
  };
  const handleStreamScroll = () => {
    const el = streamRef.current;
    if (
      !enabled ||
      !el ||
      !el.clientHeight ||
      pending.current ||
      anchorToRestore.current
    )
      return;
    const previous = previousTop.current;
    previousTop.current = el.scrollTop;
    const follow =
      !hasNewer && el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
    if (state.follow !== follow) {
      state.follow = follow;
      setNearBottom(follow);
      // Freeze the tail indices while reading so new turns cannot evict the visible anchor.
      setPages((current) => ({
        message: {
          ...current.message,
          end: follow ? null : (current.message.end ?? counts.message),
        },
        request: {
          ...current.request,
          end: follow ? null : (current.request.end ?? counts.request),
        },
      }));
    }
    // Only a reader moving upwards triggers a page. Programmatic restores and
    // initially short conversations never drain the entire history.
    if (
      key &&
      el.scrollTop < 64 &&
      previous !== null &&
      el.scrollTop < previous
    ) {
      loadEarlier(
        (["request", "message"] as const).filter(
          (kind) => bounds(kind).start > 0,
        ),
      );
    }
  };
  const jump = (item: Item, index: number) => {
    state.follow = false;
    setNearBottom(false);
    pending.current = { anchor: { item, top: 0, offset: 12 }, focus: true };
    const { start, end } = bounds(item.kind);
    if (index >= start && index < end) wake((value) => value + 1);
    else {
      const newEnd = Math.min(
        counts[item.kind],
        index + Math.ceil(sizes[item.kind] / 2),
      );
      setPages((current) => ({
        ...current,
        [item.kind]: {
          size: sizes[item.kind],
          end: newEnd === counts[item.kind] ? null : newEnd,
        },
      }));
    }
  };
  const jumpToBottom = () => {
    pending.current = null;
    anchorToRestore.current = undefined;
    state.anchor = undefined;
    state.follow = true;
    setNearBottom(true);
    if (pages.request.end !== null || pages.message.end !== null)
      setPages({
        request: freshPage("request"),
        message: freshPage("message"),
      });
    if (streamRef.current)
      streamRef.current.scrollTop = streamRef.current.scrollHeight;
  };
  const loadNewer = () => {
    preserve();
    setPages((current) => {
      const next = { ...current };
      for (const kind of ["request", "message"] as const) {
        const remaining = counts[kind] - bounds(kind).end;
        if (!remaining) continue;
        const number = Math.min(remaining, sizes[kind]);
        next[kind] = {
          size: current[kind].size + number,
          end: number === remaining ? null : bounds(kind).end + number,
        };
      }
      return next;
    });
  };
  return {
    streamRef,
    nearBottom,
    bounds,
    handleStreamScroll,
    jump,
    jumpToBottom,
    loadEarlier,
    loadNewer,
    hasNewer,
    disclosures: state.disclosures,
  };
}

interface Entry extends Item {
  index: number;
  text: string;
  when: number;
  question: boolean;
}
function readingEntries(
  messages: LocalAgentMessage[],
  requests: PlanningRunSummary[],
  snapshot: ProjectSnapshot | null,
  includeReplies: boolean,
) {
  const entries: Entry[] = [];
  for (const [index, run] of requests.entries()) {
    const when = Date.parse(run.createdAt);
    const push = (
      value: string | undefined,
      selector: string,
      question = false,
      ordinal = 0,
    ) => {
      if (value?.trim())
        entries.push({
          kind: "request",
          id: run.runId,
          index,
          text: value,
          when,
          question,
          target: { selector, index: ordinal },
        });
    };
    push(run.prompt, ".ave-user-prompt", true);
    for (const [i, instruction] of (run.instructions ?? []).entries())
      push(
        instruction.text,
        ".ave-user-prompt",
        true,
        (run.prompt ? 1 : 0) + i,
      );
    if (snapshot && includeReplies) {
      const reply = conversationReply(snapshot, run);
      const { answer, outputs, outcome } = reply;
      const { items, showReply } = conversationTranscript(run, undefined, reply);
      for (const item of items) {
        if (item.kind === "commentary")
          push(item.message.text, `[data-commentary-id="${CSS.escape(item.message.eventId)}"]`);
      }
      if (run.state === "failed") push(outcome.label, ".ave-request-answer");
      if (showReply) push(answer, ".ave-request-answer");
      for (const job of outputs)
        push(
          job.savedFile?.relativePath,
          `a[href="ave-artifact:${CSS.escape(job.jobId)}"]`,
        );
    }
  }
  for (const [index, message] of messages.entries()) {
    entries.push({
      kind: "message",
      id: message.id,
      index,
      text: message.text,
      question: message.role === "user",
      target: {
        selector:
          message.role === "user" ? ".ave-user-prompt" : ".ave-chat-markdown",
      },
      when: message.createdAt ?? Date.parse(message.timestamp),
    });
  }
  if (includeReplies) {
    for (const [index, message] of messages.entries()) {
      if (message.submission?.error)
        entries.push({
          kind: "message",
          id: message.id,
          index,
          text: message.submission.error,
          question: false,
          when: message.createdAt ?? Date.parse(message.timestamp),
          target: { selector: ".ave-error-msg" },
        });
    }
  }
  return entries.sort((a, b) => (b.when || 0) - (a.when || 0));
}

export function ConversationFinder({
  messages,
  requests,
  snapshot,
  jump,
}: {
  messages: LocalAgentMessage[];
  requests: PlanningRunSummary[];
  snapshot: ProjectSnapshot | null;
  jump: (item: Item, index: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(30);
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const search = query.trim().toLocaleLowerCase();
  const includeReplies = Boolean(search);
  const entries = useMemo(
    () =>
      open ? readingEntries(messages, requests, snapshot, includeReplies) : [],
    [open, messages, requests, snapshot, includeReplies],
  );
  const results = useMemo(
    () =>
      entries.filter((entry) =>
        search
          ? entry.text.toLocaleLowerCase().includes(search)
          : entry.question,
      ),
    [entries, search],
  );
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (
        !trigger.current?.getClientRects().length ||
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.shiftKey ||
        !(event.ctrlKey || event.metaKey) ||
        event.key.toLowerCase() !== "f" ||
        document.querySelector("dialog[open]")
      )
        return;
      event.preventDefault();
      setOpen(true);
    };
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  }, []);
  useLayoutEffect(() => {
    if (open) input.current?.focus();
  }, [open]);
  return (
    <>
      <button
        type="button"
        className="ghost icon-button"
        ref={trigger}
        title="查找对话或跳至提问"
        aria-label="查找对话或跳至提问"
        onClick={() => setOpen(true)}
      >
        <Icon name="search" />
      </button>
      <Modal open={open} title="查找对话" onClose={() => setOpen(false)}>
        <input
          className="ave-reading-query"
          type="search"
          ref={input}
          aria-label="在当前对话中查找"
          placeholder="查找提问或回复"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setLimit(30);
          }}
        />
        <div className="ave-reading-results">
          <h3>{search ? `匹配结果（${results.length}）` : "跳至提问"}</h3>
          {results.slice(0, limit).map((entry, i) => {
            const at = search
              ? entry.text.toLocaleLowerCase().indexOf(search)
              : 0;
            const start = Math.max(0, at - 32);
            return (
              <button
                type="button"
                className="ghost"
                key={`${entry.kind}-${entry.id}-${i}`}
                onClick={() => {
                  setOpen(false);
                  jump(
                    {
                      ...entry,
                      target: entry.target && {
                        ...entry.target,
                        query: search,
                      },
                    },
                    entry.index,
                  );
                }}
              >
                {start > 0 && "…"}
                {entry.text.slice(start, at)}
                {search && (
                  <mark>{entry.text.slice(at, at + search.length)}</mark>
                )}
                {entry.text.slice(at + search.length, at + search.length + 100)}
                {entry.text.length > at + search.length + 100 && "…"}
              </button>
            );
          })}
          {!results.length && (
            <p className="ave-status-msg">
              {search ? "当前对话没有匹配内容。" : "当前对话还没有提问。"}
            </p>
          )}
          {limit < results.length && (
            <button
              type="button"
              className="ghost sm"
              onClick={() => setLimit((value) => value + 30)}
            >
              显示更多结果
            </button>
          )}
        </div>
      </Modal>
    </>
  );
}
