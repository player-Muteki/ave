import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  editingProgramRanges,
  type AssetMetadata,
  type EditingOperation,
  type EditingCandidate,
  type JobSnapshot,
  type ProjectSnapshot,
  type SourceAsset,
  type TimeRange,
} from "@ave/contracts";
import type { AveClient } from "@ave/client-sdk";
import { canPreviewJob } from "../review-model.js";
import { Modal } from "./Modal.js";
import { nextReqId } from "../request-id.js";
import type { EditingWorkspace } from "../use-editing-workspace.js";
import {
  assetSequenceRate,
  formatError,
  rationalToSeconds,
} from "../workbench-state.js";
import {
  EditingInspector,
  frameAt,
  frameTime,
  frameRange,
} from "./EditingInspector.js";
import { EditingPlayer } from "./EditingPlayer.js";
import { versionName } from "./EditingHistory.js";

type Props = {
  client: AveClient;
  snapshot: ProjectSnapshot;
  editing: EditingWorkspace;
  chat: string;
  mode: "ai" | "manual";
  onTakeOver: () => void;
  onChat: () => void;
  onReplan: (c: EditingCandidate) => Promise<void>;
  onExport: () => void;
  onCancel: (job: JobSnapshot) => void;
  onInsert: () => Promise<void>;
  selectedAsset?: SourceAsset;
  metadata: Record<string, AssetMetadata>;
  visible: boolean;
  showTimeline: boolean;
};
const diffNames = {
  added: "新增",
  removed: "移除",
  changed: "修改",
  moved: "移动",
};
const sameRange = (a?: TimeRange, b?: TimeRange) =>
  a && b
    ? ["start", "duration"].every((k) => {
        const x = a[k as keyof TimeRange],
          y = b[k as keyof TimeRange];
        return BigInt(x.num) * BigInt(y.den) === BigInt(y.num) * BigInt(x.den);
      })
    : !a && !b;

export function SharedTimeline(p: Props) {
  const current = p.editing.current!;
  const [candidateId, setCandidateId] = useState("");
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [more, setMore] = useState<{
    chat: string;
    candidates: EditingCandidate[];
    next?: string;
  }>();
  const chatRef = useRef(p.chat);
  chatRef.current = p.chat;
  const first =
    p.editing.value?.candidates.filter((c) => c.conversationId === p.chat) ??
    [];
  const combined = new Map(first.map((c) => [c.candidateId, c]));
  if (more?.chat === p.chat)
    for (const c of more.candidates)
      if (!combined.has(c.candidateId)) combined.set(c.candidateId, c);
  const candidates = [...combined.values()];
  const cursor =
    more?.chat === p.chat ? more.next : p.editing.value?.nextBeforeCandidateId;
  const [loadingCandidates, setLoadingCandidates] = useState(false);
  const loadCandidates = async () => {
    if (!cursor || loadingCandidates) return;
    setLoadingCandidates(true);
    try {
      const page = await p.client.getEditingState({
        projectId: p.snapshot.projectId,
        conversationId: p.chat,
        beforeCandidateId: cursor,
      });
      if (chatRef.current === p.chat)
        setMore((old) => ({
          chat: p.chat,
          candidates: [
            ...(old?.chat === p.chat ? old.candidates : []),
            ...page.candidates,
          ],
          next: page.nextBeforeCandidateId,
        }));
    } finally {
      setLoadingCandidates(false);
    }
  };
  const candidate = candidates.find((c) => c.candidateId === candidateId);
  const doc = candidate?.document ?? current.document;
  const version = candidate?.baseVersion ?? current.version;
  const target = candidate ? candidate.candidateId : "v" + current.version;
  const [clipId, setClipId] = useState("");
  const [position, setPosition] = useState(0);
  const [error, setError] = useState("");
  const [rangeChoice, setRangeChoice] = useState<{
    target: string;
    range?: TimeRange;
  }>();
  const [zoom, setZoom] = useState(1);
  const workspace = useRef<HTMLElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const seek = useRef(0);
  const drag = useRef("");
  const clips = doc.draft.trimOperations;
  const ranges = useMemo(() => editingProgramRanges(doc), [doc]);
  const clip = clips.find((c) => c.clipId === clipId) ?? clips[0];
  const asset = p.snapshot.assets.find(
    (a) => a.assetId === clip?.source.assetId,
  );
  const master = p.snapshot.assets.find(
    (a) => a.assetId === clips[0]?.source.assetId,
  );
  const rate = doc.draft.sequenceRate ??
    (master && assetSequenceRate(master)) ?? { num: "25", den: "1" };
  const lastFrame = Math.max(
    0,
    ...[...ranges.values()].map(
      (r) => frameAt(r.start, rate) + frameAt(r.duration, rate),
    ),
  );
  const playhead = Math.min(
    lastFrame,
    Math.round(position * rationalToSeconds(rate)),
  );
  const selectedRange = clip && ranges.get(clip.clipId);
  const watchRange =
    rangeChoice?.target === target ? rangeChoice.range : undefined;
  const renders = p.editing.value!.renders;
  const binding = renders.findLast(
    (r) =>
      r.purpose === "preview" &&
      r.version === version &&
      r.candidateId === candidate?.candidateId &&
      sameRange(r.range, watchRange),
  );
  const previous = renders.findLast((r) => {
    if (
      r.purpose !== "preview" ||
      r.range ||
      r.candidateId ||
      !(r.version < current.version || candidate || watchRange)
    )
      return false;
    const job = p.snapshot.jobs.find(
      (j) => j.planId === r.planId && j.kind === "preview",
    );
    return job ? canPreviewJob(job) : Boolean(r.previewJobId);
  });
  const ready = !candidate && !p.editing.busy && !p.editing.pending;
  const findAsset = (id: string) =>
    p.snapshot.assets.find((a) => a.assetId === id)?.displayName ?? id;
  const go = (seconds: number) => {
    seek.current = seconds;
    setPosition(seconds);
    if (video.current)
      video.current.currentTime = Math.max(
        0,
        seconds - (watchRange ? rationalToSeconds(watchRange.start) : 0),
      );
  };
  const locate = (id: string, span?: TimeRange) => {
    setClipId(id);
    const r = span ?? ranges.get(id);
    if (r) go(rationalToSeconds(r.start));
  };
  const act = (fn: () => Promise<unknown> | void) => {
    setError("");
    try {
      void Promise.resolve(fn()).catch((e) => setError(formatError(e)));
    } catch (e) {
      setError(formatError(e));
    }
  };
  const patch = (build: () => EditingOperation[]) =>
    act(() => p.editing.change({ action: "edit", changes: build() }));
  const preview = (range?: TimeRange, retry = false) =>
    act(async () => {
      setRangeChoice({ target, range });
      video.current?.pause();
      if (range) {
        seek.current = rationalToSeconds(range.start);
        setPosition(seek.current);
      }
      const found = renders.findLast(
        (r) =>
          r.version === version &&
          r.candidateId === candidate?.candidateId &&
          r.purpose === "preview" &&
          sameRange(r.range, range),
      );
      if (!found || retry)
        await p.editing.render(
          {
            purpose: "preview",
            version,
            candidateId: candidate?.candidateId,
            range,
          },
          retry,
        );
    });
  const selectScope = (range: TimeRange, ids: string[]) => {
    p.editing.setScope({ range, clipIds: ids });
    p.onChat();
  };
  useEffect(() => {
    workspace.current?.querySelectorAll("video").forEach((el) => el.pause());
  }, [p.mode, p.visible, candidate?.candidateId, current.version]);
  const rangeInputs = useRef<HTMLFormElement>(null);
  const userRange = () => {
    const values = new FormData(rangeInputs.current!);
    const start = Number(values.get("from")),
      end = Number(values.get("to"));
    if (!Number.isSafeInteger(end) || end > lastFrame)
      throw new Error("节目出点超过序列末尾");
    return frameRange(start, end - start, rate);
  };
  const rangeClips = (r: TimeRange) =>
    clips
      .filter((c) => {
        const sr = ranges.get(c.clipId)!;
        return (
          frameAt(sr.start, rate) <
            frameAt(r.start, rate) + frameAt(r.duration, rate) &&
          frameAt(sr.start, rate) + frameAt(sr.duration, rate) >
            frameAt(r.start, rate)
        );
      })
      .map((c) => c.clipId);
  const index = clips.findIndex((c) => c.clipId === clip?.clipId);
  const label = candidate
    ? "候选 · 基于 v" + version
    : "当前工程 v" + current.version;
  return (
    <section
      ref={workspace}
      className="ave-shared-workspace"
      aria-label="共享剪辑工程"
      hidden={!p.visible}
    >
      <EditingPlayer
        client={p.client}
        projectId={p.snapshot.projectId}
        jobs={p.snapshot.jobs}
        binding={binding}
        previous={previous}
        label={label}
        cues={doc.draft.subtitleOperations}
        video={video}
        seek={seek}
        onPosition={(n) => {
          seek.current = n;
          setPosition(n);
        }}
        onCancel={p.onCancel}
        onRetry={() => preview(watchRange, !!binding)}
      />
      <div
        className="ave-edit-scroll"
        data-focus-scope="timeline"
        hidden={p.mode === "manual" && !p.showTimeline}
      >
        <header className="ave-edit-row">
          <strong>{candidate ? "候选修改" : versionName[current.kind]}</strong>
          <span>
            {clips.length} 段 ·{" "}
            {(lastFrame / rationalToSeconds(rate)).toFixed(2)} 秒
          </span>
          {!candidate && (
            <>
              <button onClick={p.onChat}>继续调整</button>
              {p.mode === "ai" && (
                <button onClick={p.onTakeOver}>自己剪辑</button>
              )}
              <button onClick={p.onExport}>导出这一版</button>
            </>
          )}
          {candidate && (
            <button onClick={() => setCandidateId("")}>返回当前版本</button>
          )}
        </header>
        <p className="ave-edit-summary">
          {candidate ? candidate.document.draft.intent : current.summary}
        </p>
        {!!candidates.length && (
          <button className="ghost" onClick={() => setArchiveOpen(true)}>
            本聊天候选记录
          </button>
        )}
        <Modal
          open={archiveOpen}
          title="本聊天候选记录"
          onClose={() => setArchiveOpen(false)}
        >
          {candidates.map((c) => (
            <p key={c.candidateId}>
              <button
                onClick={() => {
                  setCandidateId(c.candidateId);
                  setArchiveOpen(false);
                }}
              >
                v{c.baseVersion} ·{" "}
                {
                  {
                    pending: "待应用",
                    stale: "已过期",
                    applied: "已应用",
                    discarded: "已放弃",
                  }[c.status]
                }{" "}
                · {c.document.draft.intent}
              </button>
            </p>
          ))}
          {cursor && (
            <button
              disabled={loadingCandidates}
              onClick={() => act(loadCandidates)}
            >
              更多候选
            </button>
          )}
        </Modal>
        {first
          .filter((c) => c.status === "pending" || c.status === "stale")
          .map((c) => (
            <div className="ave-edit-candidate" key={c.candidateId}>
              <strong>
                候选 · v{c.baseVersion} · {c.differences.length} 项变更
              </strong>
              <button onClick={() => setCandidateId(c.candidateId)}>
                查看候选与差异
              </button>
              {c.status === "stale" || c.baseVersion !== current.version ? (
                <button onClick={() => act(() => p.onReplan(c))}>
                  已过期 · 基于最新版本重新调整
                </button>
              ) : (
                <button
                  disabled={!!p.editing.pending}
                  onClick={() =>
                    act(async () => {
                      await p.editing.change({
                        action: "apply",
                        candidateId: c.candidateId,
                        conversationId: p.chat,
                      });
                      setCandidateId("");
                    })
                  }
                >
                  应用修改
                </button>
              )}
              <button
                onClick={() =>
                  act(async () => {
                    await p.editing.change({
                      action: "discard",
                      candidateId: c.candidateId,
                      conversationId: p.chat,
                    });
                    setCandidateId("");
                  })
                }
              >
                放弃候选
              </button>
            </div>
          ))}
        {candidate && (
          <ul>
            {candidate.differences.map((d, i) => (
              <li key={i}>
                <button
                  className="ghost"
                  onClick={() => locate(d.clipId ?? "", d.range)}
                >
                  {diffNames[d.kind]} {d.clipId ?? d.trackId ?? "序列"} ·{" "}
                  {d.description ?? d.fields.join("、")}
                  {d.manual && " · 涉及手动编辑"}
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="ave-edit-row">
          <label>
            节目播放头（帧）
            <input
              type="range"
              min={0}
              max={lastFrame}
              value={playhead}
              onChange={(e) =>
                go(rationalToSeconds(frameTime(Number(e.target.value), rate)))
              }
            />
          </label>
          <output>
            {playhead} / {lastFrame}
          </output>
          {p.mode === "manual" && (
            <label>
              时间线缩放
              <input
                type="range"
                min="1"
                max="6"
                value={zoom}
                onChange={(e) => setZoom(Number(e.target.value))}
              />
            </label>
          )}
        </div>
        <div className="ave-shared-timeline" aria-label="节目时间线">
          <div style={{ minWidth: zoom * 100 + "%" }}>
            {clips.map((c, i) => (
              <button
                type="button"
                key={c.clipId}
                aria-pressed={c.clipId === clip?.clipId}
                draggable={p.mode === "manual" && ready}
                onDragStart={(e) => {
                  drag.current = c.clipId;
                  try {
                    e.dataTransfer.setData("text/plain", c.clipId);
                    e.dataTransfer.effectAllowed = "move";
                  } catch {
                    // ignore in synthetic test environments
                  }
                }}
                onDragOver={(e) => {
                  if (ready && drag.current) e.preventDefault();
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const id = drag.current || e.dataTransfer?.getData("text/plain") || "";
                  drag.current = "";
                  if (!ready || !id || id === c.clipId) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  const insertAfter = rect.width > 0 && e.clientX > rect.left + rect.width / 2;
                  const targetIdx = i + (insertAfter ? 1 : 0);
                  const fromIdx = clips.findIndex((item) => item.clipId === id);
                  if (fromIdx === targetIdx || fromIdx + 1 === targetIdx) return;
                  const beforeClipId = clips[targetIdx]?.clipId;
                  patch(() => [
                    { kind: "move", clipId: id, ...(beforeClipId ? { beforeClipId } : {}) },
                  ]);
                }}
                onDragEnd={() => {
                  drag.current = "";
                }}
                onClick={() => locate(c.clipId)}
                style={{
                  flexGrow: Math.max(1, frameAt(c.recordRange.duration, rate)),
                }}
                title={findAsset(c.source.assetId)}
              >
                <span>
                  {i + 1} · {findAsset(c.source.assetId)}
                </span>
                <small>
                  {frameAt(ranges.get(c.clipId)!.start, rate)}f
                  {doc.protectedClips.some((x) => x.clipId === c.clipId) &&
                    " · 已保护"}
                </small>
              </button>
            ))}
          </div>
        </div>
        {clip && selectedRange && (
          <>
            <form
              key={target + clip.clipId}
              className="ave-edit-row"
              ref={rangeInputs}
              onSubmit={(e) => {
                e.preventDefault();
                act(() => preview(userRange()));
              }}
            >
              <label>
                节目入点（帧）
                <input
                  name="from"
                  type="number"
                  min={0}
                  max={lastFrame - 1}
                  defaultValue={frameAt(selectedRange.start, rate)}
                  required
                />
              </label>
              <label>
                节目出点（帧）
                <input
                  name="to"
                  type="number"
                  min={1}
                  max={lastFrame}
                  defaultValue={
                    frameAt(selectedRange.start, rate) +
                    frameAt(selectedRange.duration, rate)
                  }
                  required
                />
              </label>
              <button>预览选区</button>
              <button type="button" onClick={() => preview()}>
                整片预览
              </button>
              {!candidate && (
                <button
                  type="button"
                  onClick={() =>
                    act(() => {
                      const r = userRange();
                      selectScope(r, rangeClips(r));
                    })
                  }
                >
                  让 Agent 调整这段
                </button>
              )}
            </form>
            {p.mode === "manual" && !candidate && (
              <>
                <EditingInspector
                  key={current.version + ":" + clip.clipId}
                  doc={doc}
                  clip={clip}
                  next={clips[index + 1]}
                  previous={clips[index - 1]}
                  asset={asset}
                  assetSeconds={
                    p.metadata[clip.source.assetId]?.durationSeconds
                  }
                  range={selectedRange}
                  rate={rate}
                  playhead={playhead}
                  edit={patch}
                  disabled={!ready}
                />
                <button
                  disabled={!ready || !p.selectedAsset}
                  onClick={() => act(p.onInsert)}
                >
                  追加所选素材
                </button>
              </>
            )}
          </>
        )}
        {error && <p role="alert">{error}</p>}
      </div>
    </section>
  );
}
