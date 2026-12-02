import { constants } from "node:fs";
import {
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  realpath,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { sha256File, type ContentAddressedStore } from "@ave/cas";
import {
  describeEditorError,
  editorFailure,
  type EditorPrincipal,
  type JobSnapshot,
} from "@ave/contracts";
import { editingRenderForPlan, hasEditingRenders, type AveStore } from "@ave/sqlite";
import type { AveJobSupervisor } from "./job-supervisor.js";

const OWNER: EditorPrincipal = {
  principalId: "workspace-policy",
  role: "owner",
  projectIds: null,
};

/** A daemon policy executes admitted local edits; the planner never receives filesystem or approval tools. */
export class WorkspaceService {
  private timer?: ReturnType<typeof setInterval>;
  private pending?: Promise<void>;
  private readonly blocked = new Set<string>();
  constructor(
    private readonly home: string,
    private readonly store: AveStore,
    private readonly cas: ContentAddressedStore,
    private readonly jobs: AveJobSupervisor,
    private readonly notify: (projectId: string) => void,
  ) {}

  async prepareProject(
    projectId: string,
    principal: EditorPrincipal,
    selectedDirectory?: string,
  ): Promise<void> {
    this.store.devices.authorizeProject(projectId, principal, "owner");
    const config = this.store.projects.workspace(projectId);
    if (!selectedDirectory && !config?.automaticExecution) return;
    const directory =
      selectedDirectory ??
      config?.directory ??
      path.join(this.home, "workspaces", projectId);
    if (!path.isAbsolute(directory))
      editorFailure("INVALID_ARGUMENT", "请选择绝对路径的工作文件夹");
    if (directory === path.join(this.home, "workspaces", projectId))
      await mkdir(directory, { recursive: true });
    const canonical = await realpath(directory);
    if (!(await lstat(canonical)).isDirectory())
      editorFailure("INVALID_ARGUMENT", "工作目录不是文件夹");
    this.store.projects.bindWorkspace(projectId, canonical, principal);
    this.store.projects.setWorkspaceError(projectId, undefined);
    this.notify(projectId);
  }

  start(): void {
    this.timer = setInterval(() => this.wake(), 300);
    this.timer.unref();
    this.wake();
  }
  wake(): void {
    if (this.pending) return;
    this.pending = this.drain()
      .catch((error) =>
        console.error(
          "Workspace background error:",
          describeEditorError(error).sanitizedDetail,
        ),
      )
      .finally(() => {
        this.pending = undefined;
      });
  }
  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.pending;
  }

  private async drain(): Promise<void> {
    for (const { projectId } of this.store.projects.listProjects(OWNER)) {
      const config = this.store.projects.workspace(projectId);
      const automatic = Boolean(config?.automaticExecution && config.directory && !config.error);
      if (!automatic && !hasEditingRenders(this.store.coordinator, projectId)) continue;
      const snapshot = this.store.projects.getProjectSnapshot(projectId, OWNER);
      for (const approval of snapshot.approvals) {
        if (
          approval.purpose === "input" ||
          this.blocked.has(approval.approvalId)
        )
          continue;
        const stored = this.store.plans.storedApproval(approval.approvalId);
        if (
          approval.status !== "pending" &&
          !(
            approval.status === "approved" &&
            stored.grant &&
            !stored.grant.consumedAt &&
            !stored.grant.revokedReason
          )
        )
          continue;
        if (approval.baseTimelineRevision !== snapshot.revision) continue;
        let runId: string | undefined;
        try {
          const plan = this.store.plans.planForApproval(approval);
          runId = plan.runId;
          const render = editingRenderForPlan(this.store.coordinator, projectId, plan.planId);
          if (render?.purpose === "preview" && approval.purpose !== "preview") continue;
          if (!render && (!automatic || !this.store.projects.automaticPlanAllowed(projectId, plan.planId))) continue;
          if (
            plan.externalDestinations.length ||
            plan.generationRequests.length
          )
            editorFailure(
              "CAPABILITY_UNAVAILABLE",
              "此编辑需要尚未配置的生成或外部执行能力，请调整要求；没有执行或扣费。",
            );
          this.store.coordinator.runInTransaction(() => {
            const result =
              approval.status === "pending"
                ? this.store.plans.decideApproval(
                    {
                      requestId: `auto-approve-${approval.approvalId}`,
                      approvalId: approval.approvalId,
                      expectedRevision: approval.baseTimelineRevision,
                      decision: "approve",
                      comment: render ? "执行指定编辑版本的本地渲染" : "项目已启用本地自动执行",
                    },
                    OWNER,
                  )
                : stored;
            if (!result.grant) return;
            this.store.jobs.createJob({
              requestId: `auto-job-${approval.approvalId}`,
              projectId,
              approvalId: approval.approvalId,
              grantId: result.grant.grantId,
              expectedRevision: approval.baseTimelineRevision,
              principal: OWNER,
            });
          });
          this.jobs.wake();
          this.notify(projectId);
        } catch (error) {
          this.blocked.add(approval.approvalId);
          this.store.jobs.recordExternalEvent(
            projectId,
            "workspace.execution.failed",
            {
              runId,
              approvalId: approval.approvalId,
              error: describeEditorError(error),
            },
            OWNER,
          );
          this.notify(projectId);
        }
      }
      if (!config?.directory || config.error) continue;
      for (const job of snapshot.jobs) {
        if (
          job.kind !== "export" ||
          job.state !== "completed" ||
          job.savedFile ||
          job.saveError
        )
          continue;
        try {
          await this.saveExport(job, config.directory);
        } catch (error) {
          const detail = describeEditorError(error).sanitizedDetail;
          this.store.jobs.updateJob(projectId, job.jobId, (current) => ({
            ...current,
            saveError: `文件保存失败：${detail}`,
          }));
          this.notify(projectId);
        }
      }
    }
  }

  private async saveExport(job: JobSnapshot, directory: string): Promise<void> {
    if ((await realpath(directory)) !== directory)
      editorFailure(
        "PERMISSION_DENIED",
        "工作文件夹的位置已变化，请重新打开项目",
      );
    const artifact = job.artifacts.find((a) => a.kind === "export");
    if (!artifact || !(await this.cas.verifyBlob(artifact.blob)))
      editorFailure("ARTIFACT_HASH_MISMATCH", "导出文件完整性校验未通过");
    const extension = artifact.blob.mediaType.startsWith("audio/")
      ? "m4a"
      : "mp4";
    const name = `AVE-${job.jobId.replace(/[^a-zA-Z0-9_-]/g, "_")}.${extension}`;
    await this.copyVerified(artifact.blob, directory, name);
    for (const caption of job.artifacts.filter((a) => a.kind === "captions")) {
      const suffix = caption.blob.mediaType.includes("vtt") ? "vtt" : "srt";
      await this.copyVerified(
        caption.blob,
        directory,
        name.replace(/\.[^.]+$/, `.${suffix}`),
      );
    }
    this.store.jobs.updateJob(job.projectId, job.jobId, (current) => ({
      ...current,
      savedFile: {
        artifactId: artifact.artifactId,
        name,
        relativePath: name,
        sha256: artifact.blob.sha256,
      },
      saveError: undefined,
    }));
    this.store.jobs.recordExternalEvent(
      job.projectId,
      "workspace.file.saved",
      { runId: job.runId, jobId: job.jobId, name },
      OWNER,
    );
    this.notify(job.projectId);
  }

  private async copyVerified(
    blob: { sha256: string; bytes: string; mediaType: string },
    directory: string,
    name: string,
  ): Promise<void> {
    const destination = path.join(directory, name);
    const existing = await lstat(destination).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      },
    );
    if (existing) {
      if (
        !existing.isFile() ||
        existing.isSymbolicLink() ||
        (await sha256File(destination)) !== blob.sha256
      )
        editorFailure(
          "IDEMPOTENCY_CONFLICT",
          "同名文件已存在，未覆盖工作目录中的文件",
        );
      return;
    }
    const temporary = path.join(directory, `.ave-${randomUUID()}.tmp`);
    try {
      await copyFile(
        this.cas.pathFor(blob),
        temporary,
        constants.COPYFILE_EXCL,
      );
      if ((await sha256File(temporary)) !== blob.sha256)
        editorFailure("ARTIFACT_HASH_MISMATCH", "保存文件校验失败");
      const handle = await open(temporary, "r+");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      await link(temporary, destination); // Atomic publication, never follows or overwrites an existing file.
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }
}
