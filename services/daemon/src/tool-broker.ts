import { VideoToolCallSchema, editorFailure, type EditorPrincipal, type EditPlanDraftV1, type SourceAsset, type VideoObservationRequest } from "@ave/contracts";
import { sha256Json } from "@ave/domain";
import type { AveStore } from "@ave/sqlite";
import type { DaemonQueries } from "./store-queries.js";

import { submitEditingProposal, validateEditingProposal, type FrozenEditingContext } from "./editing-planning.js";

export interface PlannerScope {
  editing?: FrozenEditingContext;
  projectId: string;
  runId: string;
  principal: EditorPrincipal;
  observe?: (asset: SourceAsset, observation: VideoObservationRequest) => Promise<{
    manifest: { frames: unknown[] }; image?: Buffer;
  }>;
  checkObservationGrant?: () => number;
}

export class AveToolBroker {
  private readonly issuedSheets = new Map<string, number>();
  constructor(
    private readonly store: AveStore,
    private readonly queries: DaemonQueries,
    private readonly scope: PlannerScope,
  ) {}

  consumeObservations(ids: string[]): void {
    const limit = this.scope.checkObservationGrant?.();
    for (const id of ids) {
      const count = this.issuedSheets.get(id);
      this.issuedSheets.delete(id);
      if (count === undefined || limit === undefined || count > limit)
        editorFailure("PERMISSION_DENIED", "预览帧许可已失效，请重新观察");
    }
  }

  get editing(): FrozenEditingContext | undefined {
    return this.scope.editing;
  }

  updateEditing(context: FrozenEditingContext): void {
    this.issuedSheets.clear();
    this.scope.editing = context;
  }

  private assertCurrentEditingVersion(): void {
    if (!this.editing) return;
    const { current } = this.store.projects.editing.state(this.scope.projectId, this.scope.principal);
    if ((current?.version ?? 0) !== this.editing.baseVersion) {
      editorFailure("REVISION_CONFLICT", "时间线在规划期间已更新，请在当前版本确认选区后继续。");
    }
  }

  submitPlan(message: unknown) {
    const parsed = VideoToolCallSchema.safeParse(message);
    if (!parsed.success || parsed.data.tool !== "submit_edit_plan")
      editorFailure("INVALID_ARGUMENT", "Invalid planner submission");
    const call = parsed.data;
    if (call.args.projectId !== this.scope.projectId)
      editorFailure("PERMISSION_DENIED", "The planner is bound to another project");
    return this.submitDraft(call.args, call.toolCallId);
  }

  private submitDraft(draft: EditPlanDraftV1, toolCallId: string) {
    this.assertCurrentEditingVersion();
    return submitEditingProposal(this.store, draft, this.scope.runId, toolCallId, this.scope.principal, this.editing);
  }

  async invoke(message: unknown): Promise<unknown> {
    const parsed = VideoToolCallSchema.safeParse(message);
    if (!parsed.success) editorFailure("INVALID_ARGUMENT", "Invalid planner tool request");
    const call = parsed.data;
    const { projectId, runId, principal } = this.scope;
    if ("projectId" in call.args && call.args.projectId !== projectId) {
      editorFailure("PERMISSION_DENIED", "The planner is bound to another project");
    }

    switch (call.tool) {
      case "get_project_snapshot": {
        const p = this.store.projects.getProjectSnapshot(projectId, principal);
        const analysisState = new Map<string, string>();
        for (const j of [...p.jobs].sort((a, b) => (a.jobId < b.jobId ? 1 : -1))) {
          if (j.analysisAssetId && !analysisState.has(j.analysisAssetId)) {
            analysisState.set(j.analysisAssetId, j.state);
          }
        }
        const workflows = this.store.objectEdits.listObjectEdits(projectId, undefined, principal);
        return {
          projectId,
          ...(this.scope.editing ? { editing: this.scope.editing } : {}),
          revision: this.scope.editing?.revision ?? p.revision,
          baseAssetManifestHash: this.scope.editing?.baseAssetManifestHash ?? p.baseAssetManifestHash,
          assetCount: p.assets.length,
          assets: p.assets.slice(0, 64).map((a) => ({
            assetId: a.assetId,
            contentHash: a.original.sha256,
            analysisState: analysisState.get(a.assetId) ?? null,
          })),
          hasMoreAssets: p.assets.length > 64,
          planCount: p.plans.length,
          plans: p.plans.slice(0, 32).map((plan) => ({
            planId: plan.planId,
            revision: plan.revision,
            planHash: plan.planHash,
            intent: plan.intent.slice(0, 200),
          })),
          hasMorePlans: p.plans.length > 32,
          approvalCount: p.approvals.length,
          pendingApprovalCount: p.approvals.filter((a) => a.status === "pending").length,
          objectEditCount: workflows.length,
          objectEdits: workflows.slice(0, 8).map((o) => ({
            workflowId: o.workflowId,
            assetId: o.assetId,
            state: o.state,
            candidateCount: o.candidates.length,
            removalCount: o.decisions.filter((d) => d.decision === "remove").length,
            workflowRevision: o.workflowRevision,
          })),
          jobCount: p.jobs.length,
          jobs: p.jobs.slice(0, 64).map((j) => ({
            jobId: j.jobId,
            kind: j.kind,
            state: j.state,
            revision: j.revision,
            analysisAssetId: j.analysisAssetId ?? null,
          })),
          hasMoreJobs: p.jobs.length > 64,
        };
      }
      case "get_asset_metadata":
        return this.store.projects.plannerAssetMetadata(
          projectId,
          call.args.assetId,
          call.args.contentHash,
          principal,
        );
      case "list_artifacts":
        return this.store.jobs.listArtifacts(projectId, call.args.jobId, principal);
      case "get_object_edits":
        return {
          workflows: this.store.objectEdits.listObjectEdits(
            projectId,
            call.args.assetId,
            principal,
          ),
        };
      case "get_job_status": {
        const job = this.store.jobs.getJob(projectId, call.args.jobId, principal);
        return {
          jobId: job.jobId,
          kind: job.kind,
          state: job.state,
          revision: job.revision,
          progress: job.progress,
          artifacts: job.artifacts.map((a) => ({
            kind: a.kind,
            artifactId: a.artifactId,
            revision: a.revision,
            sha256: a.blob.sha256,
          })),
        };
      }
      case "get_qa_report": {
        const job = this.store.jobs.getJob(projectId, call.args.jobId, principal);
        const qa = job.artifacts.find((a) => a.kind === "qa");
        if (!qa) editorFailure("ASSET_NOT_FOUND", "The job has no QA artifact yet");
        return {
          jobId: job.jobId,
          kind: job.kind,
          state: job.state,
          revision: job.revision,
          qaArtifactId: qa.artifactId,
          qaSha256: qa.blob.sha256,
        };
      }
      case "get_contact_sheet": {
        const asset = this.store.projects
          .getProjectSnapshot(projectId, principal)
          .assets.find((a) => a.assetId === call.args.assetId);
        if (!asset || asset.original.sha256 !== call.args.contentHash) {
          editorFailure("ASSET_NOT_FOUND", "Asset identity is not in the bound project");
        }
        if (call.args.observation) {
          if (!this.scope.observe) editorFailure("CAPABILITY_UNAVAILABLE", "未配置视频观察服务");
          const checkGrant = this.scope.checkObservationGrant;
          if (!checkGrant) editorFailure("PERMISSION_DENIED", "此模型没有读取画面的许可");
          const editingAtDecode = this.editing;
          const limit = checkGrant();
          const observation = { ...call.args.observation, maxFrames: Math.min(limit, call.args.observation.maxFrames ?? limit) };
          const { manifest, image } = await this.scope.observe(asset, observation);
          if (editingAtDecode !== this.editing)
            editorFailure("REVISION_CONFLICT", "取帧期间选区已更新，请重新观察。");
          if (!image) return { ...manifest, delivery: "manifest_only" };
          if (manifest.frames.length > checkGrant())
            editorFailure("PERMISSION_DENIED", "取帧期间模型许可发生变化");
          this.issuedSheets.set(call.toolCallId, manifest.frames.length);
          return { manifest, image: { mediaType: "image/jpeg", data: image.toString("base64") } };
        }
        return {
          assetId: asset.assetId,
          contentHash: asset.original.sha256,
          presentationIndexSha256: asset.presentationIndex.sha256,
          streams: asset.streams.map((s) => ({
            streamUid: s.streamUid,
            kind: s.kind,
            codec: s.codec,
            width: s.width,
            height: s.height,
            averageRate: s.averageRate,
          })),
          note: "Metadata only. To view frames, call get_contact_sheet with observation and a video streamUid.",
        };
      }
      case "get_analysis":
        return this.store.jobs.analysisSummary(
          projectId,
          call.args.assetId,
          principal,
          call.args.contentHash,
        );
      case "get_scene_cuts":
        return this.queries.sceneCuts(projectId, call.args.assetId, principal);
      case "get_waveform":
        return this.queries.waveform(projectId, call.args.assetId, principal);
      case "diff_plans": {
        if (call.args.draft.projectId !== projectId) {
          editorFailure("PERMISSION_DENIED", "The draft belongs to another project");
        }
        const plan = this.store.projects
          .getProjectSnapshot(projectId, principal)
          .plans.find((p) => p.planId === call.args.planId);
        if (!plan) editorFailure("ASSET_NOT_FOUND", "No such plan in the bound project");
        const draft = call.args.draft;
        const kinds = [
          "trimOperations",
          "transformOperations",
          "audioOperations",
          "audioTrackOperations",
          "transitionOperations",
          "subtitleOperations",
        ] as const;
        const result: Record<string, unknown> = {
          planId: plan.planId,
          planHash: plan.planHash,
          intentChanged: draft.intent !== plan.intent,
        };
        for (const kind of kinds) {
          // `audioTrackOperations` is optional in the contract, so a plan written
          // before track audio existed has no array to walk.
          const beforeList = (plan[kind] ?? []) as Array<Record<string, unknown>>;
          const afterList = (draft[kind] ?? []) as Array<Record<string, unknown>>;
          const before = new Map(beforeList.map((o) => [o.opId as string, o]));
          const after = new Map(afterList.map((o) => [o.opId as string, o]));
          const added: string[] = [];
          const removed: string[] = [];
          const changed: Array<{ opId: string; fields: string[] }> = [];
          for (const [opId, op] of after) {
            const old = before.get(opId);
            if (!old) {
              added.push(opId);
              continue;
            }
            const fields: string[] = [];
            for (const k of new Set([...Object.keys(old), ...Object.keys(op)])) {
              if (JSON.stringify(old[k]) !== JSON.stringify(op[k])) fields.push(k);
            }
            if (fields.length) changed.push({ opId, fields: fields.slice(0, 12) });
          }
          for (const opId of before.keys()) if (!after.has(opId)) removed.push(opId);
          result[kind] = {
            added: added.slice(0, 64),
            removed: removed.slice(0, 64),
            changed: changed.slice(0, 64),
          };
        }
        return result;
      }
      case "get_qa_summary":
        return this.queries.qaSummary(projectId, call.args.jobId, principal);
      case "get_planning_run": {
        const lifecycle = this.store.jobs.runLifecycle(projectId, principal);
        const current = lifecycle.find((r) => r.runId === runId);
        const { events } = this.store.jobs.getEvents(projectId, "0", principal);
        const mine = events.filter((e) => e.runId === runId);
        return {
          projectId,
          runId,
          state: current?.state ?? "unknown",
          eventCount: mine.length,
          recentEvents: mine.slice(-16).map((e) => ({
            seq: e.seq,
            type: e.type,
            payload:
              typeof e.payload === "object" && e.payload !== null
                ? JSON.stringify(e.payload).slice(0, 500)
                : String(e.payload).slice(0, 500),
          })),
          note: "Read-only view of this planning run's persisted daemon events.",
        };
      }
      case "get_plan":
        return this.store.plans.getPlan(projectId, call.args.planId, principal);
      case "validate_edit_plan":
        this.assertCurrentEditingVersion();
        if (this.scope.editing) validateEditingProposal(call.args, this.scope.editing);
        this.store.plans.validateProposal(call.args, principal);
        return { valid: true };
      case "estimate_timeline":
        return this.store.plans.estimateTimeline(
          {
            requestId: sha256Json([projectId, runId, call.toolCallId, "estimate"]),
            ...("planId" in call.args
              ? { projectId, planId: call.args.planId }
              : { draft: call.args }),
          },
          principal,
        );
      case "submit_edit_plan":
        return this.submitDraft(call.args, call.toolCallId);
    }
  }
}
