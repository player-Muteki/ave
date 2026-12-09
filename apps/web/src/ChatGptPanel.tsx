import React, { useCallback, useEffect, useRef, useState } from "react";
import type { AveClient } from "@ave/client-sdk";
import type {
  ModelPolicyListResultSchema,
  PlanningRunStatus,
  StartPlanningRunInput,
} from "@ave/contracts";
import type { z } from "zod";
import { enablePlanningPolicy } from "./planning-model.js";

interface AccountStatus {
  account: string | null;
  enabled: boolean;
  persistent: boolean;
  pending: boolean;
}
export interface ChatGptBridge {
  accountStatus(): Promise<AccountStatus>;
  accountLogin(): Promise<unknown>;
  accountLogout(): Promise<void>;
  accountCancel(): Promise<void>;
  accountModels(): Promise<Array<{ id: string; name: string }>>;
  accountUsage(): Promise<void>;
  accountPlan(input: StartPlanningRunInput): Promise<PlanningRunStatus>;
}
type Policies = z.infer<typeof ModelPolicyListResultSchema>;
const requestId = () => crypto.randomUUID();

export function ChatGptPanel({
  bridge,
  client,
  projectId,
  onPoliciesChange,
  onModelSelected,
}: {
  bridge: ChatGptBridge;
  client: AveClient | null;
  projectId?: string;
  onPoliciesChange?: (policies: Policies) => void;
  onModelSelected?: (modelId: string) => void;
}) {
  const [account, setAccount] = useState<AccountStatus>();
  const [models, setModels] = useState<Array<{ id: string; name: string }>>([]);
  const [model, setModel] = useState("");
  const [policies, setPolicies] = useState<Policies>();
  const [notice, setNotice] = useState("");
  const [working, setWorking] = useState(false);
  const busy = useRef(false);
  const alive = useRef(true);
  const sync = useCallback(async () => {
    const state = await bridge.accountStatus();
    if (!alive.current) return;
    setAccount(state);
    if (!state.enabled) {
      setModels([]);
      setModel("");
      return;
    }
    const list = await bridge.accountModels();
    if (!alive.current) return;
    setModels(list);
    setModel((old) =>
      list.some((m) => m.id === old) ? old : (list[0]?.id ?? ""),
    );
  }, [bridge]);
  const syncPolicy = useCallback(async () => {
    if (!client || !projectId) return;
    const result = await client.call<Policies>("video.v1.get_model_policies", {
      projectId,
      requestId: requestId(),
    });
    if (alive.current) setPolicies(result);
    return result;
  }, [client, projectId]);
  const error = (err: unknown) => {
    if (alive.current)
      setNotice(err instanceof Error ? err.message : String(err));
  };
  useEffect(() => {
    alive.current = true;
    void sync().catch(error);
    void syncPolicy().catch(error);
    return () => {
      alive.current = false;
    };
  }, [sync, syncPolicy]);
  async function act(fn: () => Promise<void>) {
    if (busy.current) return;
    busy.current = true;
    setWorking(true);
    setNotice("");
    try {
      await fn();
    } catch (err) {
      error(err);
    } finally {
      busy.current = false;
      if (alive.current) setWorking(false);
    }
  }
  const enabled =
    policies?.allowCloudModels &&
    policies.policies.some(
      (p) =>
        p.provider === "chatgpt" &&
        p.modelId === model &&
        p.enabled &&
        p.location === "cloud" &&
        p.stages.includes("planning"),
    );
  return (
    <section className="ave-account-panel">
      <h3>ChatGPT 账号授权</h3>
      <p>
        {account?.account ?? "尚未登录 ChatGPT"}
        {account?.account &&
          (account.enabled
            ? " · 已授权使用 ChatGPT 套餐"
            : " · 尚未授权使用套餐")}
        {account &&
          !account.persistent &&
          " · 仅本次使用，关闭应用后需重新登录"}
      </p>
      {!account?.enabled && (
        <button
          disabled={working}
          onClick={() =>
            void act(async () => {
              setAccount((old) =>
                old
                  ? { ...old, pending: true }
                  : { account: null, enabled: false, persistent: false, pending: true },
              );
              try {
                await bridge.accountLogin();
              } finally {
                await sync().catch(() => {});
              }
              const latest = await bridge.accountStatus().catch(() => null);
              if (alive.current && latest?.enabled)
                setNotice("符合条件的 AI 请求将使用你的 ChatGPT 套餐。");
            })
          }
        >
          {account?.account ? "授权使用套餐" : "使用 ChatGPT 继续"}
        </button>
      )}
      {account?.pending && (
        <button onClick={() => void bridge.accountCancel().catch(error)}>
          取消登录
        </button>
      )}
      {account?.account && (
        <button
          disabled={working}
          onClick={() =>
            void act(async () => {
              try {
                await bridge.accountLogout();
              } finally {
                await sync();
              }
            })
          }
        >
          退出账号
        </button>
      )}
      {account?.enabled && (
        <>
          <label>
            {" "}
            使用 ChatGPT 套餐 · 模型{" "}
            <select disabled={working} value={model} onChange={(e) => setModel(e.target.value)}>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </label>
          <button disabled={working} onClick={() => void act(sync)}>
            刷新模型
          </button>
          <button onClick={() => void bridge.accountUsage().catch(error)}>
            管理用量
          </button>
          {enabled && (
            <button disabled={working} onClick={() => onModelSelected?.(model)}>
              在输入框使用所选模型
            </button>
          )}
          {!models.length && <p>当前账号没有可用模型，或模型列表尚未加载。</p>}
          {client && projectId && model && !enabled && (
            <button
              disabled={working}
              onClick={() =>
                void act(async () => {
                  await client!.call("video.v1.set_project_cloud_policy", {
                    requestId: requestId(),
                    projectId,
                    allowCloudModels: true,
                  });
                  const existing = policies?.policies.find(p => p.provider === "chatgpt" && p.modelId === model);
                  await client!.call("video.v1.set_model_policy", {
                    requestId: requestId(),
                    projectId,
                    policy: enablePlanningPolicy("chatgpt", model, "cloud", existing),
                    expectedPolicy: existing,
                  });
                  const updated = await syncPolicy();
                  if (updated) onPoliciesChange?.(updated);
                  onModelSelected?.(model);
                })
              }
            >
              允许此项目使用所选云模型
            </button>
          )}
        </>
      )}
      {projectId && (
        <p className="ave-status-msg">
          在下方统一输入框描述剪辑要求。AVE 会发送本项目最近 8
          轮已完成对话、当前指令、项目元数据与工具结果。要让云模型看到画面，请在下方的项目模型列表中授权发送预览帧。
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
