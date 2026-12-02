import React, { useEffect, useRef, useState } from "react";
import type { AveClient } from "@ave/client-sdk";
import type { EditingVersion, EditingVersionSummary } from "@ave/contracts";
import type { EditingWorkspace } from "../use-editing-workspace.js";
import { formatError } from "../workbench-state.js";
import { Modal } from "./Modal.js";

export const versionName: Record<EditingVersion["kind"], string> = {
  initial: "Agent 初稿",
  manual: "手动编辑",
  candidate: "应用 Agent 修改",
  restore: "恢复版本",
  undo: "撤销",
  redo: "重做",
};

export function EditingHistory({
  client,
  projectId,
  editing,
  onClose,
}: {
  client: AveClient;
  projectId: string;
  editing: EditingWorkspace;
  onClose: () => void;
}) {
  const [rows, setRows] = useState<EditingVersionSummary[]>([]);
  const [next, setNext] = useState<number>();
  const selectionRead = useRef(0);
  const reviewedHead = useRef<number | undefined>(undefined);
  const [selected, setSelected] = useState<EditingVersion>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const load = async (beforeVersion?: number) => {
    setLoading(true);
    try {
      const page = await client.listEditingHistory({
        projectId,
        beforeVersion,
        limit: 16,
      });
      setRows((old) =>
        beforeVersion ? [...old, ...page.versions] : page.versions,
      );
      setNext(page.nextBeforeVersion);
    } catch (e) {
      setError(formatError(e));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    void load();
  }, [client, projectId, editing.current?.version]);
  const choose = async (version: number) => {
    const read = ++selectionRead.current;
    reviewedHead.current = editing.current?.version;
    setSelected(undefined);
    try {
      const versionToView = await client.getEditingVersion({
        projectId,
        version,
      });
      if (read === selectionRead.current) setSelected(versionToView);
    } catch (e) {
      if (read === selectionRead.current) setError(formatError(e));
    }
  };
  return (
    <Modal open title="版本历史" onClose={onClose}>
      <div className="ave-edit-row">
        {(["undo", "redo"] as const).map((action) => (
          <button
            key={action}
            disabled={
              editing.busy ||
              !!editing.pending ||
              !(action === "undo"
                ? editing.value?.canUndo
                : editing.value?.canRedo)
            }
            onClick={() => {
              void editing
                .change({ action })
                .catch((e) => setError(formatError(e)));
            }}
          >
            {action === "undo" ? "撤销上次工程修改" : "重做工程修改"}
          </button>
        ))}
      </div>
      <ol className="ave-history-list">
        {rows.map((v) => (
          <li key={v.version}>
            <button
              className="ghost"
              onClick={() => void choose(v.version)}
              aria-pressed={selected?.version === v.version}
            >
              <strong>
                v{v.version} · {versionName[v.kind]}
                {editing.current?.version === v.version && " · 当前"}
              </strong>
              <span>{v.summary}</span>
              <time>{new Date(v.createdAt).toLocaleString()}</time>
            </button>
          </li>
        ))}
      </ol>
      {next && (
        <button disabled={loading} onClick={() => void load(next)}>
          更多版本
        </button>
      )}
      {selected && (
        <section>
          <h3>查看 v{selected.version}</h3>
          <p>{selected.document.draft.intent}</p>
          <ol>
            {selected.document.draft.trimOperations.map((c) => (
              <li key={c.clipId}>
                {c.clipId} · {c.source.assetId}
              </li>
            ))}
          </ol>
          {selected.document.draft.subtitleOperations.map((c) => (
            <p key={c.cueId}>{c.text}</p>
          ))}
          {editing.pending && (
            <div className="ave-edit-row">
              <button
                disabled={editing.busy}
                onClick={() => {
                  void editing.retry()?.catch((e) => setError(formatError(e)));
                }}
              >
                先保存待提交修改
              </button>
              <button
                disabled={editing.busy || !!editing.shelved}
                onClick={() => {
                  try {
                    editing.shelveDraft();
                  } catch (e) {
                    setError(formatError(e));
                  }
                }}
              >
                保留草稿后恢复
              </button>
              <button onClick={onClose}>取消恢复</button>
            </div>
          )}
          {reviewedHead.current !== editing.current?.version && (
            <p role="alert">当前工程已更新。重新选择历史版本后可以恢复。</p>
          )}
          <button
            disabled={
              editing.busy ||
              !!editing.pending ||
              reviewedHead.current !== editing.current?.version ||
              selected.version === editing.current?.version
            }
            onClick={() =>
              void editing
                .change(
                  { action: "restore", version: selected.version },
                  reviewedHead.current,
                )
                .then(onClose)
                .catch((e) => setError(formatError(e)))
            }
          >
            从 v{selected.version} 恢复为新版本
          </button>
        </section>
      )}
      {error && <p role="alert">{error}</p>}
    </Modal>
  );
}
