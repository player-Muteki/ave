import React, { useEffect, useRef, useState } from "react";
import type {
  EditingDocument,
  EditingOperation,
  Rational,
  SourceAsset,
  TimeRange,
} from "@ave/contracts";
import { TRANSITION_KINDS, editingTime } from "@ave/contracts";
import { nextReqId } from "../request-id.js";
import { rationalToSeconds } from "../workbench-state.js";

export function frameAt(time: Rational, rate: Rational) {
  const n = BigInt(time.num) * BigInt(rate.num),
    d = BigInt(time.den) * BigInt(rate.den);
  return Number((2n * n + d) / (2n * d));
}
export function frameTime(frame: number, rate: Rational): Rational {
  if (!Number.isSafeInteger(frame) || frame < 0)
    throw new Error("帧号必须为非负整数");
  return editingTime(BigInt(frame) * BigInt(rate.den), BigInt(rate.num));
}
export function frameRange(
  first: number,
  length: number,
  rate: Rational,
): TimeRange {
  if (length <= 0) throw new Error("范围至少需要一帧");
  return { start: frameTime(first, rate), duration: frameTime(length, rate) };
}
type Clip = EditingDocument["draft"]["trimOperations"][number];

function Field({
  label,
  value,
  set,
  numeric = true,
}: {
  label: string;
  value: string | number;
  set: (v: string) => void;
  numeric?: boolean;
}) {
  return (
    <label>
      {label}
      <input
        aria-label={label}
        type={numeric ? "number" : "text"}
        defaultValue={value}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing)
            event.currentTarget.blur();
        }}
        onBlur={(event) => {
          if (String(value) !== event.currentTarget.value)
            set(event.currentTarget.value);
        }}
      />
    </label>
  );
}
export function EditingInspector({
  doc,
  clip,
  next,
  previous,
  asset,
  assetSeconds,
  range,
  rate,
  playhead,
  edit,
  disabled,
}: {
  doc: EditingDocument;
  clip: Clip;
  next?: Clip;
  previous?: Clip;
  asset?: SourceAsset;
  assetSeconds?: string | null;
  range: TimeRange;
  rate: Rational;
  playhead: number;
  edit: (build: () => EditingOperation[]) => void;
  disabled: boolean;
}) {
  const clipId = clip.clipId;
  const start = frameAt(clip.sourceRange.start, rate),
    length = frameAt(clip.sourceRange.duration, rate);
  const first = frameAt(range.start, rate),
    last = first + frameAt(range.duration, rate);
  const audio = doc.draft.audioOperations.find((c) => c.clipId === clipId);
  const stream = asset?.streams.find((s) => s.kind === "audio");
  const setAudio = (gain: number, mute: boolean) =>
    edit(() => {
      if (!stream || !Number.isFinite(gain))
        throw new Error("无可用音轨或增益无效");
      return [
        {
          kind: "audio",
          clipId,
          source: audio?.source ?? {
            ...clip.source,
            streamUid: stream.streamUid,
          },
          gainMilli: String(Math.round(gain * 1000)),
          mute,
        },
      ];
    });
  const [dragLength, setDragLength] = useState(length);
  const lastLength = useRef(length);
  useEffect(() => {
    setDragLength(length);
    lastLength.current = length;
  }, [length, clipId]);
  const sourceFrames = assetSeconds
    ? Math.floor(Number(assetSeconds) * rationalToSeconds(rate))
    : start + length;
  const commitLength = (frames: number) => {
    if (frames === lastLength.current) return;
    lastLength.current = frames;
    edit(() => [
      { kind: "trim", clipId, sourceRange: frameRange(start, frames, rate) },
    ]);
  };
  const captions = doc.draft.subtitleOperations.filter(
    (c) => c.clipId === clipId,
  );
  const transition = doc.draft.transitionOperations.find(
    (t) => t.leftClipId === clipId,
  );
  return (
    <fieldset className="ave-edit-fields" disabled={disabled}>
      <legend>
        {asset?.displayName ?? clipId} · {clip.trackId}
      </legend>
      <div className="ave-edit-row">
        <Field
          label="源入点（帧）"
          value={start}
          set={(v) =>
            edit(() => [
              {
                kind: "trim",
                clipId,
                sourceRange: frameRange(Number(v), length, rate),
              },
            ])
          }
        />
        <Field
          label="片段时长（帧）"
          value={length}
          set={(v) =>
            edit(() => [
              {
                kind: "trim",
                clipId,
                sourceRange: frameRange(start, Number(v), rate),
              },
            ])
          }
        />
        <label>
          拖动剪辑点
          <input
            type="range"
            aria-label="拖动片段出点"
            min={1}
            max={Math.max(length, sourceFrames - start)}
            value={dragLength}
            onChange={(e) => setDragLength(Number(e.currentTarget.value))}
            onPointerDown={(e) =>
              e.currentTarget.setPointerCapture(e.pointerId)
            }
            onPointerUp={(e) => commitLength(Number(e.currentTarget.value))}
            onPointerCancel={() => setDragLength(length)}
            onKeyUp={(e) => commitLength(Number(e.currentTarget.value))}
            onBlur={(e) => commitLength(Number(e.currentTarget.value))}
          />
          <output>{dragLength} 帧</output>
        </label>
        <button
          disabled={playhead <= first || playhead >= last}
          onClick={() =>
            edit(() => [
              {
                kind: "split",
                clipId,
                at: frameTime(playhead, rate),
                newClipId: nextReqId("clip"),
              },
            ])
          }
        >
          在播放头分割
        </button>
        <button
          disabled={!previous}
          onClick={() =>
            edit(() => [
              { kind: "move", clipId, beforeClipId: previous?.clipId },
            ])
          }
        >
          向前移动
        </button>
        <button
          disabled={!next}
          onClick={() =>
            edit(() => [
              { kind: "move", clipId: next!.clipId, beforeClipId: clipId },
            ])
          }
        >
          向后移动
        </button>
        <button
          disabled={doc.draft.trimOperations.length === 1}
          onClick={() => edit(() => [{ kind: "remove", clipId }])}
        >
          移除片段
        </button>
      </div>
      <div className="ave-edit-row">
        {stream && (
          <>
            <Field
              label="输出增益（dB）"
              value={Number(audio?.gainMilli ?? 0) / 1000}
              set={(v) => setAudio(Number(v), audio?.mute ?? false)}
            />
            <label>
              <input
                type="checkbox"
                checked={audio?.mute ?? false}
                onChange={(e) =>
                  setAudio(
                    Number(audio?.gainMilli ?? 0) / 1000,
                    e.target.checked,
                  )
                }
              />
              片段静音
            </label>
          </>
        )}
        <label>
          保护片段
          <select
            value={
              doc.protectedClips.find((c) => c.clipId === clipId)?.mode ??
              "none"
            }
            onChange={(e) => {
              const mode = e.target.value as "none" | "content" | "position";
              edit(() => [{ kind: "protect", clipId, mode }]);
            }}
          >
            <option value="none">无保护</option>
            <option value="content">保护内容及字幕</option>
            <option value="position">保护内容和位置</option>
          </select>
        </label>
        <label>
          <input
            type="checkbox"
            checked={doc.lockedTrackIds.includes(clip.trackId)}
            onChange={(e) => {
              const locked = e.target.checked;
              edit(() => [
                { kind: "lockTrack", trackId: clip.trackId, locked },
              ]);
            }}
          />
          锁定轨道
        </label>
        {next && (
          <label>
            下个剪辑点
            <select
              value={transition?.kind ?? ""}
              onChange={(e) => {
                const kind = e.target.value as
                  | (typeof TRANSITION_KINDS)[number]
                  | "";
                edit(() => [
                  kind
                    ? {
                        kind: "transition",
                        leftClipId: clipId,
                        rightClipId: next.clipId,
                        look: kind,
                        duration:
                          transition?.duration ??
                          frameTime(
                            Math.max(
                              1,
                              Math.round(rationalToSeconds(rate) / 4),
                            ),
                            rate,
                          ),
                        audioCurve: transition?.audioCurve,
                      }
                    : {
                        kind: "removeTransition",
                        leftClipId: clipId,
                        rightClipId: next.clipId,
                      },
                ]);
              }}
            >
              <option value="">硬切</option>
              {TRANSITION_KINDS.map((k, i) => (
                <option value={k} key={k}>
                  {["叠化", "淡黑", "淡白", "擦除", "滑动"][i]}
                </option>
              ))}
            </select>
          </label>
        )}
        {next && transition && (
          <Field
            label="转场帧数"
            value={frameAt(transition.duration, rate)}
            set={(v) =>
              edit(() => [
                {
                  kind: "transition",
                  leftClipId: clipId,
                  rightClipId: next.clipId,
                  look: transition.kind,
                  duration: (() => {
                    const n = Number(v);
                    if (!v.trim() || !Number.isSafeInteger(n) || n <= 0)
                      throw new Error("转场帧数必须为正整数");
                    return frameTime(n, rate);
                  })(),
                  audioCurve: transition.audioCurve,
                },
              ])
            }
          />
        )}
      </div>
      {captions.map((c) => {
        const from = frameAt(c.range.start, rate),
          count = frameAt(c.range.duration, rate);
        const patch = (text: string, range: TimeRange) => ({
          kind: "subtitle" as const,
          clipId,
          cueId: c.cueId,
          text,
          range,
          mode: c.mode,
          style: c.style,
        });
        return (
          <div className="ave-edit-row" key={c.cueId}>
            <Field
              label="字幕文字"
              numeric={false}
              value={c.text}
              set={(v) => edit(() => [patch(v, c.range)])}
            />
            <Field
              label="字幕节目入点（帧）"
              value={from}
              set={(v) =>
                edit(() => [patch(c.text, frameRange(Number(v), count, rate))])
              }
            />
            <Field
              label="字幕时长（帧）"
              value={count}
              set={(v) =>
                edit(() => [patch(c.text, frameRange(from, Number(v), rate))])
              }
            />
            <button
              onClick={() =>
                edit(() => [{ kind: "removeSubtitle", cueId: c.cueId }])
              }
            >
              移除字幕
            </button>
          </div>
        );
      })}
      <form
        className="ave-edit-row"
        onSubmit={(e) => {
          e.preventDefault();
          const form = e.currentTarget;
          const text = String(new FormData(form).get("caption") ?? "").trim();
          if (text)
            edit(() => [
              {
                kind: "subtitle",
                clipId,
                cueId: nextReqId("cue"),
                range,
                text,
                mode: "metadata",
              },
            ]);
        }}
      >
        <input
          aria-label="新字幕文字"
          name="caption"
          placeholder="新字幕文字"
          required
        />
        <button>添加字幕</button>
      </form>
    </fieldset>
  );
}
