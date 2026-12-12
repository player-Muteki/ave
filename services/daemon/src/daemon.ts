import { randomBytes } from "node:crypto";
import path from "node:path";
import { ContentAddressedStore } from "@ave/cas";
import { describeEditorError, type EditorPrincipal } from "@ave/contracts";
import { AveStore, resolveAveHome } from "@ave/sqlite";
import { DeterministicBackendRegistry } from "./backends/deterministic-backend.js";
import { FfmpegBackend } from "./backends/ffmpeg-backend.js";
import { AveJobSupervisor } from "./job-supervisor.js";
import {
  AveMediaWorkerBridge,
  type MediaWorkerTestAdapter,
} from "./media-worker-bridge.js";
import {
  AvePlannerController,
  type PlannerDefaults,
} from "./planner-controller.js";
import { AveRpcRegistry } from "./rpc-registry.js";
import { DaemonQueries } from "./store-queries.js";
import { UploadManager } from "./upload-manager.js";
import { WorkspaceService } from "./workspace-service.js";
import { AveWsServer } from "./ws-server.js";

export interface AveDaemonOptions {
  aveHome?: string;
  desktopWorkspaceMode?: boolean;
  host?: string;
  port?: number;
  ownerToken?: string;
  ffmpeg?: string;
  ffprobe?: string;
  planner?: PlannerDefaults;
  plannerWorkerEntryPath?: string;
  mediaWorkerDir?: string;
  mediaWorkerTestAdapter?: MediaWorkerTestAdapter;
  casGcIntervalMs?: number;
}

export interface AveDaemonAddress {
  aveHome: string;
  host: string;
  port: number;
  wsUrl: string;
  healthUrl: string;
  ownerToken: string;
}

export class AveDaemon {
  readonly aveHome: string;
  readonly ownerToken: string;
  readonly store: AveStore;
  readonly cas: ContentAddressedStore;
  readonly backends: DeterministicBackendRegistry;
  readonly jobs: AveJobSupervisor;
  readonly uploads: UploadManager;
  readonly queries: DaemonQueries;
  readonly planner: AvePlannerController;
  readonly mediaWorker: AveMediaWorkerBridge;
  readonly rpc: AveRpcRegistry;
  readonly ws: AveWsServer;
  readonly workspaces: WorkspaceService;
  private addressInfo?: AveDaemonAddress;
  private readonly desktopWorkspaceMode: boolean;
  private casGcTimer: NodeJS.Timeout | null = null;
  private readonly casGcIntervalMs: number;

  static async create(options: AveDaemonOptions = {}): Promise<AveDaemon> {
    const aveHome = resolveAveHome(options.aveHome);
    const store = await AveStore.create(aveHome);
    const cas = new ContentAddressedStore(path.join(aveHome, "cas"));
    await cas.initialize();
    store.bindCas(cas);
    return new AveDaemon(aveHome, store, cas, options);
  }

  private constructor(
    aveHome: string,
    store: AveStore,
    cas: ContentAddressedStore,
    options: AveDaemonOptions,
  ) {
    this.aveHome = aveHome;
    this.desktopWorkspaceMode = options.desktopWorkspaceMode === true;
    this.casGcIntervalMs = options.casGcIntervalMs ?? 6 * 60 * 60 * 1000;
    this.ownerToken =
      options.ownerToken ?? randomBytes(24).toString("base64url");
    this.store = store;
    this.cas = cas;
    const ffmpegBin = options.ffmpeg ?? process.env.AVE_FFMPEG ?? "ffmpeg";
    const ffprobeBin = options.ffprobe ?? process.env.AVE_FFPROBE ?? "ffprobe";
    this.backends = new DeterministicBackendRegistry([
      new FfmpegBackend({
        ffmpeg: ffmpegBin,
        ffprobe: ffprobeBin,
      }),
    ]);

    const onProjectEvent = (projectId: string) => {
      this.ws?.notifyProjectEvents(projectId);
    };

    this.queries = new DaemonQueries(this.store, this.cas);
    this.planner = new AvePlannerController({
      store: this.store,
      cas: this.cas,
      ffmpeg: ffmpegBin,
      mediaWorkerDir: options.mediaWorkerDir,
      queries: this.queries,
      onProjectEvent,
      providerDefaults: options.planner,
      workerEntryPath: options.plannerWorkerEntryPath,
      onJobsReady: () => this.jobs.wake(),
    });
    this.mediaWorker = new AveMediaWorkerBridge({
      store: this.store,
      cas: this.cas,
      ffmpeg: ffmpegBin,
      ffprobe: ffprobeBin,
      workerDir: options.mediaWorkerDir,
      onProjectEvent,
      testAdapter: options.mediaWorkerTestAdapter,
    });
    this.jobs = new AveJobSupervisor(
      this.store,
      this.cas,
      this.backends,
      onProjectEvent,
    );
    this.jobs.setMediaWorker(this.mediaWorker);
    this.workspaces = new WorkspaceService(
      aveHome,
      store,
      cas,
      this.jobs,
      onProjectEvent,
    );
    this.uploads = new UploadManager(this.store, this.cas, this.backends);
    this.rpc = new AveRpcRegistry({
      store: this.store,
      cas: this.cas,
      backends: this.backends,
      jobs: this.jobs,
      uploads: this.uploads,
      queries: this.queries,
      onProjectEvent,
      planner: this.planner,
      mediaWorker: this.mediaWorker,
      workspaces: this.workspaces,
    });
    this.ws = new AveWsServer({
      host: options.host ?? "127.0.0.1",
      port: options.port ?? 0,
      ownerToken: this.ownerToken,
      store: this.store,
      rpc: this.rpc,
    });
  }

  ownerPrincipal(): EditorPrincipal {
    return { principalId: "owner", role: "owner", projectIds: null };
  }

  async start(): Promise<AveDaemonAddress> {
    if (this.desktopWorkspaceMode) {
      for (const { projectId } of this.store.projects.listProjects(
        this.ownerPrincipal(),
      )) {
        if (!this.store.projects.workspace(projectId)?.automaticExecution) {
          const before = this.store.projects.getProjectSnapshot(
            projectId,
            this.ownerPrincipal(),
          );
          this.store.projects.enableAutomaticExecution(
            projectId,
            this.ownerPrincipal(),
          );
          const deferred = new Set<string>();
          for (const approval of before.approvals.filter(
            (approval) =>
              approval.status === "pending" && approval.purpose !== "input",
          )) {
            try {
              const plan = this.store.plans.planForApproval(approval);
              if (deferred.has(plan.runId)) continue;
              deferred.add(plan.runId);
              this.store.jobs.recordExternalEvent(
                projectId,
                "workspace.execution.failed",
                {
                  runId: plan.runId,
                  approvalId: approval.approvalId,
                  error: {
                    code: "CANCELLED",
                    retryable: false,
                    sanitizedDetail:
                      "此历史编辑未自动执行。继续修改时，请发送新的编辑要求。",
                  },
                },
                this.ownerPrincipal(),
              );
            } catch {
              /* Unresolvable legacy subjects cannot grant execution. */
            }
          }
        }
        try {
          await this.workspaces.prepareProject(
            projectId,
            this.ownerPrincipal(),
          );
        } catch (error) {
          this.store.projects.setWorkspaceError(
            projectId,
            `工作文件夹不可用：${describeEditorError(error).sanitizedDetail}`,
          );
        }
      }
    }
    this.store.jobs.reconcileInterruptedPlanningRuns(this.ownerPrincipal());
    this.jobs.start();
    const addr = await this.ws.start();
    this.workspaces.start();
    if (this.casGcIntervalMs > 0 && !this.casGcTimer) {
      this.casGcTimer = setInterval(() => {
        void this.runCasGarbageCollection().catch(() => {});
      }, this.casGcIntervalMs);
      this.casGcTimer.unref();
    }
    this.addressInfo = {
      aveHome: this.aveHome,
      host: addr.host,
      port: addr.port,
      wsUrl: addr.wsUrl,
      healthUrl: addr.healthUrl,
      ownerToken: this.ownerToken,
    };
    return this.addressInfo;
  }

  get address(): AveDaemonAddress | undefined {
    return this.addressInfo;
  }

  async runCasGarbageCollection(
    options: { dryRun?: boolean; tempMaxAgeMs?: number; nowMs?: number } = {},
  ): Promise<{
    referencedBlobs: number;
    removedBlobs: number;
    reclaimedBytes: bigint;
    removedTempFiles: number;
  }> {
    const referenced = this.store.collectReferencedBlobs();
    const result = await this.cas.garbageCollect(referenced, options);
    return {
      referencedBlobs: referenced.size,
      ...result,
    };
  }

  async stop(): Promise<void> {
    if (this.casGcTimer) {
      clearInterval(this.casGcTimer);
      this.casGcTimer = null;
    }
    await this.workspaces.stop();
    await this.planner.disposeAll();
    await this.ws.stop();
    await this.jobs.stop();
    this.store.close();
  }
}
