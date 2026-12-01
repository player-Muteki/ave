import { describe, expect, it, vi } from "vitest";
import type {
  ModelPolicy,
  PlanningRunStatus,
  StartPlanningRunInput,
} from "@ave/contracts";
import {
  availablePlanningModels,
  planningModelKey,
  selectedPlanningModel,
  startPlanning,
} from "../src/planning-model.js";

describe("planning model selection and credential boundary", () => {
  it("keeps selection within enabled, permitted planning policies", () => {
    const policy = (
      modelId: string,
      changes: Partial<ModelPolicy> = {},
    ): ModelPolicy => ({
      provider: "local",
      modelId,
      location: "local",
      enabled: true,
      stages: ["planning"],
      ...changes,
    });
    const first = policy("first");
    const second = policy("second");
    const cloud = policy("cloud", { provider: "chatgpt", location: "cloud" });
    const policies = {
      requestId: "request",
      projectId: "project",
      policyCount: 5,
      allowCloudModels: false,
      policies: [
        first,
        second,
        cloud,
        policy("disabled", { enabled: false }),
        policy("segmentation", { stages: ["segmentation"] }),
      ],
    };
    expect(availablePlanningModels(policies)).toEqual([first, second]);
    expect(selectedPlanningModel(policies, planningModelKey(second))).toBe(
      second,
    );
    expect(selectedPlanningModel(policies, planningModelKey(cloud))).toBeUndefined();
    expect(selectedPlanningModel(policies, "")).toBe(first);
    expect(
      selectedPlanningModel(
        { ...policies, allowCloudModels: true },
        planningModelKey(cloud),
      ),
    ).toBe(cloud);
    expect(selectedPlanningModel(null, "")).toBeUndefined();
  });

  it("uses desktop account IPC for ChatGPT and never falls back to renderer RPC", async () => {
    const input: StartPlanningRunInput = {
      requestId: "request",
      projectId: "project",
      prompt: "保留选区",
      model: { provider: "chatgpt", id: "model" },
    };
    const result = { runId: "run", state: "running" } as PlanningRunStatus;
    const rpc = vi.fn(async () => result);
    const account = vi.fn(async () => result);
    expect(await startPlanning(input, rpc, account)).toBe(result);
    expect(account).toHaveBeenCalledWith(input);
    expect(rpc).not.toHaveBeenCalled();
    await expect(startPlanning(input, rpc)).rejects.toThrow("桌面版登录");
    expect(rpc).not.toHaveBeenCalled();
    const local = { ...input, model: { provider: "local", id: "model" } };
    expect(await startPlanning(local, rpc, account)).toBe(result);
    expect(rpc).toHaveBeenCalledWith(local);
  });
});
