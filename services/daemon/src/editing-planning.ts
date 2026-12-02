import {
  editorFailure,
  type EditPlanDraftV1,
  type EditingDocument,
  type EditingScope,
  type EditorPrincipal,
  type StartPlanningRunInput,
} from "@ave/contracts";
import {
  assertEditingScope,
  assertEditingCandidate,
  planToEditingDocument,
  sha256Json,
} from "@ave/domain";
import {
  editingRenderForPlan,
  recordEditingRender,
  type AveStore,
} from "@ave/sqlite";

export interface FrozenEditingContext {
  baseVersion: number;
  scope: EditingScope;
  conversationId: string;
  document: EditingDocument | null;
  revision: string;
  baseAssetManifestHash: string;
  assets: { assetId: string; contentHash: string }[];
}

export function freezeEditingContext(
  store: AveStore,
  input: StartPlanningRunInput,
  principal: EditorPrincipal,
): FrozenEditingContext | undefined {
  if (!input.editing) return undefined;
  if (!input.conversationId)
    editorFailure("INVALID_ARGUMENT", "请指定本次剪辑请求所属的聊天");
  const {
    projectId,
    editing: { baseVersion, scope },
  } = input;
  const { current } = store.projects.editing.state(projectId, principal);
  if ((current?.version ?? 0) !== baseVersion)
    editorFailure(
      "REVISION_CONFLICT",
      "工程版本已变化，请刷新后重新选择剪辑范围",
    );
  if (current) assertEditingScope(current.document, scope);
  else if (scope.range || scope.clipIds.length)
    editorFailure("INVALID_ARGUMENT", "空工程没有可选择的节目时间范围");
  const project = store.projects.getProjectSnapshot(projectId, principal);
  return {
    baseVersion,
    scope,
    conversationId: input.conversationId,
    document: current?.document ?? null,
    revision: project.revision,
    baseAssetManifestHash: project.baseAssetManifestHash,
    assets: project.assets.map((asset) => ({
      assetId: asset.assetId,
      contentHash: asset.original.sha256,
    })),
  };
}

export function validateEditingProposal(
  draft: EditPlanDraftV1,
  frozen: FrozenEditingContext,
): void {
  if (
    draft.baseTimelineRevision !== frozen.revision ||
    draft.baseAssetManifestHash !== frozen.baseAssetManifestHash
  )
    editorFailure("REVISION_CONFLICT", "方案未引用发起请求时的素材版本");
  if (draft.generationRequests.length || draft.externalDestinations.length)
    editorFailure(
      "CAPABILITY_UNAVAILABLE",
      "共享工程暂无法往返生成式效果与外部目的地",
    );
  if (frozen.document) {
    const proposed = planToEditingDocument(
      draft,
      frozen.document.sequenceId,
      frozen.document,
    );
    assertEditingCandidate(frozen.document, proposed, frozen.scope);
  }
}

export function submitEditingProposal(
  store: AveStore,
  draft: EditPlanDraftV1,
  runId: string,
  toolCallId: string,
  principal: EditorPrincipal,
  frozen?: FrozenEditingContext,
) {
  const submit = () => {
    if (frozen) validateEditingProposal(draft, frozen);
    const requestId = sha256Json([
      "video-planner",
      draft.projectId,
      principal.principalId,
      runId,
      toolCallId,
    ]);
    const { plan } = store.plans.createPlan({
      draft,
      principal,
      runId,
      toolCallId,
      requestId,
      ...(frozen
        ? { editingRequest: requestId, conversationId: frozen.conversationId }
        : {}),
    });
    if (frozen) {
      const { baseVersion, scope, conversationId } = frozen;
      const state = store.projects.editing.acceptPlan(
        {
          projectId: draft.projectId,
          requestId: sha256Json(["accept-edit", plan.planId]),
          baseVersion,
          scope,
          conversationId,
          planId: plan.planId,
          runId,
        },
        principal,
      );
      const candidate = state.candidates.find(
        (item) => item.planId === plan.planId && item.runId === runId,
      );
      const version = candidate
        ? candidate.baseVersion
        : state.current?.version;
      if (version === undefined)
        editorFailure("NEEDS_RECONCILIATION", "找不到方案所归属的工程版本");
      if (
        !editingRenderForPlan(store.coordinator, draft.projectId, plan.planId)
      ) {
        recordEditingRender(store.coordinator, draft.projectId, {
          purpose: "preview",
          requestId,
          version,
          planId: plan.planId,
          ...(candidate ? { candidateId: candidate.candidateId } : {}),
        });
      }
    }
    return {
      planId: plan.planId,
      planHash: plan.planHash,
      status: plan.status,
    };
  };
  return frozen ? store.coordinator.runInTransaction(submit) : submit();
}
