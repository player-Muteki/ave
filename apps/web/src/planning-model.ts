import type {
  ModelPolicyListResultSchema,
  ModelPolicy,
  PlanningRunStatus,
  StartPlanningRunInput,
} from "@ave/contracts";
import type { z } from "zod";

type Policies = z.infer<typeof ModelPolicyListResultSchema>;
type Policy = Policies["policies"][number];

export function enablePlanningPolicy(
  provider: string, modelId: string, location: ModelPolicy["location"], existing?: ModelPolicy,
): ModelPolicy {
  const policy: ModelPolicy = {
    ...existing, provider, modelId, location, enabled: true,
    stages: [...new Set([...(existing?.stages ?? []), "planning" as const])],
  };
  if (existing?.location !== location) delete policy.framePreviewDestination;
  return policy;
}

export function planningModelKey(policy: Policy): string {
  return JSON.stringify([policy.provider, policy.modelId]);
}

export function availablePlanningModels(policies: Policies | null): Policy[] {
  return (
    policies?.policies.filter(
      (p) =>
        p.enabled &&
        p.stages.includes("planning") &&
        (p.location === "local" || policies.allowCloudModels),
    ) ?? []
  );
}

export function selectedPlanningModel(
  policies: Policies | null,
  key: string,
): Policy | undefined {
  const available = availablePlanningModels(policies);
  return key ? available.find((p) => planningModelKey(p) === key) : available[0];
}

/** ChatGPT credentials stay in the desktop process, never in renderer RPC. */
export function startPlanning(
  input: StartPlanningRunInput,
  startRpc: (input: StartPlanningRunInput) => Promise<PlanningRunStatus>,
  accountPlan?: (input: StartPlanningRunInput) => Promise<PlanningRunStatus>,
): Promise<PlanningRunStatus> {
  if (input.model?.provider === "chatgpt") {
    if (!accountPlan)
      return Promise.reject(
        new Error(
          "ChatGPT 规划需要桌面版登录；请在模型设置中配置其他可用模型。",
        ),
      );
    return accountPlan(input);
  }
  return startRpc(input);
}
