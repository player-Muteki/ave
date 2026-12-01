import React from "react";
import type { SourceAsset, AssetMetadata } from "@ave/contracts";
import { describeAssetMeta } from "../workbench-state.js";
import { HotNumberInput } from "./HotNumberInput.js";

export function SourceProperties({
  asset,
  metadata,
  start,
  duration,
  onStart,
  onDuration,
  onSubmit,
  submitting,
}: {
  asset: SourceAsset | undefined;
  metadata: AssetMetadata | null;
  start: string;
  duration: string;
  onStart: (value: string) => void;
  onDuration: (value: string) => void;
  onSubmit: () => void;
  submitting: boolean;
}) {
  if (!asset)
    return <p className="ave-empty-hint">选择素材后检查属性与裁剪范围。</p>;
  const info = describeAssetMeta(asset, metadata);
  return (
    <div className="ave-source-properties">
      <strong>{asset.displayName}</strong>
      <details open>
        <summary>素材属性</summary>
        <dl className="ave-facts">
          <div>
            <dt>画面</dt>
            <dd>
              {info.width && info.height
                ? `${info.width} × ${info.height}`
                : "尚无尺寸信息"}
            </dd>
          </div>
          <div>
            <dt>帧率</dt>
            <dd>{info.fps ? `${info.fps} fps` : "未报告"}</dd>
          </div>
          <div>
            <dt>时长</dt>
            <dd>
              {info.durationSec === null
                ? "未报告"
                : `${info.durationSec.toFixed(3)} s`}
            </dd>
          </div>
          <div>
            <dt>格式</dt>
            <dd>{info.videoCodec || "未报告"}</dd>
          </div>
        </dl>
      </details>
      <details open>
        <summary>原素材裁剪</summary>
        <HotNumberInput
          label="起点"
          ariaLabel="属性裁剪起点"
          value={start}
          min={0}
          max={info.durationSec ?? 86400}
          step={1 / (info.fps || 25)}
          onChange={onStart}
        />
        <HotNumberInput
          label="时长"
          ariaLabel="属性裁剪长度"
          value={duration}
          min={1 / (info.fps || 25)}
          max={info.durationSec ?? 86400}
          step={1 / (info.fps || 25)}
          onChange={onDuration}
        />
        <button type="button" disabled={submitting} onClick={onSubmit}>
          提交属性中的裁剪方案
        </button>
        <p className="ave-status-msg">范围变更仅进入草稿，提交后仍需审批。</p>
      </details>
    </div>
  );
}
