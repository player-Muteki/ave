import {
  editorFailure,
  type EditorPrincipal,
  type EditingRender,
  type RenderEditingVersionInput,
} from "@ave/contracts";
import { editingToPlan, sha256Json } from "@ave/domain";
import {
  candidateRenderBindings,
  versionRenderBindings,
  recordEditingRender,
  type AveStore,
} from "@ave/sqlite";
import type { AveJobSupervisor } from "./job-supervisor.js";

/** Bind an immutable source to its own purpose-granted render chain. */
export function renderEditingVersion(
  store: AveStore,
  jobs: AveJobSupervisor,
  input: RenderEditingVersionInput,
  principal: EditorPrincipal,
  notify: (projectId: string) => void,
): EditingRender {
  const { projectId, requestId, purpose, version, candidateId, range } = input;
  store.devices.authorizeProject(projectId, principal, "operator");
  const render = store.coordinator.mutate({
    projectId,
    requestId,
    payload: { method: "render_editing_version", input, actor: principal.principalId },
    execute: () => {
      store.devices.authorizeProject(projectId, principal, "operator");
      if (purpose === "export" && (candidateId || range))
        editorFailure("INVALID_ARGUMENT", "请先应用候选，然后导出选定的完整版本");
      const editing = store.projects.editing;
      const candidate = candidateId ? editing.candidate(projectId, candidateId, principal) : undefined;
      if (candidate && candidate.baseVersion !== version)
        editorFailure("REVISION_CONFLICT", "候选与请求的基础版本不一致");
      const document = candidate?.document ?? editing.version(projectId, version, principal).document;
      const snapshot = store.projects.getProjectSnapshot(projectId, principal);
      if (purpose === "export" && editing.state(projectId, principal).current?.version !== version)
        editorFailure("REVISION_CONFLICT", "当前工程已变化，请确认导出的版本");
      const bindings = candidateId
        ? candidateRenderBindings(store.coordinator, projectId, [candidateId])
        : versionRenderBindings(store.coordinator, projectId, version);
      const previous = bindings.findLast(
        (item) =>
          item.purpose === purpose &&
          item.version === version &&
          item.candidateId === candidateId &&
          sha256Json(item.range ?? null) === sha256Json(range ?? null),
      );
      if (previous) {
        if (purpose === "preview" && previous.previewJobId) {
          const job = store.jobs.getJob(projectId, previous.previewJobId, principal);
          if (job.state === "awaiting_review" && job.artifacts.some((a) => a.kind === "candidate"))
            return previous;
        }
        const related = snapshot.jobs.filter((job) => job.planId === previous.planId);
        const plan = snapshot.plans.find((item) => item.planId === previous.planId);
        const hasFailedApproval = snapshot.planningRuns?.some(
          (run) => run.runId === plan?.runId && run.executionError,
        );
        const awaitingStart =
          plan &&
          snapshot.approvals.some(
            (approval) =>
              approval.subjectId === plan.planId &&
              approval.status === "pending" &&
              Date.parse(approval.expiresAt) > Date.now(),
          );
        if (
          (related.length || awaitingStart) &&
          !hasFailedApproval &&
          plan?.revision === snapshot.revision &&
          related.every((job) => !["failed", "cancelled", "interrupted"].includes(job.state))
        ) {
          const publication = related.find((job) => job.kind === "export" && job.saveError);
          if (publication)
            store.jobs.updateJob(projectId, publication.jobId, (job) => ({ ...job, saveError: undefined }));
          return previous;
        }
      }
      const draft = editingToPlan(document, {
        revision: snapshot.revision,
        manifestHash: snapshot.baseAssetManifestHash,
      });
      if (range) draft.outputRange = range;
      const renderId = sha256Json(["editing-render", projectId, requestId]);
      const { plan } = store.plans.createPlan({
        requestId: renderId,
        runId: renderId,
        toolCallId: "render",
        draft,
        principal,
        editingRequest: renderId,
        renderOnly: true,
      });
      return recordEditingRender(store.coordinator, projectId, {
        requestId,
        purpose,
        planId: plan.planId,
        version,
        ...(candidateId ? { candidateId } : {}),
        ...(range ? { range } : {}),
      });
    },
  });
  jobs.wake();
  notify(projectId);
  return render;
}
