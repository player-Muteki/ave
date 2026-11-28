import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AveClient,
  SourceImport,
  createUploadChannels,
  downloadArtifactBytes,
  sha256HexBrowserSafe,
} from "@ave/client-sdk";
import type {
  ApprovalRequest,
  AssetMetadata,
  CapabilitySet,
  EditorEvent,
  EstimateTimelineResult,
  JobSnapshot,
  ListArtifactsResult,
  ModelPolicyListResultSchema,
  ObjectEditWorkflow,
  PlanningRunStatus,
  ProjectSnapshot,
  QaSummary,
  RunQuestion,
  SceneCuts,
  WaveformSummary,
} from "@ave/contracts";
import type { z } from "zod";
import type { ChatGptBridge } from "./ChatGptPanel.js";
import { AgentDock, type AgentDockTab, type LocalAgentMessage } from "./components/AgentDock.js";
import { CommandPalette, type PaletteCommand } from "./components/CommandPalette.js";
import { MonitorDeck, type RightMonitorTab } from "./components/MonitorDeck.js";
import { ProjectRail } from "./components/ProjectRail.js";
import { TimelineDeck } from "./components/TimelineDeck.js";
import { TopBar, type WorkspaceMode } from "./components/TopBar.js";
import {
  buildSingleTrimDraft,
  clampTrimWindow,
  describeAssetMeta,
  formatError,
  parseComposerCommand,
  readTrimRange,
  secondsToCleanString,
} from "./workbench-state.js";

type ModelPolicies = z.infer<typeof ModelPolicyListResultSchema>;

declare global {
  interface Window {
    aveDesktop?: ChatGptBridge & {
      getDaemonConfig(): Promise<{ wsUrl: string; ownerToken: string; aveHome: string }>;
      pickSourceFile(): Promise<string | null>;
    };
  }
}

function nextReqId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function nowTime(): string {
  return new Date().toLocaleTimeString("zh-CN", { hour12: false });
}

export function App() {
  const clientRef = useRef<AveClient | null>(null);
  const sourceVideoRef = useRef<HTMLVideoElement | null>(null);
  const [connected, setConnected] = useState(false);
  const [status, setStatus] = useState("正在连接本地 AVE Daemon...");
  const [capabilities, setCapabilities] = useState<CapabilitySet | null>(null);
  const [projects, setProjects] = useState<
    Array<{ projectId: string; title: string; revision: string }>
  >([]);
  const [snapshot, setSnapshot] = useState<ProjectSnapshot | null>(null);
  const [newTitle, setNewTitle] = useState("原生桌面剪辑项目");
  const [selectedAssetId, setSelectedAssetId] = useState<string>("");
  const [assetMetadataMap, setAssetMetadataMap] = useState<Record<string, AssetMetadata>>({});
  const [sceneCutsMap, setSceneCutsMap] = useState<Record<string, SceneCuts>>({});
  const [waveformMap, setWaveformMap] = useState<Record<string, WaveformSummary>>({});
  const [analyzingMedia, setAnalyzingMedia] = useState(false);

  const [trimIntent, setTrimIntent] = useState("保留前 2 秒");
  const [startSec, setStartSec] = useState("0");
  const [durSec, setDurSec] = useState("2");
  const [playheadSec, setPlayheadSec] = useState(0);
  const [mediaDurationSec, setMediaDurationSec] = useState(0);
  const [timelineEstimate, setTimelineEstimate] = useState<EstimateTimelineResult | null>(null);

  const [uploadProgress, setUploadProgress] = useState<string>("");
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [trimFeedback, setTrimFeedback] = useState<{ assetId: string; message: string }>({
    assetId: "",
    message: "",
  });

  const [previewUrl, setPreviewUrl] = useState<string>("");
  const [previewLabel, setPreviewLabel] = useState<string>("");
  const [objectEdits, setObjectEdits] = useState<ObjectEditWorkflow[]>([]);
  const [qaSummary, setQaSummary] = useState<QaSummary | null>(null);
  const [artifactsResult, setArtifactsResult] = useState<ListArtifactsResult | null>(null);

  // Studio layout & panel states
  const [workspace, setWorkspace] = useState<WorkspaceMode>("edit");
  const [rightTab, setRightTab] = useState<RightMonitorTab>("program");
  const [agentTab, setAgentTab] = useState<AgentDockTab>("stream");
  const [showRail, setShowRail] = useState(true);
  const [showTimeline, setShowTimeline] = useState(true);
  const [showAgent, setShowAgent] = useState(true);
  const [paletteOpen, setPaletteOpen] = useState(false);

  // Agent stream & planning run state
  const [messages, setMessages] = useState<LocalAgentMessage[]>([]);
  const [policies, setPolicies] = useState<ModelPolicies | null>(null);
  const [activeRunId, setActiveRunId] = useState("");
  const [activeRunState, setActiveRunState] = useState("");
  const [runEvents, setRunEvents] = useState<EditorEvent[]>([]);
  const [runQuestions, setRunQuestions] = useState<RunQuestion[]>([]);

  const selectedProject = useRef("");
  const refreshSequence = useRef(0);

  const pushMessage = useCallback((role: LocalAgentMessage["role"], text: string) => {
    setMessages((prev) => [
      ...prev.slice(-40),
      { id: nextReqId("msg"), role, text, timestamp: nowTime() },
    ]);
  }, []);

  const refreshPolicies = useCallback(async (projectId: string) => {
    const client = clientRef.current;
    if (!client) return;
    try {
      const res = await client.call<ModelPolicies>("video.v1.get_model_policies", {
        projectId,
        requestId: nextReqId("pol"),
      });
      if (selectedProject.current === projectId) setPolicies(res);
    } catch {
      // Optional policy query
    }
  }, []);

  const refreshProject = useCallback(async (projectId: string) => {
    const client = clientRef.current;
    if (!client || selectedProject.current !== projectId) return;
    const version = ++refreshSequence.current;
    const [snap, edits] = await Promise.all([
      client.getProject(projectId),
      client.call<{ workflows: ObjectEditWorkflow[] }>("video.v1.list_object_edits", {
        projectId,
      }),
    ]);
    if (
      version !== refreshSequence.current ||
      selectedProject.current !== projectId ||
      client !== clientRef.current
    ) {
      return;
    }
    setSnapshot(snap);
    setProjects((prev) =>
      prev.map((p) =>
        p.projectId === snap.projectId ? { ...p, title: snap.title, revision: snap.revision } : p,
      ),
    );
    setObjectEdits(edits.workflows);
    setSelectedAssetId((id) =>
      snap.assets.some((a) => a.assetId === id) ? id : (snap.assets[0]?.assetId ?? ""),
    );
  }, []);

  const selectProject = useCallback(
    async (projectId: string) => {
      if (selectedProject.current !== projectId) {
        selectedProject.current = projectId;
        setSnapshot(null);
        setObjectEdits([]);
        setPreviewUrl("");
        setPreviewLabel("");
        setUploadProgress("");
        setTrimFeedback({ assetId: "", message: "" });
        setTimelineEstimate(null);
        setQaSummary(null);
        setArtifactsResult(null);
        setPlayheadSec(0);
        setMediaDurationSec(0);
        setActiveRunId("");
        setActiveRunState("");
        setRunEvents([]);
        setRunQuestions([]);
      }
      await refreshProject(projectId);
      await refreshPolicies(projectId);
    },
    [refreshProject, refreshPolicies],
  );

  useEffect(() => {
    let active = true;
    async function boot() {
      try {
        const cfg = window.aveDesktop
          ? await window.aveDesktop.getDaemonConfig()
          : {
              wsUrl:
                new URLSearchParams(window.location.search).get("wsUrl") ??
                "ws://127.0.0.1:4789/ws",
              ownerToken:
                new URLSearchParams(window.location.search).get("token") ?? "dev-token",
              aveHome: "browser",
            };
        if (!active) return;
        const client = new AveClient({
          url: cfg.wsUrl,
          auth: { kind: "localOwner", token: cfg.ownerToken },
        });
        clientRef.current = client;
        client.onConnectionChange((isConn) => {
          if (active) setConnected(isConn);
        });
        await client.connect();
        if (!active) return;
        const list = await client.listProjects();
        if (!active) return;
        setConnected(true);
        setProjects((prev) => (prev.length > 0 ? prev : list.projects));
        setStatus(`已连接 (${cfg.aveHome})`);
        if (list.projects[0] && !selectedProject.current) {
          await selectProject(list.projects[0].projectId);
        }
        void client
          .getCapabilities()
          .then((caps) => {
            if (active) setCapabilities(caps);
          })
          .catch(() => {});
      } catch (err) {
        if (active) setStatus(`连接失败: ${formatError(err)}`);
      }
    }
    void boot();
    return () => {
      active = false;
      clientRef.current?.close();
      clientRef.current = null;
    };
  }, [selectProject]);

  const projectId = snapshot?.projectId;
  useEffect(() => {
    if (!projectId || !clientRef.current) return;
    let active = true;
    let unsubscribe: (() => void) | undefined;
    const client = clientRef.current;
    void client
      .subscribe(projectId, snapshot!.latestSeq, () => {
        if (active) {
          void refreshProject(projectId).catch((e) => {
            if (active) setStatus(formatError(e));
          });
        }
      })
      .then((stop) => {
        if (active) unsubscribe = stop;
        else stop();
      })
      .catch((e) => {
        if (active) setStatus(formatError(e));
      });
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [projectId, refreshProject]);

  useEffect(
    () => () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    },
    [previewUrl],
  );

  const selectedAsset = useMemo(
    () => snapshot?.assets.find((a) => a.assetId === selectedAssetId) ?? snapshot?.assets[0],
    [snapshot, selectedAssetId],
  );

  // Hydrate asset metadata automatically when selectedAsset changes
  useEffect(() => {
    const client = clientRef.current;
    if (!client || !snapshot || !selectedAsset) return;
    if (assetMetadataMap[selectedAsset.assetId]) return;
    let active = true;
    void client
      .call<AssetMetadata>("video.v1.get_asset_metadata", {
        requestId: nextReqId("meta"),
        projectId: snapshot.projectId,
        assetId: selectedAsset.assetId,
      })
      .then((meta) => {
        if (active) {
          setAssetMetadataMap((prev) => ({ ...prev, [selectedAsset.assetId]: meta }));
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [snapshot, selectedAsset, assetMetadataMap]);

  // Poll active planning run events & HITL questions
  useEffect(() => {
    const client = clientRef.current;
    if (!client || !projectId || !activeRunId) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    let afterSeq = "0";
    async function poll() {
      try {
        const [runStatus, page, qPage] = await Promise.all([
          client!.call<PlanningRunStatus>("video.v1.get_planning_run", {
            projectId,
            runId: activeRunId,
          }),
          client!.call<{ events: EditorEvent[]; latestSeq: string }>("video.v1.get_run_events", {
            requestId: nextReqId("revt"),
            projectId,
            runId: activeRunId,
            afterSeq,
          }),
          client!.call<{ questions: RunQuestion[] }>("video.v1.get_run_questions", {
            requestId: nextReqId("rq"),
            projectId,
            runId: activeRunId,
          }),
        ]);
        if (disposed) return;
        setActiveRunState(runStatus.state);
        if (page.events.length) {
          afterSeq = page.events.at(-1)!.seq;
          setRunEvents((prev) => [...prev, ...page.events].slice(-60));
        }
        setRunQuestions(qPage.questions);
        if (runStatus.state === "running" || runStatus.state === "awaiting_input") {
          timer = setTimeout(poll, 900);
        } else {
          await refreshProject(projectId!);
        }
      } catch {
        if (!disposed) timer = setTimeout(poll, 2500);
      }
    }
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [projectId, activeRunId, refreshProject]);

  const handleWorkspaceChange = (mode: WorkspaceMode) => {
    setWorkspace(mode);
    if (mode === "object") {
      setRightTab("object");
    } else if (mode === "delivery") {
      setRightTab("qa");
      setAgentTab("jobs");
    } else {
      setRightTab("program");
      setAgentTab("stream");
    }
  };

  const handleCreateProject = async () => {
    const client = clientRef.current;
    if (!client) return;
    try {
      const snap = await client.createProject({ requestId: nextReqId("proj"), title: newTitle });
      const list = await client.listProjects();
      setProjects(list.projects);
      await selectProject(snap.projectId);
      setStatus(`已创建项目 ${snap.title}`);
      pushMessage("system", `已创建并切换到项目「${snap.title}」。`);
    } catch (err) {
      setStatus(formatError(err));
    }
  };

  const handleUploadFile = async (file: File | undefined) => {
    const client = clientRef.current;
    if (!client || !snapshot || !file || uploading) return;
    const proj = snapshot.projectId;
    setUploading(true);
    setUploadProgress(`正在读取 ${file.name}…`);
    try {
      const importer = new SourceImport(proj, file, nextReqId("upload"));
      const asset = await importer.transfer(
        createUploadChannels(client),
        sha256HexBrowserSafe,
        (bytes) => {
          if (selectedProject.current !== proj) return;
          setUploadProgress(
            bytes === file.size
              ? `正在解析 ${file.name} 并生成预览…`
              : `正在导入 ${file.name} · ${Math.floor((bytes * 100) / file.size)}%`,
          );
        },
      );
      if (selectedProject.current !== proj) return;
      await refreshProject(proj);
      if (selectedProject.current !== proj) return;
      setSelectedAssetId(asset.assetId);
      setUploadProgress(`已导入 ${asset.displayName}`);
      pushMessage("system", `已导入不可变源素材 ${asset.displayName} (${asset.original.bytes} B)。`);
    } catch (err) {
      if (selectedProject.current === proj) setUploadProgress(`导入失败 · ${formatError(err)}`);
    } finally {
      setUploading(false);
    }
  };

  const handleEstimateTimeline = async () => {
    const client = clientRef.current;
    if (!client || !snapshot || !selectedAsset) return;
    try {
      const range = readTrimRange(startSec, durSec);
      const draft = buildSingleTrimDraft(snapshot, selectedAsset, range, trimIntent);
      const est = await client.call<EstimateTimelineResult>("video.v1.estimate_timeline", {
        requestId: nextReqId("est"),
        draft,
      });
      setTimelineEstimate(est);
      setStatus(`预估输出时长 ${est.effectiveMainDurationSeconds} 秒`);
    } catch (err) {
      setStatus(formatError(err));
    }
  };

  const submitTrimWithValues = async (
    startStr: string,
    durStr: string,
    intentStr: string,
  ) => {
    const client = clientRef.current;
    if (!client || !snapshot || !selectedAsset || submitting) return;
    const assetId = selectedAsset.assetId;
    setSubmitting(true);
    setTrimFeedback({ assetId, message: "正在核对素材时间并提交方案…" });
    try {
      const requestedTrimRange = readTrimRange(startStr, durStr);
      const metadata = await client.call<AssetMetadata>("video.v1.get_asset_metadata", {
        requestId: nextReqId("trim-range"),
        projectId: snapshot.projectId,
        assetId,
        requestedTrimRange,
      });
      if (selectedProject.current !== snapshot.projectId) return;
      setAssetMetadataMap((prev) => ({ ...prev, [assetId]: metadata }));
      if (metadata.contentHash !== selectedAsset.original.sha256 || !metadata.resolvedTrimRange) {
        throw new Error("素材时间信息已变化，请重新选择素材。");
      }
      const range = metadata.resolvedTrimRange;
      const draft = buildSingleTrimDraft(snapshot, selectedAsset, range, intentStr);
      await client.submitPlan({
        requestId: nextReqId("plan"),
        runId: nextReqId("run"),
        toolCallId: nextReqId("tc"),
        draft,
      });
      await refreshProject(snapshot.projectId);
      if (selectedProject.current === snapshot.projectId) {
        const seconds = Number(range.duration.num) / Number(range.duration.den);
        const msg = `裁剪方案已提交 · 实际时长 ${Number(seconds.toFixed(6))} 秒，请在审批队列确认。`;
        setTrimFeedback({ assetId, message: msg });
        pushMessage("assistant", `已提交 FFmpeg 裁剪方案「${intentStr}」至审批队列。`);
      }
    } catch (err) {
      if (selectedProject.current === snapshot.projectId) {
        setTrimFeedback({ assetId, message: `裁剪方案提交失败 · ${formatError(err)}` });
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitTrimPlan = () => submitTrimWithValues(startSec, durSec, trimIntent);

  const ensureAssetAnalyzed = async (projId: string, assetId: string) => {
    const client = clientRef.current;
    if (!client) return;
    const created = await client.call<{ job: JobSnapshot; deduplicated: boolean }>(
      "video.v1.analyze_asset",
      {
        requestId: nextReqId("analyze"),
        projectId: projId,
        assetId,
      },
    );
    let current = created.job;
    const deadline = Date.now() + 25_000;
    while (
      current.state !== "completed" &&
      current.state !== "failed" &&
      current.state !== "cancelled" &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 200));
      current = await client.getJob(projId, current.jobId);
    }
    if (current.state !== "completed") {
      throw new Error(current.error?.sanitizedDetail ?? `素材分析未完成 (${current.state})`);
    }
    await refreshProject(projId);
  };

  const handleAnalyzeCuts = async () => {
    const client = clientRef.current;
    if (!client || !snapshot || !selectedAsset || analyzingMedia) return;
    setAnalyzingMedia(true);
    setStatus("正在运行素材分析与切点提取…");
    try {
      let cuts: SceneCuts;
      try {
        cuts = await client.call<SceneCuts>("video.v1.get_scene_cuts", {
          requestId: nextReqId("cuts"),
          projectId: snapshot.projectId,
          assetId: selectedAsset.assetId,
        });
      } catch {
        await ensureAssetAnalyzed(snapshot.projectId, selectedAsset.assetId);
        cuts = await client.call<SceneCuts>("video.v1.get_scene_cuts", {
          requestId: nextReqId("cuts"),
          projectId: snapshot.projectId,
          assetId: selectedAsset.assetId,
        });
      }
      setSceneCutsMap((prev) => ({ ...prev, [selectedAsset.assetId]: cuts }));
      setStatus(`场景切点分析完成：共 ${cuts.cutCount} 个切点`);
      pushMessage("assistant", `已提取 ${selectedAsset.displayName} 场景切点：${cuts.cutCount} 处。`);
    } catch (err) {
      setStatus(`场景切点分析失败: ${formatError(err)}`);
    } finally {
      setAnalyzingMedia(false);
    }
  };

  const handleAnalyzeWaveform = async () => {
    const client = clientRef.current;
    if (!client || !snapshot || !selectedAsset || analyzingMedia) return;
    setAnalyzingMedia(true);
    setStatus("正在运行素材分析与音频波形提取…");
    try {
      let wf: WaveformSummary;
      try {
        wf = await client.call<WaveformSummary>("video.v1.get_waveform", {
          requestId: nextReqId("wave"),
          projectId: snapshot.projectId,
          assetId: selectedAsset.assetId,
        });
      } catch {
        await ensureAssetAnalyzed(snapshot.projectId, selectedAsset.assetId);
        wf = await client.call<WaveformSummary>("video.v1.get_waveform", {
          requestId: nextReqId("wave"),
          projectId: snapshot.projectId,
          assetId: selectedAsset.assetId,
        });
      }
      setWaveformMap((prev) => ({ ...prev, [selectedAsset.assetId]: wf }));
      setStatus(`音频波形提取完成：${wf.bucketCount} 采样桶`);
      pushMessage("assistant", `已提取 ${selectedAsset.displayName} 音频波形（${wf.bucketCount} 采样桶）。`);
    } catch (err) {
      setStatus(`音频波形提取失败: ${formatError(err)}`);
    } finally {
      setAnalyzingMedia(false);
    }
  };

  const handleDecideApproval = async (
    approval: ApprovalRequest,
    decision: "approve" | "reject",
  ) => {
    const client = clientRef.current;
    if (!client || !snapshot) return;
    try {
      const res = await client.decideApproval({
        requestId: nextReqId("dec"),
        approvalId: approval.approvalId,
        expectedRevision: snapshot.revision,
        decision,
      });
      if (decision === "approve" && res.grant) {
        await client.createJob({
          requestId: nextReqId("job"),
          projectId: snapshot.projectId,
          approvalId: approval.approvalId,
          grantId: res.grant.grantId,
          expectedRevision: snapshot.revision,
        });
      }
      await refreshProject(snapshot.projectId);
      const msg = decision === "approve" ? `已批准 ${approval.purpose} 并创建任务` : "已拒绝审批";
      setStatus(msg);
      pushMessage("system", msg);
    } catch (err) {
      setStatus(formatError(err));
    }
  };

  const handleRevokeApproval = async (approval: ApprovalRequest) => {
    const client = clientRef.current;
    if (!client || !snapshot) return;
    try {
      await client.revokeApproval({
        requestId: nextReqId("rev"),
        projectId: snapshot.projectId,
        approvalId: approval.approvalId,
      });
      await refreshProject(snapshot.projectId);
      setStatus(`已撤销审批 ${approval.approvalId.slice(0, 8)}`);
    } catch (err) {
      setStatus(formatError(err));
    }
  };

  const handleCancelJob = async (job: JobSnapshot) => {
    const client = clientRef.current;
    if (!client || !snapshot) return;
    try {
      await client.controlJob({
        requestId: nextReqId("ctl"),
        projectId: snapshot.projectId,
        jobId: job.jobId,
        action: "cancel",
      });
      await refreshProject(snapshot.projectId);
      setStatus(`已请求取消任务 ${job.jobId.slice(0, 8)}`);
    } catch (err) {
      setStatus(formatError(err));
    }
  };

  const handleDownloadJobArtifact = async (job: JobSnapshot) => {
    const client = clientRef.current;
    if (!client || !snapshot) return;
    const artifact =
      job.artifacts.find((a) => a.kind === "export") ??
      job.artifacts.find((a) => a.kind === "candidate");
    if (!artifact) return;
    try {
      const { bytes } = await downloadArtifactBytes(client, {
        projectId: snapshot.projectId,
        assetId: artifact.artifactId,
        revision: artifact.revision,
      });
      const blob = new Blob([bytes.slice().buffer], { type: artifact.blob.mediaType });
      const url = URL.createObjectURL(blob);
      setPreviewUrl(url);
      setPreviewLabel(`${artifact.artifactId} · ${bytes.byteLength} B`);
      setRightTab("program");
      setStatus(`已校验下载 ${artifact.artifactId} (${bytes.byteLength} 字节)`);
    } catch (err) {
      setStatus(formatError(err));
    }
  };

  const handleLoadQa = async (job: JobSnapshot) => {
    const client = clientRef.current;
    if (!client || !snapshot) return;
    try {
      const [qa, arts] = await Promise.all([
        client
          .call<QaSummary>("video.v1.get_qa_summary", {
            requestId: nextReqId("qa"),
            projectId: snapshot.projectId,
            jobId: job.jobId,
          })
          .catch(() => null),
        client
          .call<ListArtifactsResult>("video.v1.list_artifacts", {
            requestId: nextReqId("art"),
            projectId: snapshot.projectId,
            jobId: job.jobId,
          })
          .catch(() => null),
      ]);
      setQaSummary(qa);
      setArtifactsResult(arts);
    } catch (err) {
      setStatus(formatError(err));
    }
  };

  const handleOpenObjectEdit = async () => {
    const client = clientRef.current;
    if (!client || !snapshot || !selectedAsset) return;
    try {
      await client.call("video.v1.open_object_edit", {
        requestId: nextReqId("oe"),
        projectId: snapshot.projectId,
        assetId: selectedAsset.assetId,
        expectedRevision: snapshot.revision,
        sourceRange: readTrimRange(startSec, durSec),
      });
      await refreshProject(snapshot.projectId);
      setRightTab("object");
      setStatus("已开启对象编辑工作流");
      pushMessage("assistant", `已为 ${selectedAsset.displayName} 开启 6 态对象编辑工作流。`);
    } catch (err) {
      setStatus(formatError(err));
    }
  };

  const queue = useMemo(
    () =>
      (snapshot?.approvals ?? []).filter(
        (a) =>
          !objectEdits.some(
            (wf) =>
              wf.maskApprovalId &&
              (wf.maskApprovalId === a.approvalId ||
                a.requiredInputs.some(
                  (input) => input.type === "anchor_approval" && input.id === wf.maskApprovalId,
                )),
          ),
      ),
    [snapshot?.approvals, objectEdits],
  );

  const handleSendComposer = async (rawText: string) => {
    const client = clientRef.current;
    if (!client || !snapshot) return;
    pushMessage("user", rawText);
    const parsed = parseComposerCommand(rawText);

    if (parsed.kind === "help") {
      pushMessage(
        "assistant",
        "可用指令：\n• /trim <起秒> <长秒> [意图] — 提交 FFmpeg 裁剪方案\n• /cuts — 分析场景切点\n• /waveform — 提取音频波形\n• /object — 开启去人/对象编辑\n• /approve — 批准首条待审方案\n或直接输入自然语言交由已配置的 Planner 模型规划。",
      );
      return;
    }
    if (parsed.kind === "trim") {
      setStartSec(parsed.start);
      setDurSec(parsed.duration);
      setTrimIntent(parsed.intent);
      await submitTrimWithValues(parsed.start, parsed.duration, parsed.intent);
      return;
    }
    if (parsed.kind === "cuts") {
      await handleAnalyzeCuts();
      return;
    }
    if (parsed.kind === "waveform") {
      await handleAnalyzeWaveform();
      return;
    }
    if (parsed.kind === "object") {
      await handleOpenObjectEdit();
      return;
    }
    if (parsed.kind === "approve") {
      const firstPending = queue.find((a) => a.status === "pending");
      if (!firstPending) {
        pushMessage("system", "当前没有待审批方案。");
      } else {
        await handleDecideApproval(firstPending, "approve");
      }
      return;
    }

    // Natural language planning run via configured daemon model policy
    const enabledPolicy = policies?.policies.find(
      (p) => p.enabled && p.stages.includes("planning") && (p.location === "local" || policies.allowCloudModels),
    );
    if (!enabledPolicy) {
      pushMessage(
        "system",
        "尚未配置可用的 Planning 模型策略。请切到右侧「模型」标签配置本地/云模型策略（或桌面版登录 ChatGPT 套餐），也可以直接使用 /trim、/cuts、/waveform、/object 命令操作。",
      );
      setAgentTab("models");
      return;
    }
    try {
      const promptWithAsset = selectedAsset
        ? `当前选中素材 ID：${selectedAsset.assetId}（${selectedAsset.displayName}，当前入出点 ${startSec}s 起 ${durSec}s）\n${parsed.text}`
        : parsed.text;
      const runStatus = await client.call<PlanningRunStatus>("video.v1.start_planning_run", {
        requestId: nextReqId("planrun"),
        projectId: snapshot.projectId,
        model: { provider: enabledPolicy.provider, id: enabledPolicy.modelId },
        prompt: promptWithAsset,
      });
      setActiveRunId(runStatus.runId);
      setActiveRunState(runStatus.state);
      setRunEvents([]);
      setRunQuestions([]);
      pushMessage(
        "assistant",
        `已启动规划运行 ${runStatus.runId.slice(0, 8)}（模型 ${enabledPolicy.provider}/${enabledPolicy.modelId}）。`,
      );
    } catch (err) {
      pushMessage("system", `规划启动失败：${formatError(err)}`);
    }
  };

  // Source monitor transport & keyboard shortcuts
  const selectedMetadata = selectedAsset ? (assetMetadataMap[selectedAsset.assetId] ?? null) : null;
  const assetMetaSummary = selectedAsset
    ? describeAssetMeta(selectedAsset, selectedMetadata)
    : null;
  const currentFps = assetMetaSummary?.fps ?? 25;
  const totalMediaSec = Math.max(assetMetaSummary?.durationSec ?? 0, mediaDurationSec, 0);

  const seekSource = useCallback((sec: number) => {
    const safe = Math.max(0, sec);
    setPlayheadSec(safe);
    if (sourceVideoRef.current) {
      sourceVideoRef.current.currentTime = safe;
    }
  }, []);

  const togglePlay = useCallback(() => {
    const v = sourceVideoRef.current;
    if (!v) return;
    if (v.paused) void v.play().catch(() => {});
    else v.pause();
  }, []);

  const stepFrame = useCallback(
    (delta: number) => {
      const step = 1 / currentFps;
      seekSource(playheadSec + delta * step);
    },
    [currentFps, playheadSec, seekSource],
  );

  const markIn = useCallback(() => {
    const curStart = Number.parseFloat(startSec) || 0;
    const curDur = Number.parseFloat(durSec) || 2;
    const curEnd = Math.max(playheadSec + 0.04, curStart + curDur);
    const clamped = clampTrimWindow(playheadSec, curEnd - playheadSec, totalMediaSec || curEnd);
    setStartSec(secondsToCleanString(clamped.start));
    setDurSec(secondsToCleanString(clamped.duration));
    setStatus(`已将入点设为 ${secondsToCleanString(clamped.start)}s`);
  }, [playheadSec, startSec, durSec, totalMediaSec]);

  const markOut = useCallback(() => {
    const curStart = Math.min(Number.parseFloat(startSec) || 0, Math.max(0, playheadSec - 0.04));
    const nextDur = Math.max(0.04, playheadSec - curStart);
    const clamped = clampTrimWindow(curStart, nextDur, totalMediaSec || playheadSec);
    setStartSec(secondsToCleanString(clamped.start));
    setDurSec(secondsToCleanString(clamped.duration));
    setStatus(`已将出点设为 ${secondsToCleanString(clamped.start + clamped.duration)}s`);
  }, [playheadSec, startSec, totalMediaSec]);

  // Global studio shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((open) => !open);
        return;
      }
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.code === "Space" && selectedAsset) {
        e.preventDefault();
        togglePlay();
      } else if (e.key.toLowerCase() === "i" && selectedAsset) {
        e.preventDefault();
        markIn();
      } else if (e.key.toLowerCase() === "o" && selectedAsset) {
        e.preventDefault();
        markOut();
      } else if (e.key === "ArrowLeft" && selectedAsset) {
        e.preventDefault();
        stepFrame(-1);
      } else if (e.key === "ArrowRight" && selectedAsset) {
        e.preventDefault();
        stepFrame(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedAsset, togglePlay, markIn, markOut, stepFrame]);

  const latestRenderJob = useMemo(
    () =>
      [...(snapshot?.jobs ?? [])]
        .reverse()
        .find((j) => j.kind === "export" || j.kind === "final" || j.kind === "preview"),
    [snapshot?.jobs],
  );

  const paletteCommands: PaletteCommand[] = useMemo(
    () => [
      { id: "new-proj", label: "新建项目", hint: "Project", run: () => void handleCreateProject() },
      { id: "trim", label: "提交当前裁剪方案", hint: "FFmpeg", run: () => void handleSubmitTrimPlan() },
      { id: "estimate", label: "预估时间线输出时长", hint: "Estimate", run: () => void handleEstimateTimeline() },
      { id: "cuts", label: "分析源素材场景切点", hint: "/cuts", run: () => void handleAnalyzeCuts() },
      { id: "wave", label: "提取源素材音频波形", hint: "/waveform", run: () => void handleAnalyzeWaveform() },
      { id: "obj", label: "新建去人/对象编辑工作流", hint: "/object", run: () => void handleOpenObjectEdit() },
      { id: "ws-edit", label: "切换到剪辑工作区 (Edit)", run: () => handleWorkspaceChange("edit") },
      { id: "ws-obj", label: "切换到对象编辑工作区 (Object)", run: () => handleWorkspaceChange("object") },
      { id: "ws-del", label: "切换到交付审片工作区 (Delivery)", run: () => handleWorkspaceChange("delivery") },
      { id: "toggle-rail", label: "显示/隐藏左侧项目与素材栏", run: () => setShowRail((v) => !v) },
      { id: "toggle-tl", label: "显示/隐藏底部多轨时间线", run: () => setShowTimeline((v) => !v) },
      { id: "toggle-agent", label: "显示/隐藏右侧 Agent 栏", run: () => setShowAgent((v) => !v) },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [snapshot, selectedAsset, startSec, durSec, trimIntent],
  );

  return (
    <div className="ave-studio">
      <TopBar
        workspace={workspace}
        onWorkspaceChange={handleWorkspaceChange}
        connected={connected}
        snapshot={snapshot}
        capabilities={capabilities}
        showRail={showRail}
        showTimeline={showTimeline}
        showAgent={showAgent}
        onToggleRail={() => setShowRail((v) => !v)}
        onToggleTimeline={() => setShowTimeline((v) => !v)}
        onToggleAgent={() => setShowAgent((v) => !v)}
        onOpenPalette={() => setPaletteOpen(true)}
      />

      <main className="ave-body">
        {showRail && (
          <ProjectRail
            connected={connected}
            status={status}
            projects={projects}
            snapshot={snapshot}
            newTitle={newTitle}
            onNewTitleChange={setNewTitle}
            onCreateProject={() => void handleCreateProject()}
            onSelectProject={(id) =>
              void selectProject(id).catch((e) => setStatus(formatError(e)))
            }
            selectedAssetId={selectedAsset?.assetId ?? ""}
            onSelectAsset={(id) => {
              setSelectedAssetId(id);
              setPlayheadSec(0);
              setTimelineEstimate(null);
            }}
            assetMetadataMap={assetMetadataMap}
            uploading={uploading}
            uploadProgress={uploadProgress}
            onUploadFile={(file) => void handleUploadFile(file)}
            onAnalyzeCuts={() => void handleAnalyzeCuts()}
            onAnalyzeWaveform={() => void handleAnalyzeWaveform()}
            analyzingMedia={analyzingMedia}
          />
        )}

        <div className="ave-center">
          <MonitorDeck
            client={clientRef.current}
            snapshot={snapshot}
            selectedAsset={selectedAsset}
            selectedMetadata={selectedMetadata}
            sourceVideoRef={sourceVideoRef}
            playheadSec={playheadSec}
            mediaDurationSec={mediaDurationSec}
            onPlayheadChange={setPlayheadSec}
            onDurationChange={setMediaDurationSec}
            trimIntent={trimIntent}
            startSec={startSec}
            durSec={durSec}
            onTrimIntentChange={setTrimIntent}
            onStartSecChange={setStartSec}
            onDurSecChange={setDurSec}
            onMarkIn={markIn}
            onMarkOut={markOut}
            onStepFrame={stepFrame}
            onTogglePlay={togglePlay}
            submittingTrim={submitting}
            trimFeedback={trimFeedback}
            timelineEstimate={timelineEstimate}
            onEstimateTimeline={() => void handleEstimateTimeline()}
            onSubmitTrimPlan={() => void handleSubmitTrimPlan()}
            sceneCuts={selectedAsset ? (sceneCutsMap[selectedAsset.assetId] ?? null) : null}
            onSelectCut={(ptsSec) => {
              seekSource(ptsSec);
              setStartSec(secondsToCleanString(ptsSec));
            }}
            rightTab={rightTab}
            onRightTabChange={setRightTab}
            previewUrl={previewUrl}
            previewLabel={previewLabel}
            objectEdits={objectEdits}
            onOpenObjectEdit={() => void handleOpenObjectEdit()}
            onRefreshProject={refreshProject}
            onStatus={setStatus}
            latestRenderJob={latestRenderJob}
            onLoadArtifact={(job) => void handleDownloadJobArtifact(job)}
            qaSummary={qaSummary}
            artifactsResult={artifactsResult}
            onLoadQa={(job) => void handleLoadQa(job)}
            focusRight={workspace === "object"}
          />

          {showTimeline && (
            <TimelineDeck
              selectedAsset={selectedAsset}
              selectedMetadata={selectedMetadata}
              mediaDurationSec={mediaDurationSec}
              playheadSec={playheadSec}
              onSeek={seekSource}
              startSec={startSec}
              durSec={durSec}
              onTrimRangeChange={(s, d) => {
                setStartSec(s);
                setDurSec(d);
              }}
              sceneCuts={selectedAsset ? (sceneCutsMap[selectedAsset.assetId] ?? null) : null}
              waveform={selectedAsset ? (waveformMap[selectedAsset.assetId] ?? null) : null}
              objectEdits={objectEdits}
              onSelectObjectTrack={() => setRightTab("object")}
              onAnalyzeWaveform={() => void handleAnalyzeWaveform()}
              onAnalyzeCuts={() => void handleAnalyzeCuts()}
              analyzingMedia={analyzingMedia}
            />
          )}
        </div>

        {showAgent && (
          <AgentDock
            tab={agentTab}
            onTabChange={setAgentTab}
            client={clientRef.current}
            desktopBridge={window.aveDesktop}
            snapshot={snapshot}
            selectedAsset={selectedAsset}
            startSec={startSec}
            durSec={durSec}
            queue={queue}
            onDecideApproval={(a, dec) => void handleDecideApproval(a, dec)}
            onRevokeApproval={(a) => void handleRevokeApproval(a)}
            onCancelJob={(j) => void handleCancelJob(j)}
            onDownloadJobArtifact={(j) => void handleDownloadJobArtifact(j)}
            onInspectQa={(j) => {
              setRightTab("qa");
              void handleLoadQa(j);
            }}
            messages={messages}
            runId={activeRunId}
            runState={activeRunState}
            runEvents={runEvents}
            runQuestions={runQuestions}
            onAnswerQuestion={(questionId, answer) => {
              const client = clientRef.current;
              if (!client || !snapshot || !activeRunId) return;
              void client
                .call("video.v1.answer_run_question", {
                  requestId: nextReqId("ans"),
                  projectId: snapshot.projectId,
                  runId: activeRunId,
                  questionId,
                  answer,
                })
                .then(() => {
                  pushMessage("user", `回答提问：${answer}`);
                })
                .catch((e) => setStatus(formatError(e)));
            }}
            onStopRun={() => {
              const client = clientRef.current;
              if (!client || !snapshot || !activeRunId) return;
              void client
                .call("video.v1.stop_planning_run", {
                  projectId: snapshot.projectId,
                  runId: activeRunId,
                })
                .then(() => setStatus("已请求停止规划运行"))
                .catch((e) => setStatus(formatError(e)));
            }}
            onSendComposer={(text) => void handleSendComposer(text)}
            policies={policies}
            onSavePolicy={async (provider, modelId, location) => {
              const client = clientRef.current;
              if (!client || !snapshot) return;
              await client.call("video.v1.set_model_policy", {
                requestId: nextReqId("mp"),
                projectId: snapshot.projectId,
                policy: {
                  provider,
                  modelId,
                  stages: ["planning"],
                  enabled: true,
                  location,
                },
              });
              await refreshPolicies(snapshot.projectId);
              setStatus(`已登记模型策略 ${provider}/${modelId}`);
            }}
            onRemovePolicy={async (provider, modelId) => {
              const client = clientRef.current;
              if (!client || !snapshot) return;
              await client.call("video.v1.remove_model_policy", {
                requestId: nextReqId("rmp"),
                projectId: snapshot.projectId,
                provider,
                modelId,
              });
              await refreshPolicies(snapshot.projectId);
              setStatus(`已移除模型策略 ${provider}/${modelId}`);
            }}
            onToggleCloudModels={async (allow) => {
              const client = clientRef.current;
              if (!client || !snapshot) return;
              await client.call("video.v1.set_project_cloud_policy", {
                requestId: nextReqId("cp"),
                projectId: snapshot.projectId,
                allowCloudModels: allow,
              });
              await refreshPolicies(snapshot.projectId);
              setStatus(allow ? "已允许此项目使用云模型" : "已关闭此项目云模型许可");
            }}
          />
        )}
      </main>

      <footer className="ave-statusbar">
        <span>Space 播放/暂停 · I / O 标记入出点 · ← / → 逐帧步进 · ⌘K 命令面板</span>
        <span>{status}</span>
      </footer>

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        commands={paletteCommands}
      />
    </div>
  );
}
