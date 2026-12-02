import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import type { ContentAddressedStore } from "@ave/cas";
import { assetTiming } from "./asset-timing.js";
import {
  AcceptedEditPlanSchema,
  EditingHistorySchema,
  EditingVersionSchema,
  editorFailure,
  type ChangeEditingSequenceInput,
  type EditingCandidate,
  type EditingDocument,
  type EditingHistory,
  type BlobRef,
  type Rational,
  type SourceAsset,
  type EditingScope,
  type EditingState,
  type EditingVersion,
  type EditingVersionSummary,
  type EditorPrincipal,
} from "@ave/contracts";
import {
  applyEditingPatches,
  assertEditingCandidate,
  editingToPlan,
  planToEditingDocument,
  rationalAdd,
  rationalCompare,
  rationalSub,
  sha256Json,
  validateEditPlanSemantics,
} from "@ave/domain";
import type { TransactionCoordinator } from "./coordinator.js";
import { listEditingRenders } from "./editing-renders.js";
import type { DeviceGrantRepository } from "./repositories/device-grant-repository.js";
import type { ProjectAssetRevisionRepository } from "./repositories/project-asset-repository.js";

type Head = { version: number; cursor: number };
type CandidateRow = { status: EditingCandidate["status"]; payload: string };
type AgentPlanInput = {
  projectId: string;
  requestId: string;
  baseVersion: number;
  planId: string;
  runId: string;
  conversationId: string;
  scope: EditingScope;
};

function readCandidate(row: CandidateRow): EditingCandidate {
  return { ...JSON.parse(row.payload), status: row.status };
}

/** Part of the project repository. All edits, candidates and receipts share its transaction. */
export class ProjectEditingSequence {
  private readonly timingCache = new Map<
    string,
    ReturnType<typeof assetTiming>
  >();
  constructor(
    private readonly tx: TransactionCoordinator,
    private readonly grants: DeviceGrantRepository,
    private readonly projects: ProjectAssetRevisionRepository,
  ) {}

  private head(projectId: string): Head {
    return (
      (this.tx.db
        .prepare(
          "SELECT version, cursor FROM editing_heads WHERE project_id = ?",
        )
        .get(projectId) as Head | undefined) ?? { version: 0, cursor: 0 }
    );
  }

  version(
    projectId: string,
    version: number,
    principal: EditorPrincipal,
  ): EditingVersion {
    this.grants.authorizeProject(projectId, principal, "viewer");
    const row = this.tx.db
      .prepare(
        "SELECT metadata, document FROM editing_versions WHERE project_id = ? AND version = ?",
      )
      .get(projectId, version) as
      { metadata: string; document: string } | undefined;
    if (!row) editorFailure("NOT_FOUND", `找不到工程版本 v${version}`);
    return EditingVersionSchema.parse({
      ...JSON.parse(row.metadata),
      document: JSON.parse(row.document),
    });
  }

  candidate(
    projectId: string,
    candidateId: string,
    principal: EditorPrincipal,
  ): EditingCandidate {
    this.grants.authorizeProject(projectId, principal, "viewer");
    const row = this.tx.db
      .prepare(
        "SELECT status, payload FROM editing_candidates WHERE project_id = ? AND candidate_id = ?",
      )
      .get(projectId, candidateId) as CandidateRow | undefined;
    if (!row) editorFailure("NOT_FOUND", "找不到这个候选方案");
    return readCandidate(row);
  }

  state(
    projectId: string,
    principal: EditorPrincipal,
    conversationId?: string,
  ): EditingState {
    this.grants.authorizeProject(projectId, principal, "viewer");
    const head = this.head(projectId);
    const rows = conversationId
      ? (this.tx.db
          .prepare(
            "SELECT status, payload FROM editing_candidates WHERE project_id = ? AND conversation_id = ? ORDER BY rowid DESC LIMIT 50",
          )
          .all(projectId, conversationId) as CandidateRow[])
      : [];
    return {
      current: head.version
        ? this.version(projectId, head.version, principal)
        : null,
      candidates: rows.map(readCandidate),
      canUndo: head.cursor > 1,
      canRedo: Boolean(this.pathVersion(projectId, head.cursor + 1)),
      renders: listEditingRenders(this.tx, projectId),
    };
  }

  history(
    projectId: string,
    principal: EditorPrincipal,
    beforeVersion?: number,
    limit = 30,
  ): EditingHistory {
    this.grants.authorizeProject(projectId, principal, "viewer");
    const rows = this.tx.rows(
      "SELECT metadata FROM editing_versions WHERE project_id = ? AND version < ? ORDER BY version DESC LIMIT ?",
      projectId,
      beforeVersion ?? Number.MAX_SAFE_INTEGER,
      limit + 1,
    );
    const versions = rows
      .slice(0, limit)
      .map((row) => JSON.parse(row) as EditingVersionSummary);
    return EditingHistorySchema.parse({
      versions,
      ...(rows.length > limit && {
        nextBeforeVersion: versions.at(-1)!.version,
      }),
    });
  }

  private pathVersion(projectId: string, position: number): number | undefined {
    const row = this.tx.db
      .prepare(
        "SELECT version FROM editing_undo_path WHERE project_id = ? AND position = ?",
      )
      .get(projectId, position) as { version: number } | undefined;
    return row?.version;
  }

  private plan(projectId: string, planId: string) {
    const raw = this.tx.rows(
      "SELECT document FROM plans WHERE project_id = ? AND plan_id = ?",
      projectId,
      planId,
    )[0];
    if (!raw) editorFailure("NOT_FOUND", "所选方案不属于当前项目");
    return AcceptedEditPlanSchema.parse(JSON.parse(raw));
  }

  private timing(asset: SourceAsset, cas: ContentAddressedStore) {
    const key = asset.presentationIndex.sha256 + ":" + asset.probe.sha256;
    const cached = this.timingCache.get(key);
    if (cached) return cached;
    function read(ref: BlobRef) {
      const file = cas.pathFor(ref);
      if (!statSync(file, { throwIfNoEntry: false })?.isFile())
        editorFailure(
          "ASSET_NOT_FOUND",
          `素材「${asset.displayName}」缺少探测数据或帧索引`,
        );
      const bytes = readFileSync(file);
      if (createHash("sha256").update(bytes).digest("hex") !== ref.sha256)
        editorFailure(
          "ARTIFACT_HASH_MISMATCH",
          `素材「${asset.displayName}」探测数据校验失败`,
        );
      return JSON.parse(bytes.toString("utf8"));
    }
    const result = assetTiming(asset, read(asset.probe), () =>
      read(asset.presentationIndex),
    );
    if (this.timingCache.size >= 128)
      this.timingCache.delete(this.timingCache.keys().next().value!);
    this.timingCache.set(key, result);
    return result;
  }

  private assertDocument(projectId: string, doc: EditingDocument): void {
    if (doc.draft.projectId !== projectId)
      editorFailure("INVALID_ARGUMENT", "工程的项目身份不匹配");
    if (doc.draft.generationRequests.length)
      editorFailure(
        "CAPABILITY_UNAVAILABLE",
        "此方案含有需要单独审批的生成效果，请保留原方案",
      );
    const row = this.grants.requireProjectRow(projectId);
    const plan = editingToPlan(doc, {
      revision: row.revision,
      manifestHash: row.asset_manifest_hash,
    });
    const assets = this.projects.listAssetsMap(projectId);
    validateEditPlanSemantics(plan, assets, (hash, stream) =>
      this.projects.hasConstantRate(hash, stream),
    );
    const cas = this.tx.getCas();
    if (!cas) return;
    const operations = [
      ...plan.trimOperations,
      ...plan.audioOperations,
      ...plan.transformOperations,
    ];
    for (const assetId of new Set(operations.map((op) => op.source.assetId))) {
      const asset = assets.get(assetId)!;
      const file = statSync(cas.pathFor(asset.original), {
        throwIfNoEntry: false,
      });
      if (!file?.isFile() || BigInt(file.size) !== BigInt(asset.original.bytes))
        editorFailure(
          "ASSET_NOT_FOUND",
          `素材「${asset.displayName}」的原文件缺失或大小已改变`,
        );
      const timing = this.timing(asset, cas);
      for (const op of operations.filter(
        (op) => op.source.assetId === assetId,
      )) {
        const stream = timing.streams.find(
          (s) => s.streamUid === op.source.streamUid,
        )!;
        if (asset.streams.find((s) => s.streamUid === stream.streamUid)?.still)
          continue;
        const ticks = (n: bigint): Rational => ({
          num: (n * BigInt(stream.timeBase.num)).toString(),
          den: stream.timeBase.den,
        });
        if (stream.durationTicks === undefined)
          editorFailure(
            "CAPABILITY_UNAVAILABLE",
            `素材「${asset.displayName}」缺少可核验的流时长`,
          );
        const start = rationalSub(
          ticks(BigInt(stream.startPts ?? "0")),
          timing.inputStartTime ?? { num: "0", den: "1" },
        );
        const end = rationalAdd(start, ticks(BigInt(stream.durationTicks)));
        const requestedEnd = rationalAdd(
          op.sourceRange.start,
          op.sourceRange.duration,
        );
        if (
          rationalCompare(op.sourceRange.start, start) < 0 ||
          rationalCompare(requestedEnd, end) > 0
        )
          editorFailure(
            "RANGE_NOT_SATISFIABLE",
            `片段「${op.clipId}」的源区间超出素材「${asset.displayName}」`,
          );
      }
    }
  }

  private append(
    projectId: string,
    head: Head,
    document: EditingDocument,
    kind: EditingVersion["kind"],
    source: EditingVersion["source"],
    summary: string,
    principal: EditorPrincipal,
    movedCursor?: number,
  ): number {
    this.assertDocument(projectId, document);
    const version = head.version + 1;
    const metadata: EditingVersionSummary = {
      projectId,
      version,
      parentVersion: head.version,
      kind,
      source,
      author: principal.principalId,
      createdAt: this.tx.now(),
      summary,
    };
    const cursor = movedCursor ?? head.cursor + 1;
    const db = this.tx.db;
    db.prepare(
      "INSERT INTO editing_versions(project_id,version,metadata,document) VALUES(?,?,?,?)",
    ).run(
      projectId,
      version,
      JSON.stringify(metadata),
      JSON.stringify(document),
    );
    if (movedCursor === undefined) {
      db.prepare(
        "DELETE FROM editing_undo_path WHERE project_id = ? AND position > ?",
      ).run(projectId, head.cursor);
      db.prepare(
        "INSERT INTO editing_undo_path(project_id,position,version) VALUES(?,?,?)",
      ).run(projectId, cursor, version);
    }
    db.prepare(
      `INSERT INTO editing_heads(project_id,version,cursor) VALUES(?,?,?)
      ON CONFLICT(project_id) DO UPDATE SET version=excluded.version,cursor=excluded.cursor`,
    ).run(projectId, version, cursor);
    db.prepare(
      "UPDATE editing_candidates SET status='stale' WHERE project_id = ? AND status='pending'",
    ).run(projectId);
    this.tx.emit(projectId, "editing.saved", {
      version,
      parentVersion: head.version,
      kind,
      ...source,
    });
    return version;
  }

  change(
    input: ChangeEditingSequenceInput,
    principal: EditorPrincipal,
  ): EditingState {
    const { projectId, requestId, conversationId } = input;
    this.grants.authorizeProject(projectId, principal, "operator");
    if (conversationId)
      this.projects.requireConversation(projectId, conversationId, principal);
    return this.tx.mutate({
      projectId,
      requestId,
      payload: {
        action: "editing.change",
        input,
        actor: principal.principalId,
      },
      execute: () => {
        const head = this.head(projectId);
        if (input.action === "discard") {
          const candidate = this.forConversation(
            projectId,
            input.candidateId,
            input.conversationId,
            principal,
          );
          if (candidate.status === "applied")
            editorFailure("WORKFLOW_STATE", "这个候选已经应用");
          if (candidate.status !== "discarded")
            this.markCandidate(candidate, "discarded");
          return this.state(projectId, principal, conversationId);
        }
        if (head.version !== input.baseVersion)
          editorFailure(
            "REVISION_CONFLICT",
            `当前工程为 v${head.version}，提交基于 v${input.baseVersion}`,
          );
        const source = conversationId ? { conversationId } : {};
        if (input.action === "initialize") {
          if (head.version)
            editorFailure("REVISION_CONFLICT", "项目已建立剪辑工程");
          const plan = input.planId
            ? this.plan(projectId, input.planId)
            : undefined;
          const supplied = input.document;
          if (
            supplied &&
            (supplied.protectedClips.length ||
              supplied.lockedTrackIds.length ||
              supplied.manualClipIds.length ||
              supplied.splitSources.length)
          )
            editorFailure(
              "CAPABILITY_UNAVAILABLE",
              "导入草稿包含无法验证的版本或保护来源，请保留原草稿",
            );
          const document = planToEditingDocument(
            plan ?? supplied!.draft,
            `seq-${projectId}`.slice(0, 128),
          );
          const ownership =
            plan && this.planConversation(projectId, plan.runId);
          if (ownership && conversationId && conversationId !== ownership)
            editorFailure("INVALID_ARGUMENT", "所选方案属于其他聊天");
          this.append(
            projectId,
            head,
            document,
            plan ? "initial" : "manual",
            plan
              ? {
                  planId: plan.planId,
                  runId: plan.runId,
                  ...(ownership && { conversationId: ownership }),
                }
              : source,
            `建立工程，${document.draft.trimOperations.length} 个片段`,
            principal,
          );
        } else {
          if (!head.version)
            editorFailure("WORKFLOW_STATE", "请先建立剪辑工程");
          const current = this.version(
            projectId,
            head.version,
            principal,
          ).document;
          if (input.action === "edit") {
            const document = applyEditingPatches(current, input.changes);
            if (sha256Json(document) !== sha256Json(current)) {
              const labels = [
                ...new Set(input.changes.map((op) => EDIT_LABELS[op.kind])),
              ];
              this.append(
                projectId,
                head,
                document,
                "manual",
                source,
                labels.join("、"),
                principal,
              );
            }
          } else if (input.action === "apply") {
            const candidate = this.forConversation(
              projectId,
              input.candidateId,
              input.conversationId,
              principal,
            );
            if (
              candidate.baseVersion !== head.version ||
              candidate.status === "stale"
            )
              editorFailure(
                "REVISION_CONFLICT",
                "候选基于旧版本，请基于最新版本重新调整",
              );
            if (candidate.status !== "pending")
              editorFailure("WORKFLOW_STATE", "候选已经处理");
            const diffs = assertEditingCandidate(
              current,
              candidate.document,
              candidate.scope,
            );
            this.markCandidate(candidate, "applied");
            this.append(
              projectId,
              head,
              candidate.document,
              "candidate",
              {
                candidateId: candidate.candidateId,
                planId: candidate.planId,
                runId: candidate.runId,
                conversationId: candidate.conversationId,
              },
              `应用候选，${diffs.length} 处修改`,
              principal,
            );
          } else {
            const cursor =
              input.action === "undo" ? head.cursor - 1 : head.cursor + 1;
            const target =
              input.action === "restore"
                ? input.version
                : this.pathVersion(projectId, cursor);
            if (!target)
              editorFailure(
                "WORKFLOW_STATE",
                input.action === "undo" ? "已到最早版本" : "没有可重做的操作",
              );
            const previous = this.version(projectId, target, principal);
            this.append(
              projectId,
              head,
              previous.document,
              input.action,
              { ...source, restoredVersion: target },
              `${input.action === "restore" ? "恢复" : input.action === "undo" ? "撤销至" : "重做至"} v${target}`,
              principal,
              input.action === "restore" ? undefined : cursor,
            );
          }
        }
        return this.state(projectId, principal, conversationId);
      },
    });
  }

  private planConversation(
    projectId: string,
    runId: string,
  ): string | undefined {
    return this.tx.rows(
      `SELECT json_extract(document,'$.payload.conversationId') FROM events WHERE project_id=?
      AND json_extract(document,'$.runId')=? AND json_extract(document,'$.payload.conversationId') IS NOT NULL
      ORDER BY CAST(seq AS INTEGER) LIMIT 1`,
      projectId,
      runId,
    )[0];
  }

  private forConversation(
    projectId: string,
    id: string,
    conversationId: string,
    principal: EditorPrincipal,
  ): EditingCandidate {
    const candidate = this.candidate(projectId, id, principal);
    if (candidate.conversationId !== conversationId)
      editorFailure("NOT_FOUND", "该候选不属于当前聊天");
    return candidate;
  }

  private markCandidate(
    candidate: EditingCandidate,
    status: "applied" | "discarded",
  ): void {
    this.tx.db
      .prepare(
        "UPDATE editing_candidates SET status=? WHERE project_id=? AND candidate_id=?",
      )
      .run(status, candidate.projectId, candidate.candidateId);
    this.tx.emit(candidate.projectId, "editing.candidate", {
      candidateId: candidate.candidateId,
      conversationId: candidate.conversationId,
      status,
    });
  }

  /** Only the daemon may turn the output of a frozen planning run into a candidate. */
  acceptPlan(input: AgentPlanInput, principal: EditorPrincipal): EditingState {
    const {
      projectId,
      requestId,
      baseVersion,
      planId,
      runId,
      conversationId,
      scope,
    } = input;
    this.projects.requireConversation(projectId, conversationId, principal);
    return this.tx.mutate({
      projectId,
      requestId,
      payload: {
        action: "editing.acceptPlan",
        input,
        actor: principal.principalId,
      },
      execute: () => {
        const head = this.head(projectId);
        const plan = this.plan(projectId, planId);
        const ownership = this.planConversation(projectId, runId);
        if (plan.runId !== runId || (ownership && ownership !== conversationId))
          editorFailure("INVALID_ARGUMENT", "方案来源与规划请求不匹配");
        const base = baseVersion
          ? this.version(projectId, baseVersion, principal).document
          : undefined;
        const document = planToEditingDocument(
          plan,
          base?.sequenceId ?? `seq-${projectId}`.slice(0, 128),
          base,
        );
        if (!base && (scope.range || scope.clipIds.length))
          editorFailure("INVALID_ARGUMENT", "初稿尚无可编辑选区");
        const differences = base
          ? assertEditingCandidate(base, document, scope)
          : [];
        if (!head.version && !baseVersion) {
          this.append(
            projectId,
            head,
            document,
            "initial",
            { planId, runId, conversationId },
            `Agent 初稿，${document.draft.trimOperations.length} 个片段`,
            principal,
          );
        } else {
          this.assertDocument(projectId, document);
          const candidateId = sha256Json([
            projectId,
            conversationId,
            runId,
            planId,
          ]);
          const candidate: EditingCandidate = {
            projectId,
            candidateId,
            baseVersion,
            planId,
            runId,
            conversationId,
            scope,
            document,
            differences,
            createdAt: this.tx.now(),
            status: head.version === baseVersion ? "pending" : "stale",
          };
          this.tx.db
            .prepare(
              `INSERT INTO editing_candidates(project_id,candidate_id,conversation_id,plan_id,base_version,status,payload)
          VALUES(?,?,?,?,?,?,?)`,
            )
            .run(
              projectId,
              candidateId,
              conversationId,
              planId,
              baseVersion,
              candidate.status,
              JSON.stringify(candidate),
            );
          this.tx.emit(
            projectId,
            "editing.candidate",
            {
              candidateId,
              baseVersion,
              planId,
              conversationId,
              status: candidate.status,
            },
            { runId },
          );
        }
        return this.state(projectId, principal, conversationId);
      },
    });
  }
}

const EDIT_LABELS = {
  insert: "添加片段",
  remove: "移除片段",
  trim: "调整剪辑点",
  split: "分割片段",
  move: "重排片段",
  audio: "修改音量",
  subtitle: "修改字幕",
  removeSubtitle: "移除字幕",
  transition: "修改转场",
  removeTransition: "移除转场",
  protect: "修改片段保护",
  lockTrack: "修改轨道锁定",
};
