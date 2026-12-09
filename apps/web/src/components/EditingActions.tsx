import React, { useEffect, useState } from "react";
import type { AveClient } from "@ave/client-sdk";
import type {
  AssetMetadata,
  EditingDocument,
  EditPlanDraftV1,
  JobSnapshot,
  ProjectSnapshot,
  SourceAsset,
  TimeRange,
} from "@ave/contracts";
import { nextReqId } from "../request-id.js";
import {
  assetSequenceRate,
  buildSingleTrimDraft,
  formatError,
} from "../workbench-state.js";
import type { EditingWorkspace } from "../use-editing-workspace.js";
import { EditingHistory } from "./EditingHistory.js";
import { Modal } from "./Modal.js";
import { JOB_LABELS } from "../review-model.js";

export async function clipDraft(
  client: AveClient,
  project: ProjectSnapshot,
  asset: SourceAsset,
  range: TimeRange,
) {
  const info = await client.call<AssetMetadata>("video.v1.get_asset_metadata", {
    requestId: nextReqId("editing-source"),
    projectId: project.projectId,
    assetId: asset.assetId,
    requestedTrimRange: range,
  });
  if (!info.resolvedTrimRange || info.contentHash !== asset.original.sha256)
    throw new Error("素材版本或区间无法确认");
  const draft = buildSingleTrimDraft(
    project,
    asset,
    info.resolvedTrimRange,
    "手动建立剪辑工程",
  );
  const rate = assetSequenceRate(asset);
  if (rate) draft.sequenceRate = rate;
  return draft;
}
export function EditingActions({
  client,
  project,
  editing,
  asset,
  fromAsset,
  fromSequence,
  exportOpen,
  setExportOpen,
  onSave,
}: {
  client: AveClient;
  project: ProjectSnapshot;
  editing: EditingWorkspace;
  asset?: SourceAsset;
  fromAsset: () => Promise<EditPlanDraftV1>;
  fromSequence?: () => Promise<EditPlanDraftV1>;
  exportOpen: boolean;
  setExportOpen: (v: boolean) => void;
  onSave: (j: JobSnapshot) => void;
}) {
  const [dialog, setDialog] = useState<"" | "init" | "history" | "save">("");
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  const [plan, setPlan] = useState("");
  const run = async (fn: () => Promise<unknown> | void) => {
    if (working) return;
    setWorking(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(formatError(e));
    } finally {
      setWorking(false);
    }
  };
  const init = (source: () => Promise<EditPlanDraftV1>) =>
    run(async () => {
      const draft = await source();
      const document: EditingDocument = {
        schemaVersion: "ave.editing/v1",
        sequenceId: nextReqId("sequence"),
        draft,
        protectedClips: [],
        lockedTrackIds: [],
        manualClipIds: [],
        splitSources: [],
      };
      await editing.change({ action: "initialize", document });
      setDialog("");
    });
  const [exportVersion, setExportVersion] = useState<number>();
  useEffect(() => {
    setExportVersion(exportOpen ? editing.current?.version : undefined);
  }, [exportOpen]);
  const ver =
    exportOpen && exportVersion !== undefined
      ? exportVersion
      : editing.current?.version;
  const stale = ver !== editing.current?.version;
  const render = editing.value?.renders.findLast(
    (r) => r.purpose === "export" && r.version === ver && !r.candidateId,
  );
  const related = render
    ? project.jobs.filter((j) => j.planId === render.planId)
    : [];
  const job =
    related.find((j) => j.kind === "export") ??
    related.find((j) => j.kind === "final") ??
    related.find((j) => j.kind === "preview");
  const failed =
    job?.state === "failed" || job?.state === "cancelled" || !!job?.saveError;
  return (
    <>
      <button
        className="ghost ave-save-state"
        onClick={() => {
          setError("");
          setDialog(!editing.pending && !editing.current ? "init" : "save");
        }}
      >
        {editing.saveLabel}
      </button>
      {ver && (
        <>
          <button className="ghost" onClick={() => setDialog("history")}>
            历史
          </button>
        </>
      )}
      {dialog === "history" && (
        <EditingHistory
          client={client}
          projectId={project.projectId}
          editing={editing}
          onClose={() => setDialog("")}
        />
      )}
      <Modal
        open={dialog === "init"}
        title="建立共享工程"
        onClose={() => setDialog("")}
      >
        {asset && (
          <button disabled={working} onClick={() => void init(fromAsset)}>
            从所选素材建立 · {asset.displayName}
          </button>
        )}
        {fromSequence && (
          <button disabled={working} onClick={() => void init(fromSequence)}>
            保存当前手动序列为共享工程
          </button>
        )}
        {!!project.plans.length && (
          <>
            <label>
              已有方案
              <select value={plan} onChange={(e) => setPlan(e.target.value)}>
                <option value="">选择具体方案</option>
                {project.plans.map((p) => (
                  <option key={p.planId} value={p.planId}>
                    {p.intent} · {p.planId}
                  </option>
                ))}
              </select>
            </label>
            <button
              disabled={!plan || working}
              onClick={() =>
                void run(async () => {
                  await editing.change({ action: "initialize", planId: plan });
                  setDialog("");
                })
              }
            >
              从所选方案建立
            </button>
          </>
        )}
        {!asset && !project.plans.length && (
          <p>导入视频或图片，或在聊天中描述初稿要求。</p>
        )}
        {(error || editing.error) && (
          <p role="alert">{error || editing.error}</p>
        )}
      </Modal>
      <Modal
        open={dialog === "save"}
        title="工程保存状态"
        onClose={() => setDialog("")}
      >
        <p>{editing.saveLabel}</p>
        {editing.shelved && (
          <>
            <p>保留的草稿 · v{editing.shelved.baseVersion}</p>
            <button
              disabled={working || editing.busy || !!editing.pending}
              onClick={() => void run(editing.resumeShelved)}
            >
              查看并恢复待保存草稿
            </button>
          </>
        )}
        {editing.pending && (
          <>
            <p>
              待保存修改基于 v{editing.pending.baseVersion} ·{" "}
              {editing.pending.requestId}
            </p>
            <details>
              <summary>查看待保存修改</summary>
              <pre>{JSON.stringify(editing.pending, null, 2)}</pre>
            </details>
            <button
              disabled={working || editing.busy}
              onClick={() =>
                void run(async () => {
                  await editing.retry();
                  setDialog("");
                })
              }
            >
              重试保存
            </button>
            <button
              disabled={editing.busy || !!editing.shelved}
              onClick={() => void run(editing.shelveDraft)}
            >
              保留草稿，返回当前工程
            </button>
            <button
              disabled={editing.busy}
              onClick={() => {
                editing.discardDraft();
                setDialog("");
              }}
            >
              放弃本地待保存修改
            </button>
          </>
        )}
        {(error || editing.error) && (
          <p role="alert">{error || editing.error}</p>
        )}
      </Modal>
      <Modal
        open={exportOpen}
        title="导出当前版本"
        onClose={() => setExportOpen(false)}
      >
        <h3>
          {project.title} · v{ver}
        </h3>
        {!stale && <p>{editing.current?.summary}</p>}
        {stale && (
          <p role="alert">
            当前已保存 v{editing.current?.version}，请重新选择导出版本。
            <button onClick={() => setExportVersion(editing.current?.version)}>
              选择当前版本
            </button>
          </p>
        )}
        {render && (
          <p role="status">
            {job ? (JOB_LABELS[job.state] ?? job.state) : "已提交导出"}
            {job?.error?.sanitizedDetail && " · " + job.error.sanitizedDetail}
          </p>
        )}
        {job?.savedFile && <p>{job.savedFile.relativePath}</p>}
        {job?.saveError && <p role="alert">{job.saveError}</p>}
        {job?.kind === "export" && job.state === "completed" && (
          <button onClick={() => onSave(job)}>另存已校验文件</button>
        )}
        <button
          disabled={working || stale || !ver || (!!render && !failed)}
          onClick={() =>
            void run(() =>
              editing.render({ purpose: "export", version: ver! }, failed),
            )
          }
        >
          {failed ? "重试导出" : "确认导出 v" + ver}
        </button>
        {error && <p role="alert">{error}</p>}
      </Modal>
    </>
  );
}
