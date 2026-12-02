import React, { useEffect, useMemo, useRef, useState } from "react";
import type { ModelPolicyListResultSchema } from "@ave/contracts";
import type { z } from "zod";
import type { ChatGptBridge } from "../ChatGptPanel.js";
import {
  availablePlanningModels,
  planningModelKey,
  selectedPlanningModel,
} from "../planning-model.js";
import { Icon } from "./Icon.js";
import { Popover } from "./Popover.js";
import { createModelCatalogReader } from "../model-catalog.js";

type Policies = z.infer<typeof ModelPolicyListResultSchema>;
function modelName(id: string) {
  return id
    .replace(/^gpt-/i, "GPT-")
    .replace(
      /-(sol|astra|terra|luna)\b/gi,
      (_, name: string) => ` ${name[0]!.toUpperCase()}${name.slice(1)}`,
    );
}

export function ModelPicker({
  policies,
  value,
  onChange,
  bridge,
  onSavePolicy,
  onToggleCloudModels,
  onOpenAccounts,
}: {
  policies: Policies | null;
  value: string;
  onChange?: (key: string) => void;
  bridge?: ChatGptBridge;
  onSavePolicy: (
    provider: string,
    model: string,
    location: "cloud" | "local",
  ) => Promise<void>;
  onToggleCloudModels: (enabled: boolean) => Promise<void>;
  onOpenAccounts: () => void;
}) {
  const [catalog, setCatalog] = useState<Array<{ id: string; name: string }>>(
    [],
  );
  const [accountEnabled, setAccountEnabled] = useState(false);
  const [loading, setLoading] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState("");
  const readCatalog = useMemo(
    () =>
      bridge?.accountStatus ? createModelCatalogReader(bridge) : undefined,
    [bridge],
  );
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const selected = selectedPlanningModel(policies, value);
  const options = useMemo(() => {
    const entries = new Map(
      availablePlanningModels(policies).map((policy) => [
        planningModelKey(policy),
        {
          key: planningModelKey(policy),
          name: modelName(policy.modelId),
          provider: policy.provider,
          modelId: policy.modelId,
          location: policy.location,
        },
      ]),
    );
    if (accountEnabled)
      for (const model of catalog) {
        const key = JSON.stringify(["chatgpt", model.id]);
        entries.set(key, {
          key,
          name: model.name || modelName(model.id),
          provider: "chatgpt",
          modelId: model.id,
          location: "cloud",
        });
      }
    return [...entries.values()];
  }, [policies, catalog, accountEnabled]);
  const defaultPolicy = availablePlanningModels(policies)[0];
  const defaultOption = defaultPolicy
    ? options.find((option) => option.key === planningModelKey(defaultPolicy))
    : options[0];
  const choose = async (
    option: (typeof options)[number] | undefined,
    automatic: boolean,
    close: () => void,
  ) => {
    if (!option || choosing) return;
    setChoosing(true);
    setError("");
    try {
      if (
        option.provider === "chatgpt" &&
        !availablePlanningModels(policies).some(
          (policy) => planningModelKey(policy) === option.key,
        )
      ) {
        if (!policies?.allowCloudModels) await onToggleCloudModels(true);
        if (!alive.current) return;
        await onSavePolicy("chatgpt", option.modelId, "cloud");
      }
      if (!alive.current) return;
      onChange?.(automatic ? "" : option.key);
      close();
    } catch {
      if (alive.current) setError("模型切换失败，请重试");
    } finally {
      if (alive.current) setChoosing(false);
    }
  };
  const load = async () => {
    setError("");
    if (!readCatalog) return;
    setLoading(catalog.length === 0);
    try {
      const { enabled, models } = await readCatalog();
      if (!alive.current) return;
      setAccountEnabled(enabled);
      setCatalog(models);
    } catch {
      if (alive.current) {
        setError("账号模型暂时无法读取");
        setCatalog([]);
      }
    } finally {
      if (alive.current) setLoading(false);
    }
  };
  return (
    <Popover
      label="选择模型"
      role="menu"
      className="ave-model-menu"
      triggerClassName="ave-model-picker"
      onOpen={() => void load()}
      trigger={
        <>
          <span>
            {selected
              ? (selected.provider === "chatgpt"
                  ? catalog.find((model) => model.id === selected.modelId)?.name
                  : undefined) || modelName(selected.modelId)
              : "选择模型"}
          </span>
          <Icon name="chevron" />
        </>
      }
    >
      {(close) => (
        <>
          <p className="ave-popover-heading">选择模型</p>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={!value}
            disabled={choosing || !options.length}
            className="ave-model-option"
            onClick={() => void choose(defaultOption, true, close)}
          >
            <span>
              <span>默认</span>
              <small>自动选择可用模型</small>
            </span>
            {!value && <Icon name="check" />}
          </button>
          {options.map((option) => (
            <button
              type="button"
              key={option.key}
              role="menuitemradio"
              aria-checked={value === option.key}
              disabled={choosing}
              className="ave-model-option"
              onClick={() => void choose(option, false, close)}
            >
              <span>
                {option.name}
                {options.filter((item) => item.modelId === option.modelId)
                  .length > 1 && <small>{option.provider}</small>}
              </span>
              {value === option.key && <Icon name="check" />}
            </button>
          ))}
          {loading && (
            <p role="status" className="ave-popover-note">
              正在读取账号模型…
            </p>
          )}
          {error && (
            <p role="status" className="ave-popover-note">
              {error}
            </p>
          )}
          {!loading && !options.length && (
            <p className="ave-popover-note">尚无可用模型</p>
          )}
          <button
            type="button"
            role="menuitem"
            className="ghost ave-model-accounts"
            onClick={() => {
              close();
              onOpenAccounts();
            }}
          >
            登录与模型授权
          </button>
        </>
      )}
    </Popover>
  );
}
