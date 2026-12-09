import React, { useEffect, useMemo, useRef, useState } from "react";
import type { AveClient } from "@ave/client-sdk";
import type { EditorEvent } from "@ave/contracts";
import { Icon } from "./Icon.js";
import { useToolDisclosure } from "./ConversationReading.js";
import { ACTIVE_RUN_WINDOW, mergeRunEvents } from "../conversation-feed.js";

const TOOL_LABELS: Record<string, string> = {
  get_project_snapshot: "读取项目信息",
  get_asset_metadata: "检查素材信息",
  get_job_status: "查看视频处理状态",
  list_artifacts: "查找生成文件",
  get_object_edits: "查看对象编辑",
  validate_edit_plan: "检查编辑方案",
  estimate_timeline: "计算时间线",
  submit_edit_plan: "提交视频编辑",
  get_contact_sheet: "查询素材预览",
  get_preview_frames: "查看预览帧",
  get_scene_cuts: "分析视频切点",
  get_waveform: "分析音频波形",
  get_qa_report: "检查成片质量",
  get_qa_summary: "检查成片质量",
  get_plan: "读取编辑方案",
  diff_plans: "比较编辑修改",
  get_analysis: "读取素材分析",
};

const STEP_STATES = {
  running: "进行中",
  done: "已完成",
  ended: "已结束",
  failed: "失败",
  unconfirmed: "未收到结束记录",
} as const;

export function RunActivity({
  client,
  projectId,
  runId,
  active,
  liveEvents,
  onHistoricalPage,
}: {
  client: AveClient | null;
  projectId: string;
  runId: string;
  active: boolean;
  liveEvents?: EditorEvent[];
  onHistoricalPage?: (events: EditorEvent[]) => void;
}) {
  const [expanded, toggleExpanded] = useToolDisclosure(runId, active);
  const [events, setEvents] = useState<EditorEvent[]>([]);
  const [error, setError] = useState("");
  const [visible, setVisible] = useState(50);
  const [hasMore, setHasMore] = useState(false);
  const [readHistory, setReadHistory] = useState(false);
  const cursor = useRef("0");
  const loadRef = useRef<() => Promise<void>>(async () => {});
  const [readEarlier, setReadEarlier] = useState(false);
  const followingFeed = liveEvents !== undefined;
  const live = useMemo(
    () =>
      liveEvents?.filter((event) => {
        const payload = event.payload as { runId?: string } | null;
        return (
          event.projectId === projectId &&
          (event.runId ?? payload?.runId) === runId
        );
      }),
    [liveEvents, projectId, runId],
  );
  const earlierAvailable =
    live &&
    live.length >= ACTIVE_RUN_WINDOW &&
    BigInt(cursor.current) < BigInt(live[0]!.seq);
  useEffect(() => {
    if (!expanded || !client || (followingFeed && !readEarlier)) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    let loading = false;
    const load = async () => {
      if (loading || disposed) return;
      loading = true;
      try {
        const result = await client.call<{
          events: EditorEvent[];
          latestSeq: string;
        }>("video.v1.get_run_events", {
          requestId: `activity-${runId}-${cursor.current}`,
          projectId,
          runId,
          afterSeq: cursor.current,
        });
        if (disposed) return;
        if (result.events.length) cursor.current = result.events.at(-1)!.seq;
        setEvents((previous) => mergeRunEvents(previous, result.events));
        onHistoricalPage?.(result.events);
        setReadHistory(true);
        setHasMore(result.events.length === 200);
        setError("");
        if (!followingFeed && (active || result.events.length === 200))
          timer = setTimeout(() => void load(), 900);
      } catch (error) {
        if (!disposed)
          setError(error instanceof Error ? error.message : String(error));
      } finally {
        loading = false;
      }
    };
    loadRef.current = load;
    void load();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [
    client,
    projectId,
    runId,
    active,
    expanded,
    followingFeed,
    readEarlier,
    onHistoricalPage,
  ]);

  const steps = useMemo(() => {
    const items: Array<{
      id: string;
      label: string;
      state: keyof typeof STEP_STATES;
      detail?: string;
    }> = [];
    const byCall = new Map<string, number>();
    for (const event of live
      ? events.length
        ? mergeRunEvents(events, live)
        : live
      : events) {
      const payload = event.payload as {
        tool?: string;
        ok?: boolean;
        summary?: string;
        code?: string;
        reason?: string;
        error?: { sanitizedDetail?: string };
        delivery?: string;
        frames?: unknown[];
      } | null;
      if (!payload) continue;
      const label =
        TOOL_LABELS[payload.tool ?? ""] ?? payload.tool ?? "工具调用";
      if (event.type === "agent.tool_execution_start") {
        byCall.set(event.causationId ?? event.eventId, items.length);
        items.push({
          id: event.eventId,
          label,
          state: active ? "running" : "unconfirmed",
          detail: payload.summary,
        });
      } else if (
        event.type === "agent.tool_execution_end" ||
        event.type === "agent.tool_rejected"
      ) {
        const index = byCall.get(event.causationId ?? "");
        const state =
          payload.ok === false ||
          event.type === "agent.tool_rejected" ||
          payload.error
            ? "failed"
            : payload.ok === true
              ? "done"
              : "ended";
        const detail =
          payload.summary ??
          payload.error?.sanitizedDetail ??
          payload.code ??
          payload.reason;
        if (index !== undefined) {
          const step = items[index]!;
          items[index] = { ...step, state, detail: detail ?? step.detail };
        } else {
          // The matching start can be outside the bounded live window.
          if (event.causationId) byCall.set(event.causationId, items.length);
          items.push({ id: event.eventId, label, state, detail });
        }
      } else if (
        event.type === "agent.observation_delivered" &&
        payload.delivery === "images_attached" &&
        Array.isArray(payload.frames) && payload.frames.length > 0
      ) {
        const detail = `已向模型发送 ${payload.frames.length} 帧`;
        const index = byCall.get(event.causationId ?? "");
        if (index !== undefined) {
          items[index] = { ...items[index]!, state: "done", detail };
        } else {
          // The receipt can outlive both tool events in the live window.
          items.push({ id: event.eventId, label: TOOL_LABELS.get_contact_sheet!, state: "done", detail });
        }
      } else if (event.type === "workspace.execution.failed") {
        items.push({
          id: event.eventId,
          label: payload.error?.sanitizedDetail ?? "视频处理未能完成",
          state: "failed",
        });
      }
    }
    return items;
  }, [live, events, active]);
  const latest = steps.at(-1);
  const summary =
    active && latest
      ? `${latest.label} · ${STEP_STATES[latest.state]}`
      : steps.length
        ? `查看执行过程 · ${steps.length} 个步骤`
        : "查看执行过程";
  if (active && followingFeed && !steps.length && !earlierAvailable && !error)
    return null;
  return (
    <details className="ave-run-activity" open={expanded}>
      <summary
        onClick={(event) => {
          event.preventDefault();
          toggleExpanded(!expanded);
        }}
      >
        {summary}
      </summary>
      <ol>
        {steps.slice(0, visible).map((step) => (
          <li key={step.id} data-state={step.state}>
            <Icon
              name={
                step.state === "failed"
                  ? "close"
                  : step.state === "running" || step.state === "unconfirmed"
                    ? "clock"
                    : "check"
              }
            />
            <div>
              <span>{step.label}</span>
              <small
                className={step.state === "unconfirmed" ? undefined : "sr-only"}
              >
                {" · "}
                {STEP_STATES[step.state]}
              </small>
              {step.detail && <p>{step.detail}</p>}
            </div>
          </li>
        ))}
      </ol>
      {!steps.length && (
        <p className="ave-status-msg">
          {active
            ? "等待工具执行事件…"
            : readHistory
              ? "本轮没有工具调用记录。"
              : "正在读取执行过程…"}
        </p>
      )}
      {steps.length > visible && (
        <button
          type="button"
          className="ghost sm"
          onClick={() => setVisible((count) => count + 50)}
        >
          显示更多步骤（{steps.length - visible}）
        </button>
      )}
      {(followingFeed ? earlierAvailable : hasMore) && (
        <button
          type="button"
          className="ghost sm"
          onClick={() => {
            if (followingFeed && !readEarlier) setReadEarlier(true);
            else void loadRef.current();
          }}
        >
          {followingFeed ? "载入较早执行过程" : "继续载入执行过程"}
        </button>
      )}
      {error && (
        <div role="status">
          <p>{error}</p>
          <button
            type="button"
            className="ghost sm"
            onClick={() => void loadRef.current()}
          >
            重试读取
          </button>
        </div>
      )}
    </details>
  );
}
