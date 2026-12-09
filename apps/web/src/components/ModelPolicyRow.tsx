import React, { useState } from "react";
import { CHATGPT_PLANNER_ORIGIN, FramePreviewDestinationSchema, type ModelPolicy } from "@ave/contracts";
import { formatError } from "../workbench-state.js";

export function ModelPolicyRow({ policy, allowCloudModels, onSetPreview, onRemove }: {
  policy: ModelPolicy;
  allowCloudModels: boolean;
  onSetPreview: (policy: ModelPolicy, destination?: string) => Promise<void>;
  onRemove: (provider: string, modelId: string) => Promise<void>;
}) {
  const [origin, setOrigin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const granted = policy.framePreviewDestination;
  const chatgpt = policy.provider === "chatgpt";
  const canGrant = allowCloudModels && policy.enabled;

  async function save(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  }

  function grant() {
    const destination = chatgpt ? CHATGPT_PLANNER_ORIGIN : origin.trim().replace(/\/$/, "");
    if (!FramePreviewDestinationSchema.safeParse(destination).success) {
      setError("请填写后台模型地址使用的 HTTPS 来源，例如 https://model.example.com。仅填写协议、域名和可选端口。");
      return;
    }
    void save(() => onSetPreview(policy, destination));
  }

  return (
    <div className="ave-model-policy">
      <div className="ave-stream-head">
        <strong>{policy.provider}/{policy.modelId} ({policy.location})</strong>
        <button type="button" className="ghost sm" disabled={busy}
          onClick={() => void save(() => onRemove(policy.provider, policy.modelId))}>移除</button>
      </div>
      {policy.location === "cloud" && policy.stages.includes("planning") && (
        <details>
          <summary>视频预览帧 · {granted ? "已授权" : "未授权"}</summary>
          <p>授权后，模型可接收本项目素材的预览帧。有选区的请求只发送选区内的画面。</p>
          {granted || chatgpt ? <p>接收地址 <code>{granted ?? CHATGPT_PLANNER_ORIGIN}</code></p> : (
            <label>接收地址
              <input type="url" value={origin} onChange={e => setOrigin(e.target.value)}
                placeholder="后台模型地址的 HTTPS 来源" autoComplete="off" spellCheck={false} />
            </label>
          )}
          {!canGrant && <p>启用项目云模型许可和此规划模型后，才可发送预览帧。</p>}
          <button type="button" className="secondary sm" disabled={busy || (!granted && !canGrant)}
            onClick={granted ? () => void save(() => onSetPreview(policy)) : grant}>
            {granted ? "撤销预览帧授权" : "允许发送预览帧"}
          </button>
        </details>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
