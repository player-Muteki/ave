import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChangeEditingSequenceInputSchema,
  type ChangeEditingSequenceInput,
  type EditingScope,
  type EditingState,
  type RenderEditingVersionInput,
} from "@ave/contracts";
import type { AveClient } from "@ave/client-sdk";
import { nextReqId } from "./request-id.js";
import { formatError } from "./workbench-state.js";

type Payload<T> = T extends unknown
  ? Omit<T, "projectId" | "requestId" | "baseVersion">
  : never;
export type Change = Payload<ChangeEditingSequenceInput>;
const whole = (): EditingScope => ({ clipIds: [] });
type DraftBucket = "pending" | "shelved";

function recoveryPrefix(projectId: string, bucket: DraftBucket) {
  return (
    "ave.editRecovery.v2." + encodeURIComponent(projectId) + "/" + bucket + "/"
  );
}

function saveRecovery(batch: ChangeEditingSequenceInput, bucket: DraftBucket) {
  try {
    localStorage.setItem(
      recoveryPrefix(batch.projectId, bucket) +
        encodeURIComponent(batch.requestId),
      JSON.stringify(batch),
    );
  } catch {
    // Storage unavailable or quota exceeded; keep in-memory draft intact
  }
}

// Preserve per-request ownership across windows. A receipt releases exactly its own batch.
function dropRecovery(batch: ChangeEditingSequenceInput, bucket: DraftBucket) {
  try {
    localStorage.removeItem(
      recoveryPrefix(batch.projectId, bucket) +
        encodeURIComponent(batch.requestId),
    );
    const legacyKey =
      "ave.pendingEdit.v1." +
      batch.projectId +
      (bucket === "shelved" ? ".shelved" : "");
    const raw = localStorage.getItem(legacyKey);
    if (raw) {
      const parsed = JSON.parse(raw) as { requestId?: unknown } | null;
      if (parsed && parsed.requestId === batch.requestId) {
        localStorage.removeItem(legacyKey);
      }
    }
  } catch {
    // Ignore corrupted legacy key or restricted storage
  }
}

function firstRecovery(projectId: string, bucket: DraftBucket): string | null {
  try {
    const prefix = recoveryPrefix(projectId, bucket);
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(prefix)) return localStorage.getItem(key);
    }
    return localStorage.getItem(
      "ave.pendingEdit.v1." +
        projectId +
        (bucket === "shelved" ? ".shelved" : ""),
    );
  } catch {
    return null;
  }
}

/** Keep only the unacknowledged operation batch locally. The timeline always comes from the daemon. */
export function useEditingWorkspace(
  client: AveClient | null,
  projectId: string,
  chat: string,
  revision: number,
) {
  const owner = useRef({ client, projectId, chat });
  owner.current = { client, projectId, chat };
  const [view, setView] = useState<{
    projectId: string;
    chat: string;
    value: EditingState;
  }>();
  const value =
    view?.projectId === projectId
      ? view.chat === chat
        ? view.value
        : { ...view.value, candidates: [] }
      : undefined;
  const current = value?.current;
  const [pending, setPending] = useState<ChangeEditingSequenceInput>();
  const [recoveryGeneration, reloadRecovery] = useState(0);
  const [shelved, setShelved] = useState<ChangeEditingSequenceInput>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [selection, setSelection] = useState<{
    projectId: string;
    scope: EditingScope;
  }>();
  const scope = selection?.projectId === projectId ? selection.scope : whole();
  const sequence = useRef(0);
  const activeRequest = useRef<Promise<void> | null>(null);
  const dirty = useRef<ChangeEditingSequenceInput | undefined>(undefined);
  const reload = useCallback(async () => {
    const ownerAtStart = owner.current;
    if (!ownerAtStart.client || !ownerAtStart.projectId) return;
    const token = ++sequence.current;
    const { client, projectId, chat } = ownerAtStart;
    const fresh = await client.getEditingState({
      projectId,
      conversationId: chat,
    });
    if (
      owner.current.projectId === projectId &&
      owner.current.chat === chat &&
      owner.current.client === client &&
      sequence.current === token
    )
      setView({ projectId, chat, value: fresh });
    return fresh;
  }, []);
  useEffect(() => {
    let active = true;
    void reload().catch((e) => {
      if (active) setError(formatError(e));
    });
    return () => {
      active = false;
    };
  }, [client, projectId, chat, revision, reload]);
  useEffect(() => {
    let active = true;
    dirty.current = undefined;
    setBusy(false);
    setPending(undefined);
    setShelved(undefined);
    setError("");
    if (!projectId) return;
    try {
      const shelf = firstRecovery(projectId, "shelved");
      if (shelf) {
        const saved = ChangeEditingSequenceInputSchema.parse(JSON.parse(shelf));
        if (saved.projectId === projectId) setShelved(saved);
      }
    } catch {
      // Corrupted shelved draft must not block pending draft recovery
    }
    try {
      const raw = firstRecovery(projectId, "pending");
      if (!raw) return;
      const batch = ChangeEditingSequenceInputSchema.parse(JSON.parse(raw));
      if (batch.projectId !== projectId)
        throw new Error("恢复草稿的项目身份不匹配");
      dirty.current = batch;
      setPending(batch);
      if (!client) return;
      void client
        .reconcileMutation(projectId, batch.requestId)
        .then(async (r) => {
          if (
            !active ||
            dirty.current?.requestId !== batch.requestId ||
            !r.mutation
          )
            return;
          dropRecovery(batch, "pending");
          reloadRecovery((n) => n + 1);
          dirty.current = undefined;
          setPending(undefined);
          await reload();
        })
        .catch((e) => {
          if (active) setError(formatError(e));
        });
    } catch (e) {
      setError(formatError(e));
    }
    return () => {
      active = false;
    };
  }, [client, projectId, reload, recoveryGeneration]);

  const send = async (batch: ChangeEditingSequenceInput) => {
    if (!projectId || projectId !== batch.projectId)
      throw new Error("未连接该项目");
    if (activeRequest.current) return activeRequest.current;
    const task = (async () => {
      try {
        dirty.current = batch;
        setPending(batch);
        saveRecovery(batch, "pending");
        setBusy(true);
        setError("");
        if (!client) throw new Error("后台已断开，待保存草稿已保留。");
        const result = await client.changeEditingSequence(batch);
        dropRecovery(batch, "pending");
        if (owner.current.projectId !== projectId) return;
        dirty.current = undefined;
        setPending(undefined);
        sequence.current++;
        if (
          owner.current.chat === chat &&
          (!batch.conversationId || batch.conversationId === chat)
        )
          setView({ projectId, chat, value: result });
        await reload().catch((e) => {
          if (owner.current.projectId === projectId)
            setError("保存已确认，刷新工程失败：" + formatError(e));
        });
        if (firstRecovery(projectId, "pending")) reloadRecovery((n) => n + 1);
      } catch (e) {
        if (owner.current.projectId === projectId) setError(formatError(e));
        throw e;
      } finally {
        if (owner.current.projectId === projectId) setBusy(false);
      }
    })();
    activeRequest.current = task;
    try {
      await task;
    } finally {
      if (activeRequest.current === task) activeRequest.current = null;
    }
  };
  const change = (operation: Change, baseVersion = current?.version ?? 0) => {
    if (!value) throw new Error("正在读取当前编辑版本");
    if (dirty.current || activeRequest.current)
      throw new Error("请先确认待保存的修改");
    return send({
      ...(chat && chat !== "legacy" ? { conversationId: chat } : {}),
      ...operation,
      projectId,
      baseVersion,
      requestId: nextReqId("editing"),
    });
  };
  const flush = useCallback(async () => {
    if (activeRequest.current) await activeRequest.current;
    if (dirty.current)
      throw new Error("该工程有待保存修改，请在保存状态中重试或放弃草稿。");
  }, []);
  const discardDraft = () => {
    if (activeRequest.current || !dirty.current) return;
    dropRecovery(dirty.current, "pending");
    reloadRecovery((n) => n + 1);
    dirty.current = undefined;
    setPending(undefined);
    setError("");
  };
  const shelveDraft = () => {
    if (!dirty.current || activeRequest.current) return;
    if (shelved) throw new Error("已有保留的草稿，请先处理后再保留下一份。");
    saveRecovery(dirty.current, "shelved");
    setShelved(dirty.current);
    discardDraft();
  };
  const resumeShelved = async () => {
    if (!shelved || dirty.current || !client) return;
    const receipt = await client.reconcileMutation(
      projectId,
      shelved.requestId,
    );
    if (owner.current.projectId !== projectId || dirty.current) return;
    if (!receipt.mutation) {
      saveRecovery(shelved, "pending");
      dirty.current = shelved;
      setPending(shelved);
    }
    dropRecovery(shelved, "shelved");
    reloadRecovery((n) => n + 1);
    setShelved(undefined);
    await reload();
  };
  const render = async (
    input: Omit<RenderEditingVersionInput, "projectId" | "requestId">,
    fresh = false,
  ) => {
    await flush();
    if (!client || !projectId) throw new Error("请先连接项目");
    const key =
      "ave.render.v1." +
      JSON.stringify([
        projectId,
        input.version,
        input.candidateId,
        input.purpose,
        input.range,
      ]);
    let storedId: string | null = null;
    try {
      storedId = !fresh ? localStorage.getItem(key) : null;
    } catch {
      storedId = null;
    }
    const requestId = storedId || nextReqId("render");
    try {
      localStorage.setItem(key, requestId);
    } catch {
      // Ignore storage quota/restriction errors
    }
    const result = await client.renderEditingVersion({
      ...input,
      projectId,
      requestId,
    });
    await reload();
    return result;
  };
  return {
    value,
    current,
    scope,
    setScope: (scope: EditingScope) => setSelection({ projectId, scope }),
    busy,
    error,
    pending,
    shelved,
    shelveDraft,
    resumeShelved,
    change,
    retry: () => dirty.current && send(dirty.current),
    discardDraft,
    flush,
    render,
    reload,
    saveLabel: busy
      ? "正在保存"
      : pending
        ? pending.baseVersion !== (current?.version ?? 0)
          ? "版本冲突"
          : "待重试"
        : current
          ? "已保存 · v" + current.version
          : error
            ? "读取失败"
            : value
              ? "尚无共享序列"
              : "正在读取",
  };
}
export type EditingWorkspace = ReturnType<typeof useEditingWorkspace>;
