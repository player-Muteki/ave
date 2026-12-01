import React, { useEffect, useMemo, useRef, useState } from "react";
import type { AveClient } from "@ave/client-sdk";
import type { EditorEvent } from "@ave/contracts";
import { ChatMarkdown } from "./ChatMarkdown.js";
import { Icon } from "./Icon.js";

const TOOL_LABELS: Record<string, string> = {
  get_project_snapshot: "读取项目信息",
  get_asset_metadata: "检查素材信息",
  get_job_status: "查看视频处理状态",
  list_artifacts: "查找生成文件",
  get_object_edits: "查看对象编辑",
  validate_edit_plan: "检查编辑方案",
  estimate_timeline: "计算时间线",
  submit_edit_plan: "提交视频编辑",
  get_contact_sheet: "查看素材画面",
  get_preview_frames: "查看预览帧",
  get_scene_cuts: "分析视频切点",
  get_waveform: "分析音频波形",
  get_qa_report: "检查成片质量",
  get_qa_summary: "检查成片质量",
  get_plan: "读取编辑方案",
  diff_plans: "比较编辑修改",
  get_analysis: "读取素材分析",
};

export function RunActivity({
  client,
  projectId,
  runId,
  active,
}: {
  client: AveClient | null;
  projectId: string;
  runId: string;
  active: boolean;
}) {
  const [expanded, setExpanded] = useState(active);
  const [events, setEvents] = useState<EditorEvent[]>([]);
  const [error, setError] = useState("");
  const [visible, setVisible] = useState(50);
  const [hasMore, setHasMore] = useState(false);
  const cursor = useRef("0");
  const loadRef = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    setExpanded(active);
  }, [active]);
  useEffect(() => {
    if (!expanded || !client) return;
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
        setEvents((previous) => [
          ...new Map(
            [...previous, ...result.events].map((event) => [
              event.eventId,
              event,
            ]),
          ).values(),
        ]);
        setHasMore(result.events.length === 200);
        setError("");
        if (active || result.events.length === 200)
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
  }, [client, projectId, runId, active, expanded]);

  const steps = useMemo(() => {
    const items: Array<{
      id: string;
      tool: string;
      label: string;
      state: "running" | "done" | "failed";
      detail?: string;
    }> = [];
    const byCall = new Map<string, number>();
    for (const event of events) {
      const payload = event.payload as {
        tool?: string;
        ok?: boolean;
        summary?: string;
        code?: string;
        text?: string;
        error?: { sanitizedDetail?: string };
      } | null;
      if (!payload) continue;
      if (event.type === "agent.message" && payload.text) {
        items.push({
          id: event.eventId,
          tool: "message",
          label: payload.text,
          state: "done",
        });
      } else if (event.type === "agent.tool_execution_start") {
        byCall.set(event.causationId ?? event.eventId, items.length);
        items.push({
          id: event.eventId,
          tool: payload.tool ?? "",
          label: TOOL_LABELS[payload.tool ?? ""] ?? payload.tool ?? "调用工具",
          state: "running",
          detail: payload.summary,
        });
      } else if (
        event.type === "agent.tool_execution_end" ||
        event.type === "agent.tool_rejected"
      ) {
        const index = byCall.get(event.causationId ?? "");
        if (index !== undefined)
          items[index] = {
            ...items[index]!,
            state:
              payload.ok === false || event.type.endsWith("rejected")
                ? "failed"
                : "done",
            detail: payload.summary ?? payload.code ?? items[index]!.detail,
          };
      } else if (event.type === "workspace.execution.failed") {
        items.push({
          id: event.eventId,
          tool: "error",
          label: payload.error?.sanitizedDetail ?? "视频处理未能完成",
          state: "failed",
        });
      }
    }
    return items;
  }, [events]);
  const tools = steps.filter((step) => step.tool !== "message");
  return (
    <details
      className="ave-run-activity"
      open={expanded}
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary>
        {active
          ? "正在处理请求…"
          : tools.length
            ? `查看执行过程 · ${tools.length} 个步骤`
            : "查看执行过程"}
      </summary>
      <ol>
        {steps.slice(0, visible).map((step) => (
          <li key={step.id} data-state={step.state}>
            <Icon
              name={
                step.state === "failed"
                  ? "close"
                  : step.state === "running"
                    ? "clock"
                    : "check"
              }
            />
            <div>
              {step.tool === "message" ? (
                <ChatMarkdown text={step.label} />
              ) : (
                <>
                  <span>{step.label}</span>
                  {step.detail && <p>{step.detail}</p>}
                </>
              )}
            </div>
          </li>
        ))}
      </ol>
      {!steps.length && (
        <p className="ave-status-msg">
          {active ? "等待工具执行事件…" : "本轮没有工具调用记录。"}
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
      {hasMore && (
        <button
          type="button"
          className="ghost sm"
          onClick={() => void loadRef.current()}
        >
          继续载入执行过程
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
