import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  AveClient,
  SourceImport,
  createUploadChannels,
  downloadArtifactBytes,
  sha256HexBrowserSafe,
} from "@ave/client-sdk";
import type { EditPlanDraftV1, JobSnapshot, Rational, SourceAsset } from "@ave/contracts";
import { AveDaemon } from "../src/index.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN_SCRIPT = path.resolve(
  __dirname,
  "../../../conformance/r0-baseline/generate_golden_media.py",
);

const tempDirs: string[] = [];
const daemons: AveDaemon[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Buf(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function waitForJobTerminal(
  client: AveClient,
  projectId: string,
  jobId: string,
  targets: string[],
): Promise<JobSnapshot> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const job = await client.getJob(projectId, jobId);
    if (targets.includes(job.state)) return job;
    if (job.state === "failed" || job.state === "cancelled") {
      throw new Error(`Job ${jobId} failed unexpectedly: ${JSON.stringify(job.error)}`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for job ${jobId} to reach ${targets.join(",")}`);
}

afterEach(async () => {
  while (daemons.length) {
    await daemons.pop()!.stop().catch(() => {});
  }
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("@ave/daemon R2 real FFmpeg E2E", () => {
  it("runs complete upload -> analyze -> plan -> approve -> preview -> final -> export -> verify & decode loop", async () => {
    const mediaDir = await makeTempDir("ave-r2-media-");
    const aveHome = await makeTempDir("ave-r2-home-");
    const outDir = await makeTempDir("ave-r2-out-");

    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);
    const cfrPath = path.join(mediaDir, "cfr_25fps_av.mp4");
    const cfrBytes = await readFile(cfrPath);
    const sourceShaBefore = sha256Buf(cfrBytes);

    const daemon = await AveDaemon.create({ aveHome });
    daemons.push(daemon);
    const addr = await daemon.start();

    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    const principal = await client.connect();
    expect(principal.role).toBe("owner");

    const caps = await client.getCapabilities();
    expect(caps.deterministicBackends.find((b) => b.id === "ffmpeg")?.available).toBe(true);
    expect(caps.deterministicBackends.find((b) => b.id === "filmcraft")?.available).toBe(false);

    // 1. Create project + subscribe to events
    const project = await client.createProject({ requestId: "r2-proj-1", title: "R2 Real Loop" });
    const receivedEvents: string[] = [];
    const unsub = await client.subscribe(project.projectId, "0", (ev) => {
      receivedEvents.push(ev.type);
    });

    // 2. Upload golden CFR 25fps sample via SourceImport
    const importer = new SourceImport(
      project.projectId,
      {
        name: "cfr_25fps_av.mp4",
        size: cfrBytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = cfrBytes.byteLength) => ({
          arrayBuffer: async () => cfrBytes.subarray(s, e).slice().buffer,
        }),
      },
      "r2-up-1",
    );
    const asset: SourceAsset = await importer.transfer(createUploadChannels(client), sha256HexBrowserSafe);
    expect(asset.original.sha256).toBe(sourceShaBefore);
    expect(asset.sourceNeverWritable).toBe(true);

    // 3. Analyze asset -> deterministic scene cuts + waveform
    const analysisRes = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "r2-ana-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    const completedAnalysis = await waitForJobTerminal(
      client,
      project.projectId,
      analysisRes.job.jobId,
      ["completed"],
    );
    expect(completedAnalysis.artifacts.some((a) => a.kind === "scenecuts")).toBe(true);
    expect(completedAnalysis.artifacts.some((a) => a.kind === "waveform")).toBe(true);

    const cuts = await client.call<{ cutCount: number }>("video.v1.get_scene_cuts", {
      requestId: "r2-cuts-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    expect(cuts.cutCount).toBeGreaterThanOrEqual(1);

    const wave = await client.call<{ bucketCount: number }>("video.v1.get_waveform", {
      requestId: "r2-wave-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    expect(wave.bucketCount).toBeGreaterThan(0);

    // 4. Submit 2-second trim plan (1s..3s? 0s..2s) and verify FilmCraft rejection
    const snap = await client.getProject(project.projectId);
    const videoStream = asset.streams.find((s) => s.kind === "video")!;
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snap.revision,
      baseAssetManifestHash: snap.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "Trim 2s deterministic clip",
      trimOperations: [
        {
          opId: "trim-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-1",
          source: {
            assetId: asset.assetId,
            assetContentHash: asset.original.sha256,
            streamUid: videoStream.streamUid,
            probeRevision: "1",
          },
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
        },
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };

    const { plan, approval: previewApproval } = await client.submitPlan({
      requestId: "r2-plan-1",
      runId: "run-manual-1",
      toolCallId: "tc-manual-1",
      draft,
    });
    expect(plan.deterministicBackendId).toBe("ffmpeg");

    // FilmCraft preferred backend must be rejected
    await expect(
      client.submitPlan({
        requestId: "r2-plan-fc",
        runId: "run-manual-1",
        toolCallId: "tc-fc",
        draft: { ...draft, preferredDeterministicBackendId: "filmcraft" },
      }),
    ).rejects.toThrow(/ffmpeg/i);

    // 5. Approve preview -> render preview via real FFmpeg -> wait for awaiting_review
    const previewDecided = await client.decideApproval({
      requestId: "r2-dec-prev",
      approvalId: previewApproval.approvalId,
      expectedRevision: snap.revision,
      decision: "approve",
    });
    const previewJobRes = await client.createJob({
      requestId: "r2-job-prev",
      projectId: project.projectId,
      approvalId: previewApproval.approvalId,
      grantId: previewDecided.grant!.grantId,
      expectedRevision: snap.revision,
    });
    const previewDone = await waitForJobTerminal(
      client,
      project.projectId,
      previewJobRes.job.jobId,
      ["awaiting_review"],
    );
    expect(previewDone.artifacts.some((a) => a.kind === "qa")).toBe(true);

    // 6. Approve final -> render final via real FFmpeg -> wait for awaiting_delivery_approval
    const afterPreviewSnap = await client.getProject(project.projectId);
    const finalApproval = afterPreviewSnap.approvals.find(
      (a) => a.purpose === "final" && a.status === "pending",
    )!;
    const finalDecided = await client.decideApproval({
      requestId: "r2-dec-final",
      approvalId: finalApproval.approvalId,
      expectedRevision: snap.revision,
      decision: "approve",
    });
    const finalJobRes = await client.createJob({
      requestId: "r2-job-final",
      projectId: project.projectId,
      approvalId: finalApproval.approvalId,
      grantId: finalDecided.grant!.grantId,
      expectedRevision: snap.revision,
    });
    await waitForJobTerminal(
      client,
      project.projectId,
      finalJobRes.job.jobId,
      ["awaiting_delivery_approval"],
    );

    // 7. Approve export -> deliver export -> verify_export -> download via read_asset_chunk -> full FFmpeg decode!
    const afterFinalSnap = await client.getProject(project.projectId);
    const exportApproval = afterFinalSnap.approvals.find(
      (a) => a.purpose === "export" && a.status === "pending",
    )!;
    const exportDecided = await client.decideApproval({
      requestId: "r2-dec-export",
      approvalId: exportApproval.approvalId,
      expectedRevision: snap.revision,
      decision: "approve",
    });
    const exportJobRes = await client.createJob({
      requestId: "r2-job-export",
      projectId: project.projectId,
      approvalId: exportApproval.approvalId,
      grantId: exportDecided.grant!.grantId,
      expectedRevision: snap.revision,
    });
    const exportDone = await waitForJobTerminal(
      client,
      project.projectId,
      exportJobRes.job.jobId,
      ["completed"],
    );

    const verified = await client.verifyExport(
      "r2-verify-1",
      project.projectId,
      exportDone.jobId,
    );
    expect(verified.verified).toBe(true);

    const exportArtifact = exportDone.artifacts.find((a) => a.kind === "export")!;
    const downloaded = await downloadArtifactBytes(
      client,
      {
        projectId: project.projectId,
        assetId: exportArtifact.artifactId,
        revision: exportArtifact.revision,
      },
      sha256HexBrowserSafe,
    );
    expect(downloaded.sha256).toBe(verified.outputSha256);

    const deliveredPath = path.join(outDir, "delivered.mp4");
    await writeFile(deliveredPath, downloaded.bytes);
    const { stdout: probeOut } = await execFileAsync("ffprobe", [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      deliveredPath,
    ]);
    const probedDelivered = JSON.parse(probeOut) as {
      format: { duration: string };
      streams: Array<{ codec_type: string; width?: number; height?: number }>;
    };
    expect(Number(probedDelivered.format.duration)).toBeCloseTo(2.0, 1);
    expect(probedDelivered.streams.find((s) => s.codec_type === "video")?.width).toBe(320);
    // Full decode of delivered bytes
    await execFileAsync("ffmpeg", ["-v", "error", "-xerror", "-i", deliveredPath, "-f", "null", "-"]);
    // Original source file untouched
    expect(sha256Buf(await readFile(cfrPath))).toBe(sourceShaBefore);
    expect(receivedEvents.length).toBeGreaterThan(0);

    unsub();
    client.close();
  }, 60_000);

  it("renders a two-segment sequence on the first segment's frame grid across mixed rates", async () => {
    const mediaDir = await makeTempDir("ave-seq-media-");
    const aveHome = await makeTempDir("ave-seq-home-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);

    const daemon = await AveDaemon.create({ aveHome });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "seq-proj-1", title: "Mixed-rate sequence" });

    const upload = async (file: string, requestId: string): Promise<SourceAsset> => {
      const bytes = await readFile(path.join(mediaDir, file));
      const importer = new SourceImport(
        project.projectId,
        {
          name: file,
          size: bytes.byteLength,
          type: "video/mp4",
          slice: (s = 0, e = bytes.byteLength) => ({
            arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
          }),
        },
        requestId,
      );
      return importer.transfer(createUploadChannels(client), sha256HexBrowserSafe);
    };
    const first = await upload("cfr_25fps_av.mp4", "seq-up-25");
    const second = await upload("cfr_30fps_av.mp4", "seq-up-30");
    const analyze = async (assetId: string, requestId: string) => {
      const created = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
        requestId,
        projectId: project.projectId,
        assetId,
      });
      return waitForJobTerminal(client, project.projectId, created.job.jobId, ["completed"]);
    };
    await analyze(first.assetId, "seq-an-25");
    await analyze(second.assetId, "seq-an-30");

    const snap = await client.getProject(project.projectId);
    const ref = (asset: SourceAsset, index: number) => {
      const video = asset.streams.find((stream) => stream.kind === "video")!;
      return {
        opId: `trim-seq-${index}`,
        order: String(index),
        trackId: "v1" as const,
        clipId: `clip-seq-${index}`,
        source: {
          assetId: asset.assetId,
          assetContentHash: asset.original.sha256,
          streamUid: video.streamUid,
          probeRevision: "1",
        },
      };
    };
    // 2.0 s @25 fps (50 frames) + 1.4 s @30 fps (42 source frames, 35 on the 25 fps grid).
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snap.revision,
      baseAssetManifestHash: snap.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "Mixed-rate two-segment sequence",
      trimOperations: [
        {
          ...ref(first, 1),
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
        },
        {
          ...ref(second, 2),
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "7", den: "5" } },
          recordRange: { start: { num: "2", den: "1" }, duration: { num: "7", den: "5" } },
        },
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };

    // The daemon rejects a segment that is not a whole number of frames on the grid.
    await expect(
      client.submitPlan({
        requestId: "seq-plan-bad",
        runId: "seq-run-bad",
        toolCallId: "seq-tc-bad",
        draft: {
          ...draft,
          trimOperations: [
            draft.trimOperations[0]!,
            {
              ...draft.trimOperations[1]!,
              sourceRange: { start: { num: "0", den: "1" }, duration: { num: "3", den: "2" } },
              recordRange: { start: { num: "2", den: "1" }, duration: { num: "3", den: "2" } },
            },
          ],
        },
      }),
    ).rejects.toThrow(/frame grid/);

    const { approval } = await client.submitPlan({
      requestId: "seq-plan-1",
      runId: "seq-run-1",
      toolCallId: "seq-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "seq-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snap.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "seq-job-1",
      projectId: project.projectId,
      approvalId: approval.approvalId,
      grantId: decided.grant!.grantId,
      expectedRevision: snap.revision,
    });
    const previewDone = await waitForJobTerminal(
      client,
      project.projectId,
      jobRes.job.jobId,
      ["awaiting_review"],
    );
    const preview = previewDone.artifacts.find((artifact) => artifact.kind === "candidate")!;
    const downloaded = await downloadArtifactBytes(
      client,
      { projectId: project.projectId, assetId: preview.artifactId, revision: preview.revision },
      sha256HexBrowserSafe,
    );
    const previewPath = path.join(mediaDir, "sequence-preview.mp4");
    await writeFile(previewPath, downloaded.bytes);
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-count_frames", "-select_streams", "v:0",
      "-show_entries", "stream=avg_frame_rate,nb_read_frames,time_base",
      "-show_entries", "format=duration", "-of", "json", previewPath,
    ]);
    const probed = JSON.parse(stdout) as {
      format: { duration: string };
      streams: Array<{ avg_frame_rate: string; nb_read_frames: string; time_base: string }>;
    };
    // 85 frames on the 25 fps grid: the 30 fps segment was conformed, not appended raw.
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("85");
    expect(Number(probed.format.duration)).toBeCloseTo(3.4, 3);
    await execFileAsync("ffmpeg", ["-v", "error", "-xerror", "-i", previewPath, "-f", "null", "-"]);
    client.close();
  }, 60_000);

  it("renders a crossfade that ends on the cut and keeps the program duration exact", async () => {
    const mediaDir = await makeTempDir("ave-fade-media-");
    const aveHome = await makeTempDir("ave-fade-home-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);

    const daemon = await AveDaemon.create({ aveHome });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "fade-proj-1", title: "Crossfade" });
    const bytes = await readFile(path.join(mediaDir, "cfr_25fps_av.mp4"));
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "cfr_25fps_av.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "fade-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "fade-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const snap = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const segment = (
      index: number,
      sourceStart: string,
      duration: { num: string; den: string },
      recordStart: string,
    ) => ({
      opId: `trim-fade-${index}`,
      order: String(index),
      trackId: "v1" as const,
      clipId: `clip-fade-${index}`,
      source: {
        assetId: asset.assetId,
        assetContentHash: asset.original.sha256,
        streamUid: video.streamUid,
        probeRevision: "1",
      },
      sourceRange: { start: { num: sourceStart, den: "1" }, duration },
      recordRange: { start: { num: recordStart, den: "1" }, duration },
    });
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snap.revision,
      baseAssetManifestHash: snap.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "Two segments, 0.4 s crossfade",
      trimOperations: [
        segment(1, "0", { num: "2", den: "1" }, "0"),
        segment(2, "1", { num: "8", den: "5" }, "2"),
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [
        {
          opId: "tr-fade-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-fade-2",
          leftClipId: "clip-fade-1",
          rightClipId: "clip-fade-2",
          kind: "crossfade",
          duration: { num: "2", den: "5" },
        },
      ],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };

    const { approval } = await client.submitPlan({
      requestId: "fade-plan-1",
      runId: "fade-run-1",
      toolCallId: "fade-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "fade-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snap.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "fade-job-1",
      projectId: project.projectId,
      approvalId: approval.approvalId,
      grantId: decided.grant!.grantId,
      expectedRevision: snap.revision,
    });
    const done = await waitForJobTerminal(client, project.projectId, jobRes.job.jobId, [
      "awaiting_review",
    ]);
    const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
    const downloaded = await downloadArtifactBytes(
      client,
      { projectId: project.projectId, assetId: candidate.artifactId, revision: candidate.revision },
      sha256HexBrowserSafe,
    );
    const outPath = path.join(mediaDir, "crossfade-preview.mp4");
    await writeFile(outPath, downloaded.bytes);
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-count_frames", "-select_streams", "v:0",
      "-show_entries", "stream=avg_frame_rate,nb_read_frames",
      "-show_entries", "format=duration", "-of", "json", outPath,
    ]);
    const probed = JSON.parse(stdout) as {
      format: { duration: string };
      streams: Array<{ avg_frame_rate: string; nb_read_frames: string }>;
    };
    // 2.0 s + 1.6 s − 0.4 s = 3.2 s, i.e. 80 frames on the 25 fps grid.
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("80");
    expect(Number(probed.format.duration)).toBeCloseTo(3.2, 3);
    await execFileAsync("ffmpeg", ["-v", "error", "-xerror", "-i", outPath, "-f", "null", "-"]);
    client.close();
  }, 60_000);

  it("mutes one sequence clip's audio while the other segment keeps its level", async () => {
    const mediaDir = await makeTempDir("ave-mute-media-");
    const aveHome = await makeTempDir("ave-mute-home-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);

    const daemon = await AveDaemon.create({ aveHome });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "mute-proj-1", title: "Clip mute" });
    const bytes = await readFile(path.join(mediaDir, "cfr_25fps_av.mp4"));
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "cfr_25fps_av.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "mute-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "mute-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const snap = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const audio = asset.streams.find((stream) => stream.kind === "audio")!;
    const source = {
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid: video.streamUid,
      probeRevision: "1",
    };
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snap.revision,
      baseAssetManifestHash: snap.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "Keep the first segment audible, mute the second",
      trimOperations: [
        {
          opId: "trim-mute-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-mute-1",
          source,
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
        },
        {
          opId: "trim-mute-2",
          order: "2",
          trackId: "v1",
          clipId: "clip-mute-2",
          source,
          sourceRange: { start: { num: "1", den: "1" }, duration: { num: "7", den: "5" } },
          recordRange: { start: { num: "2", den: "1" }, duration: { num: "7", den: "5" } },
        },
      ],
      transformOperations: [],
      audioOperations: [
        {
          opId: "audio-mute-2",
          order: "2",
          trackId: "v1",
          clipId: "clip-mute-2",
          source: { ...source, streamUid: audio.streamUid },
          sourceRange: { start: { num: "1", den: "1" }, duration: { num: "7", den: "5" } },
          recordRange: { start: { num: "2", den: "1" }, duration: { num: "7", den: "5" } },
          gainMilli: "0",
          mute: true,
        },
      ],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };

    // A gain far outside a mixer's range is refused before it reaches the encoder.
    await expect(
      client.submitPlan({
        requestId: "mute-plan-bad",
        runId: "mute-run-bad",
        toolCallId: "mute-tc-bad",
        draft: {
          ...draft,
          audioOperations: [{ ...draft.audioOperations[0]!, gainMilli: "99000" }],
        },
      }),
    ).rejects.toThrow(/60 dB/);

    const { approval } = await client.submitPlan({
      requestId: "mute-plan-1",
      runId: "mute-run-1",
      toolCallId: "mute-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "mute-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snap.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "mute-job-1",
      projectId: project.projectId,
      approvalId: approval.approvalId,
      grantId: decided.grant!.grantId,
      expectedRevision: snap.revision,
    });
    const done = await waitForJobTerminal(client, project.projectId, jobRes.job.jobId, [
      "awaiting_review",
    ]);
    const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
    const downloaded = await downloadArtifactBytes(
      client,
      { projectId: project.projectId, assetId: candidate.artifactId, revision: candidate.revision },
      sha256HexBrowserSafe,
    );
    const outPath = path.join(mediaDir, "clip-mute-preview.mp4");
    await writeFile(outPath, downloaded.bytes);

    const meanVolume = async (from: string, seconds: string) => {
      const { stderr } = await execFileAsync("ffmpeg", [
        "-nostdin", "-hide_banner", "-ss", from, "-t", seconds, "-i", outPath,
        "-map", "0:a:0", "-af", "volumedetect", "-f", "null", "-",
      ]);
      const value = /mean_volume:\s*(-?[0-9.]+|-inf) dB/.exec(stderr)?.[1];
      return value === undefined ? null : value === "-inf" ? -Infinity : Number(value);
    };
    // The first segment still carries the 440 Hz tone — the measurement has teeth.
    const head = await meanVolume("0.2", "1.5");
    expect(head).not.toBeNull();
    expect(head!).toBeGreaterThan(-40);
    // The muted second segment is digital silence, and the program length is untouched.
    const tail = await meanVolume("2.2", "1");
    expect(tail).not.toBeNull();
    expect(tail!).toBeLessThan(-60);
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-count_frames", "-select_streams", "v:0",
      "-show_entries", "stream=avg_frame_rate,nb_read_frames",
      "-show_entries", "format=duration", "-of", "json", outPath,
    ]);
    const probed = JSON.parse(stdout) as {
      format: { duration: string };
      streams: Array<{ avg_frame_rate: string; nb_read_frames: string }>;
    };
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("85");
    expect(Number(probed.format.duration)).toBeCloseTo(3.4, 3);
    client.close();
  }, 60_000);

  it("applies the A1 strip once to the mixed program: a −12 dB fader and a mute", async () => {
    const mediaDir = await makeTempDir("ave-atrack-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);

    const daemon = await AveDaemon.create({ aveHome: mediaDir });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "atrack-proj-1", title: "Track audio" });
    const bytes = await readFile(path.join(mediaDir, "cfr_25fps_av.mp4"));
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "cfr_25fps_av.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "atrack-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "atrack-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const source = {
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid: video.streamUid,
      probeRevision: "1",
    };
    const segment = (index: number, start: string, duration: Rational) => ({
      opId: `trim-atrack-${index}`,
      order: String(index),
      trackId: "v1" as const,
      clipId: `clip-atrack-${index}`,
      source,
      sourceRange: { start: { num: "0", den: "1" }, duration },
      recordRange: { start: { num: start, den: "1" }, duration },
    });

    const render = async (
      tag: string,
      audioTrackOperations?: EditPlanDraftV1["audioTrackOperations"],
    ) => {
      const snapshot = await client.getProject(project.projectId);
      const draft: EditPlanDraftV1 = {
        schemaVersion: "video.edit-plan/v1",
        projectId: project.projectId,
        baseTimelineRevision: snapshot.revision,
        baseAssetManifestHash: snapshot.baseAssetManifestHash,
        preferredDeterministicBackendId: "ffmpeg",
        intent: `A1 strip ${tag}`,
        trimOperations: [
          segment(1, "0", { num: "2", den: "1" }),
          segment(2, "2", { num: "7", den: "5" }),
        ],
        transformOperations: [],
        audioOperations: [],
        ...(audioTrackOperations ? { audioTrackOperations } : {}),
        transitionOperations: [],
        subtitleOperations: [],
        generationRequests: [],
        qaRequirements: [],
        externalDestinations: [],
        maxCostMicros: "0",
      };
      const { approval } = await client.submitPlan({
        requestId: `atrack-plan-${tag}`,
        runId: `atrack-run-${tag}`,
        toolCallId: `atrack-tc-${tag}`,
        draft,
      });
      const decided = await client.decideApproval({
        requestId: `atrack-dec-${tag}`,
        approvalId: approval.approvalId,
        expectedRevision: snapshot.revision,
        decision: "approve",
      });
      const jobRes = await client.createJob({
        requestId: `atrack-job-${tag}`,
        projectId: project.projectId,
        approvalId: approval.approvalId,
        grantId: decided.grant!.grantId,
        expectedRevision: snapshot.revision,
      });
      const done = await waitForJobTerminal(client, project.projectId, jobRes.job.jobId, [
        "awaiting_review",
      ]);
      const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
      const downloaded = await downloadArtifactBytes(
        client,
        {
          projectId: project.projectId,
          assetId: candidate.artifactId,
          revision: candidate.revision,
        },
        sha256HexBrowserSafe,
      );
      const outPath = path.join(mediaDir, `atrack-${tag}.mp4`);
      await writeFile(outPath, downloaded.bytes);
      return outPath;
    };

    const measure = async (file: string) => {
      const { stderr } = await execFileAsync("ffmpeg", [
        "-nostdin",
        "-hide_banner",
        "-i",
        file,
        "-map",
        "0:a:0",
        "-af",
        "volumedetect",
        "-f",
        "null",
        "-",
      ]);
      const read = (key: string) => {
        const raw = new RegExp(`${key}:\\s*(-?[0-9.]+|-inf) dB`).exec(stderr)?.[1];
        return raw === undefined ? null : raw === "-inf" ? -Infinity : Number(raw);
      };
      return { mean: read("mean_volume"), max: read("max_volume") };
    };

    const baselinePath = await render("baseline");
    const faderPath = await render("fader", [
      { opId: "atrack-1", order: "1", trackId: "v1", gainMilli: "-12000", mute: false },
    ]);
    const mutedPath = await render("muted", [
      { opId: "atrack-1", order: "1", trackId: "v1", gainMilli: "0", mute: true },
    ]);

    const baseline = await measure(baselinePath);
    const fader = await measure(faderPath);
    const muted = await measure(mutedPath);
    // The strip is a real fader: the mixed program drops by the requested gain.
    expect(baseline.mean).not.toBeNull();
    expect(baseline.mean!).toBeGreaterThan(-40);
    expect(fader.mean).not.toBeNull();
    expect(baseline.mean! - fader.mean!).toBeGreaterThan(10.5);
    expect(baseline.mean! - fader.mean!).toBeLessThan(13.5);
    // A muted strip silences the whole program, not just the segments it names.
    expect(muted.max!).toBeLessThan(-60);
    // And the track stage changes loudness only: the timeline is the plan's 3.4 s.
    const { stdout } = await execFileAsync("ffprobe", [
      "-v",
      "error",
      "-count_frames",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=avg_frame_rate,nb_read_frames",
      "-show_entries",
      "format=duration",
      "-of",
      "json",
      mutedPath,
    ]);
    const probed = JSON.parse(stdout) as {
      format: { duration: string };
      streams: Array<{ avg_frame_rate: string; nb_read_frames: string }>;
    };
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("85");
    expect(Number(probed.format.duration)).toBeCloseTo(3.4, 3);
    client.close();
  }, 120_000);

  it("encodes the final render at the authored quality tier", async () => {
    const mediaDir = await makeTempDir("ave-quality-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);

    const daemon = await AveDaemon.create({ aveHome: mediaDir });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "q-proj-1", title: "Quality" });
    const bytes = await readFile(path.join(mediaDir, "cfr_25fps_av.mp4"));
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "cfr_25fps_av.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "q-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "q-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const snapshot = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const range = (start: string, duration: string) => ({
      start: { num: start, den: "1" },
      duration: { num: duration, den: "1" },
    });
    /** Run one plan all the way to a reviewed final render and report its bytes. */
    const finalize = async (quality: "high" | "light", tag: string) => {
      const draft: EditPlanDraftV1 = {
        schemaVersion: "video.edit-plan/v1",
        projectId: project.projectId,
        baseTimelineRevision: snapshot.revision,
        baseAssetManifestHash: snapshot.baseAssetManifestHash,
        preferredDeterministicBackendId: "ffmpeg",
        intent: `画质 ${quality}`,
        outputQuality: quality,
        trimOperations: [
          {
            opId: "trim-q-1",
            order: "1",
            trackId: "v1",
            clipId: "clip-q-1",
            source: {
              assetId: asset.assetId,
              assetContentHash: asset.original.sha256,
              streamUid: video.streamUid,
              probeRevision: "1",
            },
            sourceRange: range("0", "2"),
            recordRange: range("0", "2"),
          },
        ],
        transformOperations: [],
        audioOperations: [],
        transitionOperations: [],
        subtitleOperations: [],
        generationRequests: [],
        qaRequirements: [],
        externalDestinations: [],
        maxCostMicros: "0",
      };
      const { approval } = await client.submitPlan({
        requestId: `q-plan-${tag}`,
        runId: `q-run-${tag}`,
        toolCallId: `q-tc-${tag}`,
        draft,
      });
      const decided = await client.decideApproval({
        requestId: `q-dec-${tag}`,
        approvalId: approval.approvalId,
        expectedRevision: snapshot.revision,
        decision: "approve",
      });
      const previewJob = await client.createJob({
        requestId: `q-job-prev-${tag}`,
        projectId: project.projectId,
        approvalId: approval.approvalId,
        grantId: decided.grant!.grantId,
        expectedRevision: snapshot.revision,
      });
      await waitForJobTerminal(client, project.projectId, previewJob.job.jobId, ["awaiting_review"]);

      const afterPreview = await client.getProject(project.projectId);
      const finalApproval = afterPreview.approvals.find(
        (a) => a.purpose === "final" && a.status === "pending",
      )!;
      const finalDecided = await client.decideApproval({
        requestId: `q-dec-final-${tag}`,
        approvalId: finalApproval.approvalId,
        expectedRevision: snapshot.revision,
        decision: "approve",
      });
      const finalJob = await client.createJob({
        requestId: `q-job-final-${tag}`,
        projectId: project.projectId,
        approvalId: finalApproval.approvalId,
        grantId: finalDecided.grant!.grantId,
        expectedRevision: snapshot.revision,
      });
      const done = await waitForJobTerminal(client, project.projectId, finalJob.job.jobId, [
        "awaiting_delivery_approval",
      ]);
      return done.artifacts.find((artifact) => artifact.kind === "candidate")!;
    };

    const high = await finalize("high", "high");
    const light = await finalize("light", "light");
    // Same frames, same duration — the tier only spends bits.
    const highBytes = Number(high.blob.bytes);
    const lightBytes = Number(light.blob.bytes);
    expect(highBytes).toBeGreaterThan(0);
    expect(lightBytes).toBeGreaterThan(0);
    // CRF 18 against CRF 28 on two seconds of noise-like test footage: the
    // light tier has to come out meaningfully smaller, or the tier is not
    // reaching the encoder at all.
    expect(lightBytes).toBeLessThan(highBytes * 0.8);
    client.close();
  }, 180_000);

  it("mixes a dissolve at one cut with a hard cut at the next", async () => {
    const mediaDir = await makeTempDir("ave-mixcut-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);

    const daemon = await AveDaemon.create({ aveHome: mediaDir });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "mix-proj-1", title: "Mixed cuts" });
    const bytes = await readFile(path.join(mediaDir, "cfr_25fps_av.mp4"));
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "cfr_25fps_av.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "mix-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "mix-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const snapshot = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const source = {
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid: video.streamUid,
      probeRevision: "1",
    };
    const one = { num: "1", den: "1" };
    // Three one-second shots tiled from zero; only the second cut dissolves.
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "一处转场一处硬切",
      trimOperations: [1, 2, 3].map((index) => ({
        opId: `trim-mix-${index}`,
        order: String(index),
        trackId: "v1" as const,
        clipId: `clip-mix-${index}`,
        source,
        sourceRange: { start: { num: String(index - 1), den: "1" }, duration: one },
        recordRange: { start: { num: String(index - 1), den: "1" }, duration: one },
      })),
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [
        {
          opId: "tr-mix-2",
          order: "2",
          trackId: "v1",
          clipId: "clip-mix-3",
          leftClipId: "clip-mix-2",
          rightClipId: "clip-mix-3",
          kind: "crossfade",
          duration: { num: "2", den: "5" },
        },
      ],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };
    const { approval } = await client.submitPlan({
      requestId: "mix-plan-1",
      runId: "mix-run-1",
      toolCallId: "mix-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "mix-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "mix-job-1",
      projectId: project.projectId,
      approvalId: approval.approvalId,
      grantId: decided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const done = await waitForJobTerminal(client, project.projectId, jobRes.job.jobId, [
      "awaiting_review",
    ]);
    const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
    const downloaded = await downloadArtifactBytes(
      client,
      { projectId: project.projectId, assetId: candidate.artifactId, revision: candidate.revision },
      sha256HexBrowserSafe,
    );
    const outPath = path.join(mediaDir, "mixed-cuts.mp4");
    await writeFile(outPath, downloaded.bytes);

    // 1 + 1 + 1 − 0.4 = 2.6 s of program: one dissolve shortens the timeline,
    // the hard cut before it does not.
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-count_frames", "-select_streams", "v:0",
      "-show_entries", "stream=avg_frame_rate,nb_read_frames",
      "-show_entries", "format=duration", "-of", "json", outPath,
    ]);
    const probed = JSON.parse(stdout) as {
      format: { duration: string };
      streams: Array<{ avg_frame_rate: string; nb_read_frames: string }>;
    };
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("65");
    expect(Number(probed.format.duration)).toBeCloseTo(2.6, 2);
    // The whole program still decodes: the hard cut concatenates while the
    // dissolve crossfades its own pair.
    await execFileAsync("ffmpeg", ["-v", "error", "-xerror", "-i", outPath, "-f", "null", "-"]);
    client.close();
  }, 120_000);

  it("fades one clip's picture and sound in and out on the approved lengths", async () => {
    const mediaDir = await makeTempDir("ave-fade-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);

    const daemon = await AveDaemon.create({ aveHome: mediaDir });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "fade-proj-1", title: "Fades" });
    const bytes = await readFile(path.join(mediaDir, "cfr_25fps_av.mp4"));
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "cfr_25fps_av.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "fade-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "fade-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const snapshot = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const audio = asset.streams.find((stream) => stream.kind === "audio")!;
    const range = (start: string, duration: string) => ({
      start: { num: start, den: "1" },
      duration: { num: duration, den: "1" },
    });
    // 2.0 s shot, faded in for 1.0 s and out for 0.5 s — the same pair on the
    // picture (trim) and on the sound (audio operation).
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "淡入淡出",
      trimOperations: [
        {
          opId: "trim-fade-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-fade-1",
          source: {
            assetId: asset.assetId,
            assetContentHash: asset.original.sha256,
            streamUid: video.streamUid,
            probeRevision: "1",
          },
          sourceRange: range("0", "2"),
          recordRange: range("0", "2"),
          fadeIn: { num: "1", den: "1" },
          fadeOut: { num: "1", den: "2" },
        },
      ],
      transformOperations: [],
      audioOperations: [
        {
          opId: "audio-fade-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-fade-1",
          source: {
            assetId: asset.assetId,
            assetContentHash: asset.original.sha256,
            streamUid: audio.streamUid,
            probeRevision: "1",
          },
          sourceRange: range("0", "2"),
          recordRange: range("0", "2"),
          gainMilli: "0",
          mute: false,
          fadeIn: { num: "1", den: "1" },
          fadeOut: { num: "1", den: "2" },
        },
      ],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };
    const { approval } = await client.submitPlan({
      requestId: "fade-plan-1",
      runId: "fade-run-1",
      toolCallId: "fade-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "fade-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "fade-job-1",
      projectId: project.projectId,
      approvalId: approval.approvalId,
      grantId: decided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const done = await waitForJobTerminal(client, project.projectId, jobRes.job.jobId, [
      "awaiting_review",
    ]);
    const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
    const downloaded = await downloadArtifactBytes(
      client,
      { projectId: project.projectId, assetId: candidate.artifactId, revision: candidate.revision },
      sha256HexBrowserSafe,
    );
    const outPath = path.join(mediaDir, "fade-preview.mp4");
    await writeFile(outPath, downloaded.bytes);

    /** Mean luma of the whole preview frame at one timestamp. */
    const lumaAt = async (seconds: number) => {
      const { stdout } = await execFileAsync("ffmpeg", [
        "-v", "info", "-nostdin", "-y",
        "-ss", String(seconds), "-i", outPath,
        "-vf", "signalstats,metadata=mode=print:file=-",
        "-frames:v", "1", "-an", "-f", "null", "-",
      ]);
      return Number(/lavfi\.signalstats\.YAVG=([0-9.]+)/.exec(stdout)?.[1]);
    };
    /** Mean audio level of a window, in dBFS. */
    const meanDb = async (seconds: number, duration: number) => {
      const { stderr } = await execFileAsync("ffmpeg", [
        "-v", "info", "-nostdin", "-y",
        "-ss", String(seconds), "-t", String(duration), "-i", outPath,
        "-af", "volumedetect", "-vn", "-f", "null", "-",
      ]);
      return Number(/mean_volume:\s*(-?[0-9.]+) dB/.exec(stderr)?.[1]);
    };

    // Picture: the first frame is almost black, the middle is the full sample.
    const head = await lumaAt(0.04);
    const middle = await lumaAt(1.2);
    expect(head).toBeLessThan(middle - 30);
    // … and the tail ramps back down: 1.9 s is inside the 0.5 s fade-out.
    const tail = await lumaAt(1.9);
    expect(tail).toBeLessThan(middle - 10);
    // Sound: the first 0.2 s is far quieter than the middle, by the same ramp.
    const headDb = await meanDb(0, 0.2);
    const middleDb = await meanDb(1.2, 0.5);
    expect(middleDb - headDb).toBeGreaterThan(6);

    // A fade is pixels and samples only: the approved timeline is untouched.
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-count_frames", "-select_streams", "v:0",
      "-show_entries", "stream=avg_frame_rate,nb_read_frames",
      "-show_entries", "format=duration", "-of", "json", outPath,
    ]);
    const probed = JSON.parse(stdout) as {
      format: { duration: string };
      streams: Array<{ avg_frame_rate: string; nb_read_frames: string }>;
    };
    expect(probed.streams[0]!.nb_read_frames).toBe("50");
    expect(Number(probed.format.duration)).toBeCloseTo(2, 3);
    client.close();
  }, 120_000);

  it("composites a v2 overlay at its corner offsets and ramps its alpha at the edges", async () => {
    const mediaDir = await makeTempDir("ave-overlay-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);
    // A flat white card: any pixel of it reads far above the golden sample's
    // ~96 luma, so "is the overlay here" is a brightness question, not a guess.
    await execFileAsync("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "color=c=white:s=160x90:r=25",
      "-t", "1.5", "-c:v", "libx264", "-pix_fmt", "yuv420p",
      path.join(mediaDir, "white.mp4"),
    ]);

    const daemon = await AveDaemon.create({ aveHome: mediaDir });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "ov-proj-1", title: "Overlay" });

    const importAsset = async (file: string, requestId: string) => {
      const bytes = await readFile(path.join(mediaDir, file));
      const asset = await new SourceImport(
        project.projectId,
        {
          name: file,
          size: bytes.byteLength,
          type: "video/mp4",
          slice: (s = 0, e = bytes.byteLength) => ({
            arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
          }),
        },
        requestId,
      ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
      const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
        requestId: `${requestId}-an`,
        projectId: project.projectId,
        assetId: asset.assetId,
      });
      await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);
      const video = asset.streams.find((stream) => stream.kind === "video")!;
      return {
        asset,
        source: {
          assetId: asset.assetId,
          assetContentHash: asset.original.sha256,
          streamUid: video.streamUid,
          probeRevision: "1",
        },
      };
    };

    const base = await importAsset("cfr_25fps_av.mp4", "ov-up-base");
    const card = await importAsset("white.mp4", "ov-up-card");
    const snapshot = await client.getProject(project.projectId);

    // v1: 2.0 s of the sample. v2: the white card scaled to 160x90 and pinned to
    // the bottom-right corner (160,90) — that is the quadrant the overlay must
    // cover and nothing else — appearing at 0.6 s for one second.
    const range = (start: string, duration: string) => ({
      start: { num: start, den: "1" },
      duration: { num: duration, den: "1" },
    });
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "画中画",
      trimOperations: [
        {
          opId: "trim-base",
          order: "1",
          trackId: "v1",
          clipId: "clip-base",
          source: base.source,
          sourceRange: range("0", "2"),
          recordRange: range("0", "2"),
        },
        {
          opId: "trim-overlay-1",
          order: "1",
          trackId: "v2",
          clipId: "clip-overlay-1",
          source: card.source,
          sourceRange: range("0", "1"),
          recordRange: { start: { num: "3", den: "5" }, duration: range("0", "1").duration },
          overlayX: "160",
          overlayY: "90",
          // FilmCraft's opacity effect on an overlay clip: the card ramps its alpha
          // in (0.4 s) and out (0.2 s) instead of popping on and off.
          fadeIn: { num: "2", den: "5" },
          fadeOut: { num: "1", den: "5" },
        },
      ],
      transformOperations: [
        {
          opId: "transform-overlay-1",
          order: "1",
          trackId: "v2",
          clipId: "clip-overlay-1",
          source: card.source,
          sourceRange: range("0", "1"),
          recordRange: { start: { num: "3", den: "5" }, duration: range("0", "1").duration },
          crop: { x: "0", y: "0", width: "0", height: "0" },
          scale: { width: "160", height: "90" },
          rotationDegrees: "0",
        },
      ],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };
    const { approval } = await client.submitPlan({
      requestId: "ov-plan-1",
      runId: "ov-run-1",
      toolCallId: "ov-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "ov-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "ov-job-1",
      projectId: project.projectId,
      approvalId: approval.approvalId,
      grantId: decided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const done = await waitForJobTerminal(client, project.projectId, jobRes.job.jobId, [
      "awaiting_review",
    ]);
    const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
    const downloaded = await downloadArtifactBytes(
      client,
      { projectId: project.projectId, assetId: candidate.artifactId, revision: candidate.revision },
      sha256HexBrowserSafe,
    );
    const outPath = path.join(mediaDir, "overlay-preview.mp4");
    await writeFile(outPath, downloaded.bytes);

    /** Mean luma inside one quadrant of the 640x360 preview at one timestamp. */
    const quadrantAvg = async (seconds: number, x: "left" | "right", y: "top" | "bottom") => {
      const crop = `crop=iw/2:ih/2:${x === "left" ? "0" : "iw/2"}:${y === "top" ? "0" : "ih/2"}`;
      const { stdout } = await execFileAsync("ffmpeg", [
        "-v", "info", "-nostdin", "-y",
        "-ss", String(seconds), "-i", outPath,
        "-vf", `${crop},signalstats,metadata=mode=print:file=-`,
        "-frames:v", "1", "-an", "-f", "null", "-",
      ]);
      const match = /lavfi\.signalstats\.YAVG=([0-9.]+)/.exec(stdout);
      return Number(match?.[1]);
    };

    // 0.2 s is before the overlay starts: the quadrant is still base picture.
    const before = await quadrantAvg(0.2, "right", "bottom");
    expect(before).toBeLessThan(160);
    // The card runs 0.6–1.6 s with a 0.4 s alpha ramp in and a 0.2 s ramp out, so
    // the quadrant climbs: barely started, half way, then fully white.
    const rampingIn = await quadrantAvg(0.7, "right", "bottom");
    const nearlyIn = await quadrantAvg(0.9, "right", "bottom");
    const overlayOn = await quadrantAvg(1.2, "right", "bottom");
    expect(rampingIn).toBeGreaterThan(before);
    expect(nearlyIn).toBeGreaterThan(rampingIn + 20);
    expect(nearlyIn).toBeGreaterThan(180);
    expect(overlayOn).toBeGreaterThan(200);
    // While the card is fully on, the other three quadrants are untouched base.
    expect(await quadrantAvg(1.2, "left", "top")).toBeLessThan(160);
    expect(await quadrantAvg(1.2, "right", "top")).toBeLessThan(160);
    expect(await quadrantAvg(1.2, "left", "bottom")).toBeLessThan(160);
    // Half way through the out-ramp the card is translucent again — an alpha fade
    // dims the *card*, it does not throw a black rectangle over the picture.
    const rampingOut = await quadrantAvg(1.5, "right", "bottom");
    expect(rampingOut).toBeLessThan(overlayOn - 20);
    expect(rampingOut).toBeGreaterThan(before);
    // 1.8 s is past the overlay's end: the same quadrant is base again, and the
    // main track was never cut short by the overlay.
    const overlayOff = await quadrantAvg(1.8, "right", "bottom");
    expect(overlayOff).toBeLessThan(160);
    expect(overlayOn - overlayOff).toBeGreaterThan(60);

    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-count_frames", "-select_streams", "v:0",
      "-show_entries", "stream=width,height,avg_frame_rate,nb_read_frames",
      "-show_entries", "format=duration", "-of", "json", outPath,
    ]);
    const probed = JSON.parse(stdout) as {
      format: { duration: string };
      streams: Array<{ width: number; height: number; avg_frame_rate: string; nb_read_frames: string }>;
    };
    expect(probed.streams[0]!.width).toBe(640);
    expect(probed.streams[0]!.height).toBe(360);
    expect(probed.streams[0]!.nb_read_frames).toBe("50");
    expect(Number(probed.format.duration)).toBeCloseTo(2, 3);
    client.close();
  }, 120_000);

  it("delivers the final render at the authored output frame", async () => {
    const mediaDir = await makeTempDir("ave-outframe-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);

    const daemon = await AveDaemon.create({ aveHome: mediaDir });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "of-proj-1", title: "Output frame" });
    const bytes = await readFile(path.join(mediaDir, "cfr_25fps_av.mp4"));
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "cfr_25fps_av.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "of-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "of-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const snapshot = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "指定成片尺寸",
      // The golden sample is 320x180; asking for 640x360 proves the authored
      // frame reaches the encoder instead of the first segment's geometry.
      outputFrame: { width: 640, height: 360 },
      trimOperations: [
        {
          opId: "trim-of-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-of-1",
          source: {
            assetId: asset.assetId,
            assetContentHash: asset.original.sha256,
            streamUid: video.streamUid,
            probeRevision: "1",
          },
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
        },
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };
    // Cell 641 is not encodeable at 4:2:0: the domain refuses it before any render.
    await expect(
      client.submitPlan({
        requestId: "of-plan-odd",
        runId: "of-run-odd",
        toolCallId: "of-tc-odd",
        draft: { ...draft, outputFrame: { width: 641, height: 360 } },
      }),
    ).rejects.toThrow(/even/);

    const { approval: previewApproval } = await client.submitPlan({
      requestId: "of-plan-1",
      runId: "of-run-1",
      toolCallId: "of-tc-1",
      draft,
    });
    const previewDecided = await client.decideApproval({
      requestId: "of-dec-prev",
      approvalId: previewApproval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const previewJob = await client.createJob({
      requestId: "of-job-prev",
      projectId: project.projectId,
      approvalId: previewApproval.approvalId,
      grantId: previewDecided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    await waitForJobTerminal(client, project.projectId, previewJob.job.jobId, ["awaiting_review"]);

    const afterPreview = await client.getProject(project.projectId);
    const finalApproval = afterPreview.approvals.find(
      (a) => a.purpose === "final" && a.status === "pending",
    )!;
    const finalDecided = await client.decideApproval({
      requestId: "of-dec-final",
      approvalId: finalApproval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const finalJob = await client.createJob({
      requestId: "of-job-final",
      projectId: project.projectId,
      approvalId: finalApproval.approvalId,
      grantId: finalDecided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    await waitForJobTerminal(client, project.projectId, finalJob.job.jobId, [
      "awaiting_delivery_approval",
    ]);
    // The final candidate is only readable through a review proxy, so the proof
    // comes from the delivered file: approve the export stage and probe it.
    const afterFinal = await client.getProject(project.projectId);
    const exportApproval = afterFinal.approvals.find(
      (a) => a.purpose === "export" && a.status === "pending",
    )!;
    const exportDecided = await client.decideApproval({
      requestId: "of-dec-export",
      approvalId: exportApproval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const exportJob = await client.createJob({
      requestId: "of-job-export",
      projectId: project.projectId,
      approvalId: exportApproval.approvalId,
      grantId: exportDecided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const exportDone = await waitForJobTerminal(client, project.projectId, exportJob.job.jobId, [
      "completed",
    ]);
    const verified = await client.verifyExport("of-verify-1", project.projectId, exportDone.jobId);
    expect(verified.verified).toBe(true);
    const delivered = exportDone.artifacts.find((artifact) => artifact.kind === "export")!;
    const downloaded = await downloadArtifactBytes(
      client,
      { projectId: project.projectId, assetId: delivered.artifactId, revision: delivered.revision },
      sha256HexBrowserSafe,
    );
    const outPath = path.join(mediaDir, "output-frame.mp4");
    await writeFile(outPath, downloaded.bytes);
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-count_frames", "-select_streams", "v:0",
      "-show_entries", "stream=width,height,avg_frame_rate,nb_read_frames",
      "-show_entries", "format=duration", "-of", "json", outPath,
    ]);
    const probed = JSON.parse(stdout) as {
      format: { duration: string };
      streams: Array<{ width: number; height: number; avg_frame_rate: string; nb_read_frames: string }>;
    };
    expect(probed.streams[0]!.width).toBe(640);
    expect(probed.streams[0]!.height).toBe(360);
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("50");
    expect(Number(probed.format.duration)).toBeCloseTo(2, 3);
    client.close();
  }, 120_000);

  it("fills the delivery frame when the plan asks for scaleToFill instead of letterboxing", async () => {
    const mediaDir = await makeTempDir("ave-scaling-");
    // A portrait source in a landscape frame is the case the knob exists for: the
    // picture either gets bars on both sides (scaleToFit) or is cropped to fill
    // the frame (scaleToFill). A flat white card makes the difference a single
    // number instead of a judgement call.
    const portrait = path.join(mediaDir, "portrait.mp4");
    await execFileAsync("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=c=white:s=160x320:r=25:d=1",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", portrait,
    ]);

    const daemon = await AveDaemon.create({ aveHome: mediaDir });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "sc-proj-1", title: "Output scaling" });
    const bytes = await readFile(portrait);
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "portrait.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "sc-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "sc-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const snapshot = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const draftFor = (scaling?: "scaleToFill"): EditPlanDraftV1 => ({
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: scaling ? "裁满画幅" : "信箱",
      ...(scaling ? { outputScaling: scaling } : {}),
      trimOperations: [
        {
          opId: "trim-sc-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-sc-1",
          source: {
            assetId: asset.assetId,
            assetContentHash: asset.original.sha256,
            streamUid: video.streamUid,
            probeRevision: "1",
          },
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "1", den: "1" } },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "1", den: "1" } },
        },
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    });

    /** Brightest luma in the left third of one preview, at one timestamp. */
    const leftThirdMax = async (bytesOut: Uint8Array, tag: string) => {
      const file = path.join(mediaDir, `${tag}-preview.mp4`);
      await writeFile(file, bytesOut);
      const { stdout } = await execFileAsync("ffmpeg", [
        "-v", "info", "-nostdin", "-y", "-ss", "0.4", "-i", file,
        "-vf", "crop=iw/3:ih:0:0,signalstats,metadata=mode=print:file=-",
        "-frames:v", "1", "-an", "-f", "null", "-",
      ]);
      return Number(/lavfi\.signalstats\.YMAX=([0-9.]+)/.exec(stdout)?.[1]);
    };

    const previewBytes = async (scaling?: "scaleToFill") => {
      const { approval } = await client.submitPlan({
        requestId: `sc-plan-${scaling ?? "fit"}`,
        runId: `sc-run-${scaling ?? "fit"}`,
        toolCallId: `sc-tc-${scaling ?? "fit"}`,
        draft: draftFor(scaling),
      });
      const decided = await client.decideApproval({
        requestId: `sc-dec-${scaling ?? "fit"}`,
        approvalId: approval.approvalId,
        expectedRevision: snapshot.revision,
        decision: "approve",
      });
      const job = await client.createJob({
        requestId: `sc-job-${scaling ?? "fit"}`,
        projectId: project.projectId,
        approvalId: approval.approvalId,
        grantId: decided.grant!.grantId,
        expectedRevision: snapshot.revision,
      });
      const done = await waitForJobTerminal(client, project.projectId, job.job.jobId, [
        "awaiting_review",
      ]);
      const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
      const downloaded = await downloadArtifactBytes(
        client,
        { projectId: project.projectId, assetId: candidate.artifactId, revision: candidate.revision },
        sha256HexBrowserSafe,
      );
      return downloaded.bytes;
    };

    // scaleToFit (and an absent field): the 160x320 picture becomes a 180x360 band
    // in the middle of the 640x360 proxy, so the left third is bare black.
    expect(await leftThirdMax(await previewBytes(), "fit")).toBeLessThan(40);
    // scaleToFill: the same picture is blown up to 640x1280 and cropped to the
    // proxy, so the white card reaches the left edge.
    expect(await leftThirdMax(await previewBytes("scaleToFill"), "fill")).toBeGreaterThan(150);
    client.close();
  }, 120_000);

  it("honours an authored transition length and refuses one that is not whole frames", async () => {
    const mediaDir = await makeTempDir("ave-trdur-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);

    const daemon = await AveDaemon.create({ aveHome: mediaDir });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "trdur-proj-1", title: "Transition length" });
    const bytes = await readFile(path.join(mediaDir, "cfr_25fps_av.mp4"));
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "cfr_25fps_av.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "trdur-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "trdur-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const snapshot = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const source = {
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid: video.streamUid,
      probeRevision: "1",
    };
    const segment = (index: number, start: Rational, duration: Rational) => ({
      opId: `trim-trdur-${index}`,
      order: String(index),
      trackId: "v1" as const,
      clipId: `clip-trdur-${index}`,
      source,
      sourceRange: { start: { num: "0", den: "1" }, duration },
      recordRange: { start, duration },
    });
    const withTransition = (duration: Rational): EditPlanDraftV1 => ({
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "自定转场时长",
      trimOperations: [
        segment(1, { num: "0", den: "1" }, { num: "2", den: "1" }),
        segment(2, { num: "2", den: "1" }, { num: "8", den: "5" }),
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [
        {
          opId: "tr-trdur-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-trdur-2",
          leftClipId: "clip-trdur-1",
          rightClipId: "clip-trdur-2",
          kind: "crossfade",
          duration,
        },
      ],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    });

    // 0.5 s is 12.5 frames at 25 fps: the renderer cannot place it on the grid.
    await expect(
      client.submitPlan({
        requestId: "trdur-plan-bad",
        runId: "trdur-run-bad",
        toolCallId: "trdur-tc-bad",
        draft: withTransition({ num: "1", den: "2" }),
      }),
    ).rejects.toThrow(/whole frames/);

    // 0.6 s is 15 frames: 2.0 s + 1.6 s − 0.6 s = 3.0 s of program, 75 frames.
    const { approval } = await client.submitPlan({
      requestId: "trdur-plan-1",
      runId: "trdur-run-1",
      toolCallId: "trdur-tc-1",
      draft: withTransition({ num: "3", den: "5" }),
    });
    const decided = await client.decideApproval({
      requestId: "trdur-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "trdur-job-1",
      projectId: project.projectId,
      approvalId: approval.approvalId,
      grantId: decided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const done = await waitForJobTerminal(client, project.projectId, jobRes.job.jobId, [
      "awaiting_review",
    ]);
    const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
    const downloaded = await downloadArtifactBytes(
      client,
      { projectId: project.projectId, assetId: candidate.artifactId, revision: candidate.revision },
      sha256HexBrowserSafe,
    );
    const outPath = path.join(mediaDir, "trdur-preview.mp4");
    await writeFile(outPath, downloaded.bytes);
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-count_frames", "-select_streams", "v:0",
      "-show_entries", "stream=avg_frame_rate,nb_read_frames",
      "-show_entries", "format=duration", "-of", "json", outPath,
    ]);
    const probed = JSON.parse(stdout) as {
      format: { duration: string };
      streams: Array<{ avg_frame_rate: string; nb_read_frames: string }>;
    };
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("75");
    expect(Number(probed.format.duration)).toBeCloseTo(3, 3);
    client.close();
  }, 120_000);

  it("crops one sequence clip to a portrait frame and pillarboxes only that clip", async () => {
    const mediaDir = await makeTempDir("ave-frame-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);

    const daemon = await AveDaemon.create({ aveHome: mediaDir });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "frame-proj-1", title: "Framing" });
    const bytes = await readFile(path.join(mediaDir, "cfr_25fps_av.mp4"));
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "cfr_25fps_av.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "frame-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "frame-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const snapshot = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const source = {
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid: video.streamUid,
      probeRevision: "1",
    };
    // 320x180 source: a 9:16 box is 100x180 centred at x=110, so the preview has
    // to pillarbox that segment (200x360 inside 640x360) while the first segment
    // keeps filling the frame.
    const segment = (index: number, start: Rational, duration: Rational) => ({
      opId: `trim-frame-${index}`,
      order: String(index),
      trackId: "v1" as const,
      clipId: `clip-frame-${index}`,
      source,
      sourceRange: { start: { num: "0", den: "1" }, duration },
      recordRange: { start, duration },
    });
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "第二个片段竖屏裁剪",
      trimOperations: [
        segment(1, { num: "0", den: "1" }, { num: "2", den: "1" }),
        segment(2, { num: "2", den: "1" }, { num: "7", den: "5" }),
      ],
      transformOperations: [
        {
          opId: "transform-frame-2",
          order: "2",
          trackId: "v1",
          clipId: "clip-frame-2",
          source,
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "7", den: "5" } },
          recordRange: { start: { num: "2", den: "1" }, duration: { num: "7", den: "5" } },
          crop: { x: "110", y: "0", width: "100", height: "180" },
          scale: { width: "0", height: "0" },
          rotationDegrees: "0",
        },
      ],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };
    const { approval } = await client.submitPlan({
      requestId: "frame-plan-1",
      runId: "frame-run-1",
      toolCallId: "frame-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "frame-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "frame-job-1",
      projectId: project.projectId,
      approvalId: approval.approvalId,
      grantId: decided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const done = await waitForJobTerminal(client, project.projectId, jobRes.job.jobId, [
      "awaiting_review",
    ]);
    const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
    const downloaded = await downloadArtifactBytes(
      client,
      {
        projectId: project.projectId,
        assetId: candidate.artifactId,
        revision: candidate.revision,
      },
      sha256HexBrowserSafe,
    );
    const outPath = path.join(mediaDir, "framed-preview.mp4");
    await writeFile(outPath, downloaded.bytes);

    /** Brightest luma in one horizontal third of the frame at one timestamp. */
    const thirdMax = async (seconds: number, which: "left" | "center" | "right") => {
      const x = which === "left" ? "0" : which === "center" ? "iw/3" : "iw*2/3";
      const { stdout } = await execFileAsync("ffmpeg", [
        "-v",
        "info",
        "-nostdin",
        "-y",
        "-ss",
        String(seconds),
        "-i",
        outPath,
        "-vf",
        `crop=iw/3:ih:${x}:0,signalstats,metadata=mode=print:file=-`,
        "-frames:v",
        "1",
        "-an",
        "-f",
        "null",
        "-",
      ]);
      const match = /lavfi\.signalstats\.YMAX=([0-9.]+)/.exec(stdout);
      return Number(match?.[1]);
    };

    // First clip: untouched 16:9 footage reaches the left edge.
    expect(await thirdMax(1, "left")).toBeGreaterThan(100);
    // Second clip: the portrait crop leaves black bars on both sides and keeps
    // the picture in the middle third.
    expect(await thirdMax(2.6, "left")).toBeLessThan(30);
    expect(await thirdMax(2.6, "center")).toBeGreaterThan(100);
    expect(await thirdMax(2.6, "right")).toBeLessThan(30);

    // The transform is pixels only: the timeline is still 3.4 s of 25 fps video.
    const { stdout } = await execFileAsync("ffprobe", [
      "-v",
      "error",
      "-count_frames",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height,avg_frame_rate,nb_read_frames",
      "-show_entries",
      "format=duration",
      "-of",
      "json",
      outPath,
    ]);
    const probed = JSON.parse(stdout) as {
      format: { duration: string };
      streams: Array<{
        width: number;
        height: number;
        avg_frame_rate: string;
        nb_read_frames: string;
      }>;
    };
    expect(probed.streams[0]!.width).toBe(640);
    expect(probed.streams[0]!.height).toBe(360);
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("85");
    expect(Number(probed.format.duration)).toBeCloseTo(3.4, 3);
    client.close();
  }, 120_000);

  it("leads with a still on a 30 fps grid and dissolves out of it", async () => {
    const mediaDir = await makeTempDir("ave-still-lead-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);
    // The still is read by an image demuxer, whose own time base is 1/25. The
    // sequence runs at the 30 fps its footage brings, so the picture has to be
    // looped on the grid's time base or the dissolve meets two time bases.
    const cardPath = path.join(mediaDir, "lead.png");
    await execFileAsync("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "color=c=teal:s=320x180:d=1",
      "-frames:v", "1", "-y", cardPath,
    ]);

    const daemon = await AveDaemon.create({ aveHome: mediaDir });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "lead-proj-1", title: "Still lead" });
    const upload = async (name: string, type: string, bytes: Uint8Array, requestId: string) =>
      new SourceImport(
        project.projectId,
        {
          name,
          size: bytes.byteLength,
          type,
          slice: (s = 0, e = bytes.byteLength) => ({
            arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
          }),
        },
        requestId,
      ).transfer(createUploadChannels(client), sha256HexBrowserSafe);

    const card = await upload("lead.png", "image/png", await readFile(cardPath), "lead-up-1");
    const clip = await upload(
      "cfr_30fps_av.mp4",
      "video/mp4",
      await readFile(path.join(mediaDir, "cfr_30fps_av.mp4")),
      "lead-up-2",
    );
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "lead-an-1",
      projectId: project.projectId,
      assetId: clip.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const snapshot = await client.getProject(project.projectId);
    const video = clip.streams.find((stream) => stream.kind === "video")!;
    const cardVideo = card.streams.find((stream) => stream.kind === "video")!;
    expect(video.averageRate).toEqual({ num: "30", den: "1" });
    const sourceOf = (asset: SourceAsset, streamUid: string) => ({
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid,
      probeRevision: "1",
    });
    // 2 s of photograph, then 1 s of 30 fps footage, dissolved for 0.4 s.
    const cardRange = {
      start: { num: "0", den: "1" },
      duration: { num: "2", den: "1" },
    };
    const clipRange = {
      start: { num: "0", den: "1" },
      duration: { num: "1", den: "1" },
    };
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "静帧起头并化出",
      trimOperations: [
        {
          opId: "trim-lead-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-lead-1",
          source: sourceOf(card, cardVideo.streamUid),
          sourceRange: cardRange,
          recordRange: cardRange,
        },
        {
          opId: "trim-lead-2",
          order: "2",
          trackId: "v1",
          clipId: "clip-lead-2",
          source: sourceOf(clip, video.streamUid),
          sourceRange: clipRange,
          recordRange: { start: { num: "2", den: "1" }, duration: { num: "1", den: "1" } },
        },
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [
        {
          opId: "tr-lead-2",
          order: "2",
          trackId: "v1",
          clipId: "clip-lead-2",
          leftClipId: "clip-lead-1",
          rightClipId: "clip-lead-2",
          kind: "crossfade",
          duration: { num: "2", den: "5" },
        },
      ],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };
    const { approval } = await client.submitPlan({
      requestId: "lead-plan-1",
      runId: "lead-run-1",
      toolCallId: "lead-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "lead-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "lead-job-1",
      projectId: project.projectId,
      approvalId: approval.approvalId,
      grantId: decided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const done = await waitForJobTerminal(client, project.projectId, jobRes.job.jobId, [
      "awaiting_review",
    ]);
    const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
    const downloaded = await downloadArtifactBytes(
      client,
      {
        projectId: project.projectId,
        assetId: candidate.artifactId,
        revision: candidate.revision,
      },
      sha256HexBrowserSafe,
    );
    const outPath = path.join(mediaDir, "lead-preview.mp4");
    await writeFile(outPath, downloaded.bytes);

    const luma = async (file: string, seconds: number) => {
      const { stdout } = await execFileAsync("ffmpeg", [
        "-v", "info", "-nostdin", "-y", "-ss", String(seconds), "-i", file,
        "-vf", "signalstats,metadata=mode=print:file=-", "-frames:v", "1", "-an", "-f", "null", "-",
      ]);
      return Number(/lavfi\.signalstats\.YAVG=([0-9.]+)/.exec(stdout)?.[1]);
    };

    // Program = 2 s + 1 s − 0.4 s of dissolve = 2.6 s of 30 fps program.
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-count_frames", "-select_streams", "v:0",
      "-show_entries", "stream=avg_frame_rate,nb_read_frames",
      "-show_entries", "format=duration", "-of", "json", outPath,
    ]);
    const probed = JSON.parse(stdout) as {
      format: { duration: string };
      streams: Array<{ avg_frame_rate: string; nb_read_frames: string }>;
    };
    expect(probed.streams[0]!.avg_frame_rate).toBe("30/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("78");
    expect(Number(probed.format.duration)).toBeCloseTo(2.6, 3);

    // The photograph opens the program, and the last second is footage again.
    const cardLuma = await luma(cardPath, 0);
    expect(Math.abs((await luma(outPath, 0.4)) - cardLuma)).toBeLessThan(4);
    expect(Math.abs((await luma(outPath, 2.4)) - cardLuma)).toBeGreaterThan(20);
    client.close();
  }, 120_000);

  it("plays a segment at speed, proven by the colours it reaches", async () => {
    const mediaDir = await makeTempDir("ave-speed-");
    // Red / lime / blue, one second each: at 1× a 1.5 s slot never leaves red and
    // green, at 2× the same slot reaches blue. No re-encode can fake that.
    const stripes = path.join(mediaDir, "stripes.mp4");
    await execFileAsync("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=c=red:s=320x180:r=25:d=1",
      "-f", "lavfi", "-i", "color=c=lime:s=320x180:r=25:d=1",
      "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=25:d=1",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:d=3",
      "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
      "-map", "[v]", "-map", "3:a",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", stripes,
    ]);

    const daemon = await AveDaemon.create({ aveHome: mediaDir });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "speed-proj-1", title: "Speed" });
    const bytes = await readFile(stripes);
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "stripes.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "speed-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "speed-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const snapshot = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const source = {
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid: video.streamUid,
      probeRevision: "1",
    };
    // One 1.4 s slot (35 frames) reading [0, 2.8) of media at 2×: the same slot at
    // 1× stops at 1.4 s, so only the sped-up render can reach the blue second.
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "两倍速读满三段颜色",
      trimOperations: [
        {
          opId: "trim-speed-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-speed-1",
          source,
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "14", den: "5" } },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "7", den: "5" } },
          speed: { num: "2", den: "1" },
        },
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };
    const { approval } = await client.submitPlan({
      requestId: "speed-plan-1",
      runId: "speed-run-1",
      toolCallId: "speed-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "speed-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "speed-job-1",
      projectId: project.projectId,
      approvalId: approval.approvalId,
      grantId: decided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const done = await waitForJobTerminal(client, project.projectId, jobRes.job.jobId, [
      "awaiting_review",
    ]);
    const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
    const downloaded = await downloadArtifactBytes(
      client,
      {
        projectId: project.projectId,
        assetId: candidate.artifactId,
        revision: candidate.revision,
      },
      sha256HexBrowserSafe,
    );
    const outPath = path.join(mediaDir, "speed-preview.mp4");
    await writeFile(outPath, downloaded.bytes);

    /** Average luma of one frame: red ≈ 76, lime ≈ 150, blue ≈ 29. */
    const luma = async (seconds: number) => {
      const { stdout } = await execFileAsync("ffmpeg", [
        "-v", "info", "-nostdin", "-y", "-ss", String(seconds), "-i", outPath,
        "-vf", "signalstats,metadata=mode=print:file=-", "-frames:v", "1", "-an", "-f", "null", "-",
      ]);
      return Number(/lavfi\.signalstats\.YAVG=([0-9.]+)/.exec(stdout)?.[1]);
    };

    // The slot is 1.4 s and the media is re-timed into it: red at the head, lime
    // mid-way, blue at the tail — 0.2 s → source 0.4 s, 0.7 s → 1.4 s,
    // 1.3 s → 2.6 s.
    expect(await luma(0.2)).toBeLessThan(110);
    const middle = await luma(0.7);
    expect(middle).toBeGreaterThan(110);
    expect(middle).toBeLessThan(190);
    expect(await luma(1.3)).toBeLessThan(70);

    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-count_frames", "-select_streams", "v:0",
      "-show_entries", "stream=avg_frame_rate,nb_read_frames",
      "-show_entries", "format=duration", "-of", "json", outPath,
    ]);
    const probed = JSON.parse(stdout) as {
      format: { duration: string };
      streams: Array<{ avg_frame_rate: string; nb_read_frames: string }>;
    };
    // 1.4 s of program at 25 fps, and the sound was re-timed with it.
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("35");
    expect(Number(probed.format.duration)).toBeCloseTo(1.4, 2);
    client.close();
  }, 120_000);

  it("delivers an audio-only file end to end, with a video proxy still reviewed", async () => {
    const mediaDir = await makeTempDir("ave-audioonly-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);

    const daemon = await AveDaemon.create({ aveHome: mediaDir });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "ao-proj-1", title: "Audio only" });
    const bytes = await readFile(path.join(mediaDir, "cfr_25fps_av.mp4"));
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "cfr_25fps_av.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "ao-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "ao-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const snapshot = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "只要声音",
      outputMedia: "audio",
      trimOperations: [
        {
          opId: "trim-ao-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-ao-1",
          source: {
            assetId: asset.assetId,
            assetContentHash: asset.original.sha256,
            streamUid: video.streamUid,
            probeRevision: "1",
          },
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
        },
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };
    // Two knobs that would contradict the file: no sound at all, and a sidecar
    // subtitle track with nowhere to live.
    await expect(
      client.submitPlan({
        requestId: "ao-plan-nosound",
        runId: "ao-run-nosound",
        toolCallId: "ao-tc-nosound",
        draft: { ...draft, includeAudio: false },
      }),
    ).rejects.toThrow(/audio-only delivery cannot also/i);
    await expect(
      client.submitPlan({
        requestId: "ao-plan-subs",
        runId: "ao-run-subs",
        toolCallId: "ao-tc-subs",
        draft: {
          ...draft,
          subtitleOperations: [
            {
              opId: "cue-ao-1",
              order: "1",
              trackId: "s1",
              clipId: "clip-ao-1",
              cueId: "cue-ao-1",
              mode: "metadata",
              text: "旁白",
              range: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
            },
          ],
        },
      }),
    ).rejects.toThrow(/cannot carry subtitles/i);

    // The preview is still a picture: that is the cut a human reviews.
    const { approval: previewApproval } = await client.submitPlan({
      requestId: "ao-plan-1",
      runId: "ao-run-1",
      toolCallId: "ao-tc-1",
      draft,
    });
    const previewDecided = await client.decideApproval({
      requestId: "ao-dec-prev",
      approvalId: previewApproval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const previewJob = await client.createJob({
      requestId: "ao-job-prev",
      projectId: project.projectId,
      approvalId: previewApproval.approvalId,
      grantId: previewDecided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const previewDone = await waitForJobTerminal(client, project.projectId, previewJob.job.jobId, [
      "awaiting_review",
    ]);
    const previewCandidate = previewDone.artifacts.find((a) => a.kind === "candidate")!;
    const previewBytes = await downloadArtifactBytes(
      client,
      {
        projectId: project.projectId,
        assetId: previewCandidate.artifactId,
        revision: previewCandidate.revision,
      },
      sha256HexBrowserSafe,
    );
    const previewPath = path.join(mediaDir, "audio-only-preview.mp4");
    await writeFile(previewPath, previewBytes.bytes);
    const previewKinds = JSON.parse(
      (
        await execFileAsync("ffprobe", [
          "-v", "error", "-show_entries", "stream=codec_type", "-of", "json", previewPath,
        ])
      ).stdout,
    ).streams.map((stream: { codec_type: string }) => stream.codec_type);
    expect(previewKinds.sort()).toEqual(["audio", "video"]);

    // The final has no picture, so it has no review proxy either.
    const afterPreview = await client.getProject(project.projectId);
    const finalApproval = afterPreview.approvals.find(
      (a) => a.purpose === "final" && a.status === "pending",
    )!;
    const finalDecided = await client.decideApproval({
      requestId: "ao-dec-final",
      approvalId: finalApproval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const finalJob = await client.createJob({
      requestId: "ao-job-final",
      projectId: project.projectId,
      approvalId: finalApproval.approvalId,
      grantId: finalDecided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const finalDone = await waitForJobTerminal(client, project.projectId, finalJob.job.jobId, [
      "awaiting_delivery_approval",
    ]);
    expect(finalDone.artifacts.some((a) => a.kind === "review")).toBe(false);

    const afterFinal = await client.getProject(project.projectId);
    const exportApproval = afterFinal.approvals.find(
      (a) => a.purpose === "export" && a.status === "pending",
    )!;
    const exportDecided = await client.decideApproval({
      requestId: "ao-dec-export",
      approvalId: exportApproval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const exportJob = await client.createJob({
      requestId: "ao-job-export",
      projectId: project.projectId,
      approvalId: exportApproval.approvalId,
      grantId: exportDecided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const exportDone = await waitForJobTerminal(client, project.projectId, exportJob.job.jobId, [
      "completed",
    ]);
    const verified = await client.verifyExport("ao-verify-1", project.projectId, exportDone.jobId);
    expect(verified.verified).toBe(true);
    const delivered = exportDone.artifacts.find((artifact) => artifact.kind === "export")!;
    const downloaded = await downloadArtifactBytes(
      client,
      { projectId: project.projectId, assetId: delivered.artifactId, revision: delivered.revision },
      sha256HexBrowserSafe,
    );
    const outPath = path.join(mediaDir, "audio-only.m4a");
    await writeFile(outPath, downloaded.bytes);
    const probed = JSON.parse(
      (
        await execFileAsync("ffprobe", [
          "-v", "error", "-show_entries", "stream=codec_type,codec_name",
          "-show_entries", "format=duration,format_name", "-of", "json", outPath,
        ])
      ).stdout,
    ) as {
      format: { duration: string; format_name: string };
      streams: Array<{ codec_type: string; codec_name: string }>;
    };
    // One AAC stream and no picture: the file is the mix, not the program.
    expect(probed.streams.map((s) => s.codec_type)).toEqual(["audio"]);
    expect(probed.streams[0]!.codec_name).toBe("aac");
    expect(probed.format.format_name).toContain("mp4");
    expect(Number(probed.format.duration)).toBeCloseTo(2, 2);
    client.close();
  }, 120_000);

  it("delivers the cue list as its own caption file, timed on the delivered slice", async () => {
    const mediaDir = await makeTempDir("ave-sidecar-");
    const aveHome = await makeTempDir("ave-sidecar-home-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);

    const daemon = await AveDaemon.create({ aveHome });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "sc-proj", title: "Sidecar" });
    const bytes = await readFile(path.join(mediaDir, "cfr_25fps_av.mp4"));
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "cfr_25fps_av.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "sc-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "sc-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const snapshot = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    // One two-second clip, delivered from 1 s to 2 s, with two cues: the first one
    // starts before the slice and the second one ends after it, so the sidecar has
    // to shift and crop both — FilmCraft's `write_sidecar` does the same.
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "Deliver a caption file with the slice",
      outputRange: { start: { num: "1", den: "1" }, duration: { num: "1", den: "1" } },
      outputCaptionSidecar: "srt",
      trimOperations: [
        {
          opId: "trim-sc-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-sc-1",
          source: {
            assetId: asset.assetId,
            assetContentHash: asset.original.sha256,
            streamUid: video.streamUid,
            probeRevision: "1",
          },
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
        },
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [
        {
          opId: "caption-sc-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-sc-1",
          cueId: "cue-sc-1",
          range: { start: { num: "2", den: "5" }, duration: { num: "6", den: "5" } },
          text: "被切掉前半",
          mode: "metadata",
        },
        {
          opId: "caption-sc-2",
          order: "2",
          trackId: "v1",
          clipId: "clip-sc-1",
          cueId: "cue-sc-2",
          range: { start: { num: "8", den: "5" }, duration: { num: "2", den: "5" } },
          text: "剩下的半句",
          mode: "metadata",
        },
      ],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };
    // A caption file without cues would be an empty deliverable.
    await expect(
      client.submitPlan({
        requestId: "sc-plan-empty",
        runId: "sc-run-empty",
        toolCallId: "sc-tc-empty",
        draft: { ...draft, subtitleOperations: [] },
      }),
    ).rejects.toThrow(/caption sidecar needs at least one subtitle cue/i);

    const { approval } = await client.submitPlan({
      requestId: "sc-plan-1",
      runId: "sc-run-1",
      toolCallId: "sc-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "sc-dec-prev",
      approvalId: approval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const previewJob = await client.createJob({
      requestId: "sc-job-prev",
      projectId: project.projectId,
      approvalId: approval.approvalId,
      grantId: decided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    await waitForJobTerminal(client, project.projectId, previewJob.job.jobId, ["awaiting_review"]);

    const afterPreview = await client.getProject(project.projectId);
    const finalApproval = afterPreview.approvals.find(
      (a) => a.purpose === "final" && a.status === "pending",
    )!;
    const finalDecided = await client.decideApproval({
      requestId: "sc-dec-final",
      approvalId: finalApproval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const finalJob = await client.createJob({
      requestId: "sc-job-final",
      projectId: project.projectId,
      approvalId: finalApproval.approvalId,
      grantId: finalDecided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    await waitForJobTerminal(client, project.projectId, finalJob.job.jobId, [
      "awaiting_delivery_approval",
    ]);

    const afterFinal = await client.getProject(project.projectId);
    const exportApproval = afterFinal.approvals.find(
      (a) => a.purpose === "export" && a.status === "pending",
    )!;
    const exportDecided = await client.decideApproval({
      requestId: "sc-dec-export",
      approvalId: exportApproval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const exportJob = await client.createJob({
      requestId: "sc-job-export",
      projectId: project.projectId,
      approvalId: exportApproval.approvalId,
      grantId: exportDecided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const exportDone = await waitForJobTerminal(client, project.projectId, exportJob.job.jobId, [
      "completed",
    ]);
    expect((await client.verifyExport("sc-verify-1", project.projectId, exportDone.jobId)).verified).toBe(
      true,
    );

    // The sidecar is a delivered artifact of its own, on the same revision.
    const captions = exportDone.artifacts.find((a) => a.kind === "captions")!;
    expect(captions.blob.mediaType).toBe("application/x-subrip");
    const downloaded = await downloadArtifactBytes(
      client,
      { projectId: project.projectId, assetId: captions.artifactId, revision: captions.revision },
      sha256HexBrowserSafe,
    );
    expect(downloaded.sha256).toBe(captions.blob.sha256);
    const srt = new TextDecoder().decode(downloaded.bytes);
    // Cue 1 (0.4–1.6 s) keeps only its tail in the slice; cue 2 (1.6–2.0 s) ends
    // with it. Both are rebased to the slice origin.
    expect(srt).toBe(
      "1\n00:00:00,000 --> 00:00:00,600\n被切掉前半\n\n2\n00:00:00,600 --> 00:00:01,000\n剩下的半句\n",
    );
    // The manifest records the file it belongs to, so a delivery can be audited.
    const manifest = exportDone.artifacts.find((a) => a.kind === "manifest")!;
    const manifestBytes = await downloadArtifactBytes(
      client,
      { projectId: project.projectId, assetId: manifest.artifactId, revision: manifest.revision },
      sha256HexBrowserSafe,
    );
    const manifestDoc = JSON.parse(new TextDecoder().decode(manifestBytes.bytes)) as {
      captionSidecar?: { format?: string; blob?: { sha256?: string } };
    };
    expect(manifestDoc.captionSidecar?.format).toBe("srt");
    expect(manifestDoc.captionSidecar?.blob?.sha256).toBe(captions.blob.sha256);
    // The two destinations are orthogonal: `metadata` cues still ride in the
    // container, and the sidecar adds the same list as a file next to it.
    const output = exportDone.artifacts.find((a) => a.kind === "export")!;
    const media = await downloadArtifactBytes(
      client,
      { projectId: project.projectId, assetId: output.artifactId, revision: output.revision },
      sha256HexBrowserSafe,
    );
    const outPath = path.join(mediaDir, "sidecar-slice.mp4");
    await writeFile(outPath, media.bytes);
    const probed = JSON.parse(
      (
        await execFileAsync("ffprobe", [
          "-v", "error", "-show_entries", "stream=codec_type", "-of", "json", outPath,
        ])
      ).stdout,
    ) as { streams: Array<{ codec_type: string }> };
    expect(probed.streams.map((stream) => stream.codec_type).sort()).toEqual([
      "audio",
      "subtitle",
      "video",
    ]);

    // A sound-only delivery has nowhere to put a subtitle stream, so before this
    // the domain refused `media: audio` with any cue at all. With a caption
    // sidecar that combination is the natural one (a podcast with its transcript),
    // and the delivered file carries no subtitle stream.
    const audioDraft: EditPlanDraftV1 = {
      ...draft,
      intent: "Podcast with a caption file",
      outputMedia: "audio",
      outputRange: undefined,
      outputCaptionSidecar: "vtt",
    };
    const { approval: audioApproval } = await client.submitPlan({
      requestId: "sc-plan-audio",
      runId: "sc-run-audio",
      toolCallId: "sc-tc-audio",
      draft: audioDraft,
    });
    const audioDecided = await client.decideApproval({
      requestId: "sc-dec-audio",
      approvalId: audioApproval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const audioPreview = await client.createJob({
      requestId: "sc-job-audio-prev",
      projectId: project.projectId,
      approvalId: audioApproval.approvalId,
      grantId: audioDecided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    await waitForJobTerminal(client, project.projectId, audioPreview.job.jobId, ["awaiting_review"]);
    const afterAudioPreview = await client.getProject(project.projectId);
    const audioFinalApproval = afterAudioPreview.approvals.find(
      (a) => a.purpose === "final" && a.status === "pending",
    )!;
    const audioFinalDecided = await client.decideApproval({
      requestId: "sc-dec-audio-final",
      approvalId: audioFinalApproval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const audioFinal = await client.createJob({
      requestId: "sc-job-audio-final",
      projectId: project.projectId,
      approvalId: audioFinalApproval.approvalId,
      grantId: audioFinalDecided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    await waitForJobTerminal(client, project.projectId, audioFinal.job.jobId, [
      "awaiting_delivery_approval",
    ]);
    const afterAudioFinal = await client.getProject(project.projectId);
    const audioExportApproval = afterAudioFinal.approvals.find(
      (a) => a.purpose === "export" && a.status === "pending",
    )!;
    const audioExportDecided = await client.decideApproval({
      requestId: "sc-dec-audio-export",
      approvalId: audioExportApproval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const audioExport = await client.createJob({
      requestId: "sc-job-audio-export",
      projectId: project.projectId,
      approvalId: audioExportApproval.approvalId,
      grantId: audioExportDecided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const audioDone = await waitForJobTerminal(client, project.projectId, audioExport.job.jobId, [
      "completed",
    ]);
    const audioCaptions = audioDone.artifacts.find((a) => a.kind === "captions")!;
    expect(audioCaptions.blob.mediaType).toBe("text/vtt");
    const audioSidecar = await downloadArtifactBytes(
      client,
      {
        projectId: project.projectId,
        assetId: audioCaptions.artifactId,
        revision: audioCaptions.revision,
      },
      sha256HexBrowserSafe,
    );
    const vtt = new TextDecoder().decode(audioSidecar.bytes);
    // No export range here, so the cues keep their program time.
    expect(vtt.startsWith("WEBVTT\n\n")).toBe(true);
    expect(vtt).toContain("00:00:00.400 --> 00:00:01.600\n被切掉前半");
    expect(vtt).toContain("00:00:01.600 --> 00:00:02.000\n剩下的半句");
    const audioOutput = audioDone.artifacts.find((a) => a.kind === "export")!;
    const audioMedia = await downloadArtifactBytes(
      client,
      { projectId: project.projectId, assetId: audioOutput.artifactId, revision: audioOutput.revision },
      sha256HexBrowserSafe,
    );
    const audioPath = path.join(mediaDir, "sidecar-podcast.m4a");
    await writeFile(audioPath, audioMedia.bytes);
    const audioProbe = JSON.parse(
      (
        await execFileAsync("ffprobe", [
          "-v", "error", "-show_entries", "stream=codec_type", "-of", "json", audioPath,
        ])
      ).stdout,
    ) as { streams: Array<{ codec_type: string }> };
    // One AAC stream: the transcript is the file next to it, not a track inside it.
    expect(audioProbe.streams.map((stream) => stream.codec_type)).toEqual(["audio"]);
    client.close();
  }, 120_000);

  it("normalizes the delivery to the authored loudness and leaves the preview alone", async () => {
    const mediaDir = await makeTempDir("ave-loudness-");
    const aveHome = await makeTempDir("ave-loudness-home-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);

    const daemon = await AveDaemon.create({ aveHome });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "ln-proj", title: "Loudness" });
    const bytes = await readFile(path.join(mediaDir, "cfr_25fps_av.mp4"));
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "cfr_25fps_av.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "ln-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "ln-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    /** EBU R128 integrated loudness and true peak of a rendered file. */
    const measure = async (file: string) => {
      const { stderr } = await execFileAsync("ffmpeg", [
        "-hide_banner", "-nostats", "-i", file, "-af", "ebur128=peak=true", "-f", "null", "-",
      ]);
      // Only the closing summary counts: the filter logs a running `I:` per frame
      // that starts at silence.
      const summary = stderr.slice(stderr.lastIndexOf("Summary:"));
      const integrated = /I:\s*(-?[0-9.]+) LUFS/.exec(summary)?.[1];
      const peak = /Peak:\s*(-?[0-9.]+) dBFS/.exec(summary)?.[1];
      expect(integrated).toBeDefined();
      return { lufs: Number(integrated), truePeak: Number(peak) };
    };

    const snapshot = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "Two quiet seconds delivered at -14 LUFS",
      outputLufs: { num: "-14", den: "1" },
      trimOperations: [
        {
          opId: "trim-ln-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-ln-1",
          source: {
            assetId: asset.assetId,
            assetContentHash: asset.original.sha256,
            streamUid: video.streamUid,
            probeRevision: "1",
          },
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
        },
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };
    // A positive target, an absurd one, and one asked for a silent delivery are
    // all refused before anything renders.
    for (const [tag, patch, expected] of [
      ["positive", { outputLufs: { num: "14", den: "1" } }, /must be a negative LUFS value/i],
      ["loud", { outputLufs: { num: "-3", den: "1" } }, /between -36 and -9 LUFS/i],
      ["silent", { includeAudio: false }, /nothing to normalize/i],
    ] as const) {
      await expect(
        client.submitPlan({
          requestId: `ln-plan-${tag}`,
          runId: `ln-run-${tag}`,
          toolCallId: `ln-tc-${tag}`,
          draft: { ...draft, ...patch },
        }),
      ).rejects.toThrow(expected);
    }

    const { approval } = await client.submitPlan({
      requestId: "ln-plan-1",
      runId: "ln-run-1",
      toolCallId: "ln-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "ln-dec-prev",
      approvalId: approval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const previewJob = await client.createJob({
      requestId: "ln-job-prev",
      projectId: project.projectId,
      approvalId: approval.approvalId,
      grantId: decided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const previewDone = await waitForJobTerminal(client, project.projectId, previewJob.job.jobId, [
      "awaiting_review",
    ]);
    const previewCandidate = previewDone.artifacts.find((a) => a.kind === "candidate")!;
    const previewBytes = await downloadArtifactBytes(
      client,
      {
        projectId: project.projectId,
        assetId: previewCandidate.artifactId,
        revision: previewCandidate.revision,
      },
      sha256HexBrowserSafe,
    );
    const previewPath = path.join(mediaDir, "loudness-preview.mp4");
    await writeFile(previewPath, previewBytes.bytes);
    // The preview is the mix as edited: normalizing it would hide a quiet cut from
    // the person approving it, so the proxy keeps the source loudness.
    const previewLoudness = await measure(previewPath);
    expect(previewLoudness.lufs).toBeLessThan(-15);

    const afterPreview = await client.getProject(project.projectId);
    const finalApproval = afterPreview.approvals.find(
      (a) => a.purpose === "final" && a.status === "pending",
    )!;
    const finalDecided = await client.decideApproval({
      requestId: "ln-dec-final",
      approvalId: finalApproval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const finalJob = await client.createJob({
      requestId: "ln-job-final",
      projectId: project.projectId,
      approvalId: finalApproval.approvalId,
      grantId: finalDecided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const finalDone = await waitForJobTerminal(client, project.projectId, finalJob.job.jobId, [
      "awaiting_delivery_approval",
    ]);
    // A video final is reviewed as a proxy and then packaged for delivery, so the
    // normalized bytes are measured on the exported file the operator keeps.
    const afterFinal = await client.getProject(project.projectId);
    const exportApproval = afterFinal.approvals.find(
      (a) => a.purpose === "export" && a.status === "pending",
    )!;
    const exportDecided = await client.decideApproval({
      requestId: "ln-dec-export",
      approvalId: exportApproval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const exportJob = await client.createJob({
      requestId: "ln-job-export",
      projectId: project.projectId,
      approvalId: exportApproval.approvalId,
      grantId: exportDecided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const exportDone = await waitForJobTerminal(client, project.projectId, exportJob.job.jobId, [
      "completed",
    ]);
    expect((await client.verifyExport("ln-verify-1", project.projectId, exportDone.jobId)).verified).toBe(
      true,
    );
    const delivered = exportDone.artifacts.find((artifact) => artifact.kind === "export")!;
    const finalBytes = await downloadArtifactBytes(
      client,
      { projectId: project.projectId, assetId: delivered.artifactId, revision: delivered.revision },
      sha256HexBrowserSafe,
    );
    const finalPath = path.join(mediaDir, "loudness-final.mp4");
    await writeFile(finalPath, finalBytes.bytes);
    const finalLoudness = await measure(finalPath);
    // The delivered file lands on the authored target, and the pass is a real
    // gain: the same mix was several LU below it.
    expect(finalLoudness.lufs).toBeGreaterThan(-14.5);
    expect(finalLoudness.lufs).toBeLessThan(-13.5);
    // The mix measured −18.8 LUFS, so this is a +4.8 dB pass and not a coincidence.
    expect(finalLoudness.lufs - previewLoudness.lufs).toBeGreaterThan(4);
    // Nothing clips: the peak stays under the −1 dBTP ceiling the pass enforces.
    expect(finalLoudness.truePeak).toBeLessThan(-0.9);
    // Only the sound was re-encoded; the picture and the length are untouched.
    const probed = JSON.parse(
      (
        await execFileAsync("ffprobe", [
          "-v", "error", "-count_frames",
          "-show_entries", "stream=codec_type,codec_name,nb_read_frames",
          "-show_entries", "format=duration", "-of", "json", finalPath,
        ])
      ).stdout,
    ) as {
      format: { duration: string };
      streams: Array<{ codec_type: string; codec_name: string; nb_read_frames?: string }>;
    };
    expect(probed.streams.find((stream) => stream.codec_type === "video")?.nb_read_frames).toBe("50");
    expect(probed.streams.find((stream) => stream.codec_type === "audio")?.codec_name).toBe("aac");
    expect(Number(probed.format.duration)).toBeCloseTo(2, 2);
    // The final job keeps its QA report, which now says what the pass measured and
    // did (FilmCraft's `LoudnessReport`) instead of only the rendered recipe.
    expect(finalDone.artifacts.some((artifact) => artifact.kind === "qa")).toBe(true);
    await execFileAsync("ffmpeg", ["-v", "error", "-xerror", "-i", finalPath, "-f", "null", "-"]);
    client.close();
  }, 120_000);

  /** Presentation times of the key frames of the first video stream, in seconds. */
  const keyFrameTimes = async (file: string) => {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-select_streams", "v:0", "-skip_frame", "nokey",
      "-show_entries", "frame=pts_time", "-of", "csv=p=0", file,
    ]);
    return stdout
      .split("\n")
      .map((line) => line.trim().replace(/,$/, ""))
      .filter(Boolean)
      .map((value) => Math.round(Number(value) * 1000) / 1000);
  };

  /** Imports a local file and returns what a plan needs to address it. */
  const importMedia = async (
    client: AveClient,
    projectId: string,
    file: string,
    tag: string,
  ) => {
    const bytes = await readFile(file);
    const asset = await new SourceImport(
      projectId,
      {
        name: path.basename(file),
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      `${tag}-up`,
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: `${tag}-an`,
      projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, projectId, analyzed.job.jobId, ["completed"]);
    return asset;
  };

  /** Imports the golden 2 s clip. */
  const importGolden = (client: AveClient, projectId: string, mediaDir: string, tag: string) =>
    importMedia(client, projectId, path.join(mediaDir, "cfr_25fps_av.mp4"), tag);

  /** Bitrate of the delivered picture stream, in kbps. */
  const videoBitrateKbps = async (file: string) => {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-select_streams", "v:0",
      "-show_entries", "stream=bit_rate", "-of", "csv=p=0", file,
    ]);
    return Number(stdout.trim().replace(/,$/, "")) / 1000;
  };

  /** One 2 s clip of the imported asset, ready to be delivered. */
  const clipDraft = (
    project: { projectId: string; revision: string; baseAssetManifestHash: string },
    asset: Awaited<ReturnType<typeof importMedia>>,
    ids: { tag: string; intent: string },
  ): EditPlanDraftV1 => {
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    return {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: project.revision,
      baseAssetManifestHash: project.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: ids.intent,
      trimOperations: [
        {
          opId: `trim-${ids.tag}-1`,
          order: "1",
          trackId: "v1",
          clipId: `clip-${ids.tag}-1`,
          source: {
            assetId: asset.assetId,
            assetContentHash: asset.original.sha256,
            streamUid: video.streamUid,
            probeRevision: "1",
          },
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
        },
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };
  };

  /** Starts a daemon and a connected client for a test in its own temp home. */
  const openWorkbench = async (prefix: string) => {
    const mediaDir = await makeTempDir(prefix);
    const aveHome = await makeTempDir(`${prefix}home-`);
    const daemon = await AveDaemon.create({ aveHome });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    return { mediaDir, client };
  };

  /** Runs an approved plan all the way to the delivered file and returns its bytes. */
  const deliver = async (client: AveClient, draft: EditPlanDraftV1, mediaDir: string, tag: string) => {
    const snapshot = await client.getProject(draft.projectId);
    const { approval } = await client.submitPlan({
      requestId: `${tag}-plan`,
      runId: `${tag}-run`,
      toolCallId: `${tag}-tc`,
      draft: { ...draft, baseTimelineRevision: snapshot.revision },
    });
    const decided = await client.decideApproval({
      requestId: `${tag}-dec-prev`,
      approvalId: approval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const preview = await client.createJob({
      requestId: `${tag}-job-prev`,
      projectId: draft.projectId,
      approvalId: approval.approvalId,
      grantId: decided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    await waitForJobTerminal(client, draft.projectId, preview.job.jobId, ["awaiting_review"]);

    const afterPreview = await client.getProject(draft.projectId);
    const finalApproval = afterPreview.approvals.find(
      (a) => a.purpose === "final" && a.status === "pending",
    )!;
    const finalDecided = await client.decideApproval({
      requestId: `${tag}-dec-final`,
      approvalId: finalApproval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const final = await client.createJob({
      requestId: `${tag}-job-final`,
      projectId: draft.projectId,
      approvalId: finalApproval.approvalId,
      grantId: finalDecided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    await waitForJobTerminal(client, draft.projectId, final.job.jobId, ["awaiting_delivery_approval"]);

    const afterFinal = await client.getProject(draft.projectId);
    const exportApproval = afterFinal.approvals.find(
      (a) => a.purpose === "export" && a.status === "pending",
    )!;
    const exportDecided = await client.decideApproval({
      requestId: `${tag}-dec-export`,
      approvalId: exportApproval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const exported = await client.createJob({
      requestId: `${tag}-job-export`,
      projectId: draft.projectId,
      approvalId: exportApproval.approvalId,
      grantId: exportDecided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const done = await waitForJobTerminal(client, draft.projectId, exported.job.jobId, ["completed"]);
    const output = done.artifacts.find((artifact) => artifact.kind === "export")!;
    const bytes = await downloadArtifactBytes(
      client,
      { projectId: draft.projectId, assetId: output.artifactId, revision: output.revision },
      sha256HexBrowserSafe,
    );
    const file = path.join(mediaDir, `${tag}-final.mp4`);
    await writeFile(file, bytes.bytes);
    return file;
  };

  it("spaces the key frames of the delivery at the authored interval", async () => {
    const mediaDir = await makeTempDir("ave-keyint-");
    const aveHome = await makeTempDir("ave-keyint-home-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);

    const daemon = await AveDaemon.create({ aveHome });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "ki-proj", title: "Keyframes" });
    const asset = await importGolden(client, project.projectId, mediaDir, "ki");
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    // The golden clip has a hard cut inside its two seconds, so `-g` alone would
    // still plant an extra IDR there: only the authored interval plus a disabled
    // scene cut lands on the exact grid the operator asked for.
    const initial = await client.getProject(project.projectId);
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: initial.revision,
      baseAssetManifestHash: initial.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "每 10 帧一个关键帧",
      outputKeyframeDistance: "10",
      trimOperations: [
        {
          opId: "trim-ki-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-ki-1",
          source: {
            assetId: asset.assetId,
            assetContentHash: asset.original.sha256,
            streamUid: video.streamUid,
            probeRevision: "1",
          },
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
        },
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };
    // Zero frames, a stretch no platform asks for, and an interval asked of a
    // delivery with no picture are all refused before anything renders.
    for (const [tag, patch, expected] of [
      ["zero", { outputKeyframeDistance: "0" }, /must be 1–600 frames/i],
      ["wide", { outputKeyframeDistance: "601" }, /must be 1–600 frames/i],
      ["audio", { outputMedia: "audio" }, /no keyframes to space/i],
    ] as const) {
      await expect(
        client.submitPlan({
          requestId: `ki-plan-${tag}`,
          runId: `ki-run-${tag}`,
          toolCallId: `ki-tc-${tag}`,
          draft: { ...draft, ...patch },
        }),
      ).rejects.toThrow(expected);
    }

    const file = await deliver(client, draft, mediaDir, "ki");
    expect(await keyFrameTimes(file)).toEqual([0, 0.4, 0.8, 1.2, 1.6]);
    await execFileAsync("ffmpeg", ["-v", "error", "-xerror", "-i", file, "-f", "null", "-"]);
    client.close();
  }, 180_000);

  it("leaves the encoder's own key frame spacing when no interval is asked for", async () => {
    const mediaDir = await makeTempDir("ave-keyint-auto-");
    const aveHome = await makeTempDir("ave-keyint-auto-home-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);

    const daemon = await AveDaemon.create({ aveHome });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "ka-proj", title: "Default keyframes" });
    const asset = await importGolden(client, project.projectId, mediaDir, "ka");
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const initial = await client.getProject(project.projectId);
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: initial.revision,
      baseAssetManifestHash: initial.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "默认关键帧间隔",
      trimOperations: [
        {
          opId: "trim-ka-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-ka-1",
          source: {
            assetId: asset.assetId,
            assetContentHash: asset.original.sha256,
            streamUid: video.streamUid,
            probeRevision: "1",
          },
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
        },
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };
    const file = await deliver(client, draft, mediaDir, "ka");
    // Nothing was authored, so the file keeps whatever libx264 chose: it must not
    // land on the 10-frame grid the previous test asked for.
    const times = await keyFrameTimes(file);
    expect(times[0]).toBe(0);
    expect(times).not.toEqual([0, 0.4, 0.8, 1.2, 1.6]);
    expect(times.length).toBeLessThan(5);
    client.close();
  }, 180_000);

  it("keys every frame of an all-intra delivery and nothing else", async () => {
    const { mediaDir, client } = await openWorkbench("ave-intra-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);
    const project = await client.createProject({ requestId: "in-proj", title: "All-intra" });
    const asset = await importGolden(client, project.projectId, mediaDir, "in");
    const snapshot = await client.getProject(project.projectId);
    const draft: EditPlanDraftV1 = {
      ...clipDraft(snapshot, asset, { tag: "in", intent: "全帧内中间片" }),
      outputIntraOnly: true,
    };
    // Every frame is an IDR, so there is no interval left to space: asking for both
    // is a contradiction, and a sound-only file has no frames at all.
    for (const [tag, patch, expected] of [
      ["both", { outputKeyframeDistance: "10" }, /cannot also space them/i],
      ["audio", { outputMedia: "audio" }, /no frames to key/i],
    ] as const) {
      await expect(
        client.submitPlan({
          requestId: `in-plan-${tag}`,
          runId: `in-run-${tag}`,
          toolCallId: `in-tc-${tag}`,
          draft: { ...draft, ...patch },
        }),
      ).rejects.toThrow(expected);
    }

    const file = await deliver(client, draft, mediaDir, "in");
    // 50 frames of the two-second golden clip, every one of them a key frame with
    // no scene-cut exception, which is what an edit-friendly intermediate means.
    expect((await keyFrameTimes(file)).length).toBe(50);
    const { stdout: flags } = await execFileAsync("ffprobe", [
      "-v", "error", "-select_streams", "v:0", "-show_entries", "frame=key_frame",
      "-of", "csv=p=0", file,
    ]);
    expect(flags.split("\n").filter((line) => line.trim()).every((line) => line.trim().startsWith("1"))).toBe(
      true,
    );
    await execFileAsync("ffmpeg", ["-v", "error", "-xerror", "-i", file, "-f", "null", "-"]);
    client.close();
  }, 180_000);

  it("declares the authored H.264 level and raises one the picture outgrows", async () => {
    const { mediaDir, client } = await openWorkbench("ave-level-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);
    const project = await client.createProject({ requestId: "lv-proj", title: "Level" });
    const asset = await importGolden(client, project.projectId, mediaDir, "lv");
    const snapshot = await client.getProject(project.projectId);
    const base: EditPlanDraftV1 = {
      ...clipDraft(snapshot, asset, { tag: "lv", intent: "级别声明" }),
      outputFrame: { width: 320, height: 180 },
    };
    // 43 is not a level at all, and a sound-only file has no video stream to
    // declare one on.
    for (const [tag, patch, expected] of [
      ["bogus", { outputH264Level: "43" }, /must be one of the standard levels/i],
      ["audio", { outputMedia: "audio", outputH264Level: "41" }, /no video level to declare/i],
    ] as const) {
      await expect(
        client.submitPlan({
          requestId: `lv-plan-${tag}`,
          runId: `lv-run-${tag}`,
          toolCallId: `lv-tc-${tag}`,
          draft: { ...base, ...patch },
        }),
      ).rejects.toThrow(expected);
    }

    /** The level ffprobe reads off the delivered stream, and the QA pair behind it. */
    const declared = async (draft: EditPlanDraftV1, tag: string) => {
      const file = await deliver(client, draft, mediaDir, tag);
      const { stdout } = await execFileAsync("ffprobe", [
        "-v", "error", "-select_streams", "v:0",
        "-show_entries", "stream=level", "-of", "csv=p=0", file,
      ]);
      return { level: Number(stdout.trim().replace(/,$/, "")), file };
    };

    // 4.1 is above what 320x180 at 25 fps needs (1.2), so the file says 4.1.
    const high = await declared({ ...base, outputH264Level: "41" }, "lv-high");
    expect(high.level).toBe(41);

    // 1.1 cannot code 320x180 at 25 fps (240 macroblocks, 6000 MB/s), so 1.1 is
    // raised to 1.2 instead of writing a level the stream does not fit. A fresh
    // project keeps this delivery's final job the only one to inspect.
    const raisedProject = await client.createProject({ requestId: "lv2-proj", title: "Raised" });
    const raisedAsset = await importGolden(client, raisedProject.projectId, mediaDir, "lw");
    const raisedSnapshot = await client.getProject(raisedProject.projectId);
    const raised = await declared(
      {
        ...clipDraft(raisedSnapshot, raisedAsset, { tag: "lw", intent: "级别被抬高" }),
        outputFrame: { width: 320, height: 180 },
        outputH264Level: "11",
      },
      "lv-low",
    );
    expect(raised.level).toBe(12);

    // Both numbers are kept in the QA report, so the plan and the file can be
    // audited against each other instead of the raise happening invisibly.
    const raisedDone = await client.getProject(raisedProject.projectId);
    const qa = raisedDone.jobs
      .filter((job) => job.kind === "final")
      .flatMap((job) => job.artifacts)
      .filter((artifact) => artifact.kind === "qa")
      .pop()!;
    const report = JSON.parse(
      new TextDecoder().decode(
        (
          await downloadArtifactBytes(
            client,
            { projectId: raisedProject.projectId, assetId: qa.artifactId, revision: qa.revision },
            sha256HexBrowserSafe,
          )
        ).bytes,
      ),
    ) as { h264Level?: { authored: number; signalled: number } };
    expect(report.h264Level).toEqual({ authored: 11, signalled: 12 });
    for (const file of [high.file, raised.file]) {
      await execFileAsync("ffmpeg", ["-v", "error", "-xerror", "-i", file, "-f", "null", "-"]);
    }
    client.close();
  }, 240_000);

  it("signals the authored pixel aspect without touching a pixel of the frame", async () => {
    const mediaDir = await makeTempDir("ave-par-");
    const aveHome = await makeTempDir("ave-par-home-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);

    const daemon = await AveDaemon.create({ aveHome });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "par-proj", title: "Pixel aspect" });
    const asset = await importGolden(client, project.projectId, mediaDir, "par");
    const snapshot = await client.getProject(project.projectId);
    const draft: EditPlanDraftV1 = {
      ...clipDraft(snapshot, asset, { tag: "par", intent: "变形宽银幕母版" }),
      outputFrame: { width: 320, height: 180 },
      outputPixelAspect: { num: "4", den: "3" },
    };
    // FilmCraft's `checked_par`: a ratio past 8:1 either way is a damaged file,
    // and a delivery without a picture has nothing to signal.
    for (const [tag, patch, expected] of [
      ["wide", { outputPixelAspect: { num: "9", den: "1" } }, /must stay within/i],
      ["tall", { outputPixelAspect: { num: "1", den: "9" } }, /must stay within/i],
      ["audio", { outputMedia: "audio" }, /no picture to signal a pixel aspect/i],
    ] as const) {
      await expect(
        client.submitPlan({
          requestId: `par-plan-${tag}`,
          runId: `par-run-${tag}`,
          toolCallId: `par-tc-${tag}`,
          draft: { ...draft, ...patch },
        }),
      ).rejects.toThrow(expected);
    }

    const file = await deliver(client, draft, mediaDir, "par");
    const probe = JSON.parse(
      (
        await execFileAsync("ffprobe", [
          "-v", "error", "-select_streams", "v:0",
          "-show_entries", "stream=width,height,sample_aspect_ratio,display_aspect_ratio",
          "-of", "json", file,
        ])
      ).stdout,
    ) as { streams: Array<{ width: number; height: number; sample_aspect_ratio: string; display_aspect_ratio: string }> };
    // The samples are still 320 wide — only the shape the player is told to draw
    // them in changed (320 * 4/3 : 180 = 64:27).
    expect(probe.streams[0]!.width).toBe(320);
    expect(probe.streams[0]!.height).toBe(180);
    expect(probe.streams[0]!.sample_aspect_ratio).toBe("4:3");
    expect(probe.streams[0]!.display_aspect_ratio).toBe("64:27");

    // The same plan without the field keeps square pixels, so the knob is what
    // moved the signal and not the delivery size.
    const square = await client.createProject({ requestId: "sq-proj", title: "Square" });
    const squareAsset = await importGolden(client, square.projectId, mediaDir, "sq");
    const squareSnapshot = await client.getProject(square.projectId);
    const squareFile = await deliver(
      client,
      {
        ...clipDraft(squareSnapshot, squareAsset, { tag: "sq", intent: "方形像素" }),
        outputFrame: { width: 320, height: 180 },
      },
      mediaDir,
      "sq",
    );
    const { stdout: squareProbe } = await execFileAsync("ffprobe", [
      "-v", "error", "-select_streams", "v:0",
      "-show_entries", "stream=sample_aspect_ratio", "-of", "csv=p=0", squareFile,
    ]);
    expect(squareProbe.trim().replace(/,$/, "")).toBe("1:1");
    for (const rendered of [file, squareFile]) {
      await execFileAsync("ffmpeg", ["-v", "error", "-xerror", "-i", rendered, "-f", "null", "-"]);
    }
    client.close();
  }, 240_000);

  it("folds the delivered sound to the authored channel count", async () => {
    const { mediaDir, client } = await openWorkbench("ave-fold-");
    // A stereo source with a full-scale tone in the left channel and silence in the
    // right: folding it to mono is then a measurable −6 dB, not a shape nobody can
    // hear. FilmCraft's fold is `0.5·(L+R)`, so the tone halves; a −3 dB power sum
    // would leave it at −3.
    const source = path.join(mediaDir, "fold-lr.mp4");
    await execFileAsync("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=c=black:s=320x180:r=25:d=2",
      "-f", "lavfi", "-i", "aevalsrc=sin(2*PI*440*t)|0:s=48000:d=2",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", source,
    ]);
    const project = await client.createProject({ requestId: "fd-proj", title: "Fold" });
    const asset = await importMedia(client, project.projectId, source, "fd");
    const snapshot = await client.getProject(project.projectId);
    const base: EditPlanDraftV1 = clipDraft(snapshot, asset, { tag: "fd", intent: "声道折叠" });

    // A delivery without sound has nothing to fold, and the contract only knows the
    // two folds AVE can honour (its mix is stereo, so 5.1 is not a fold but a mix it
    // cannot build).
    await expect(
      client.submitPlan({
        requestId: "fd-plan-silent",
        runId: "fd-run-silent",
        toolCallId: "fd-tc-silent",
        draft: { ...base, includeAudio: false, outputAudioChannels: "mono" },
      }),
    ).rejects.toThrow(/no channels to fold/i);
    await expect(
      client.submitPlan({
        requestId: "fd-plan-surround",
        runId: "fd-run-surround",
        toolCallId: "fd-tc-surround",
        draft: { ...base, outputAudioChannels: "5.1" as never },
      }),
    ).rejects.toThrow();

    /** Channels and peak level of a delivered file. */
    const shape = async (tag: string, channels?: "mono" | "stereo") => {
      const file = await deliver(
        client,
        channels ? { ...base, outputAudioChannels: channels } : base,
        mediaDir,
        tag,
      );
      // JSON, not csv: ffprobe prints a stream's fields in its own order, so a csv
      // row would hand back the sample rate where the channel count was asked for.
      const probed = JSON.parse(
        (
          await execFileAsync("ffprobe", [
            "-v", "error", "-select_streams", "a:0",
            "-show_entries", "stream=channels,sample_rate", "-of", "json", file,
          ])
        ).stdout,
      ) as { streams?: Array<{ channels?: number; sample_rate?: string }> };
      const count = probed.streams?.[0]?.channels;
      const rate = Number(probed.streams?.[0]?.sample_rate);
      // The peak is measured past the first 0.2 s: re-encoding AAC puts a priming
      // transient at the head of the stream whose peak says nothing about the fold.
      const detail = await execFileAsync("ffmpeg", [
        "-nostdin", "-v", "info", "-ss", "0.2", "-i", file, "-af", "volumedetect", "-f", "null", "-",
      ]);
      const peak = /max_volume:\s*(-?[0-9.]+) dB/.exec(detail.stderr)?.[1];
      return { file, channels: count, rate, peak: Number(peak) };
    };

    // The plan that says nothing keeps the mix's own layout, which is what every
    // plan written before the knob did.
    const mix = await shape("fd-mix");
    const mono = await shape("fd-mono", "mono");
    expect(mix.channels).toBe(2);
    expect(mono.channels).toBe(1);
    expect(mix.rate).toBe(48000);
    expect(mono.rate).toBe(48000);
    expect(Math.abs(mix.peak)).toBeLessThan(1);
    // −6.02 dB in theory, ±0.5 dB for AAC's quantisation; a −3 dB power sum would
    // land outside this window, which is the whole point of the measurement.
    expect(mono.peak).toBeGreaterThan(-6.6);
    expect(mono.peak).toBeLessThan(-5.5);

    // Stereo authored on a mix that already is stereo is not a change: the file
    // still carries two channels, so the knob cannot silently reshape the sound
    // when it asks for what is already there.
    const stereo = await shape("fd-stereo", "stereo");
    expect(stereo.channels).toBe(2);
    expect(Math.abs(stereo.peak)).toBeLessThan(1);

    // Folding and normalizing in one delivery: the loudness target is met *after* the
    // fold, so the −14 LUFS the operator asked for is what the mono file measures.
    const folded = await deliver(
      client,
      { ...base, outputAudioChannels: "mono", outputLufs: { num: "-14", den: "1" } },
      mediaDir,
      "fd-mono-lufs",
    );
    const { stderr: loudnessLog } = await execFileAsync("ffmpeg", [
      "-hide_banner", "-nostats", "-i", folded, "-af", "ebur128=peak=true", "-f", "null", "-",
    ]);
    const loudnessSummary = loudnessLog.slice(loudnessLog.lastIndexOf("Summary:"));
    const measuredLufs = Number(/I:\s*(-?[0-9.]+) LUFS/.exec(loudnessSummary)?.[1]);
    expect(measuredLufs).toBeGreaterThan(-14.5);
    expect(measuredLufs).toBeLessThan(-13.5);
    const foldedProbe = JSON.parse(
      (
        await execFileAsync("ffprobe", [
          "-v", "error", "-select_streams", "a:0",
          "-show_entries", "stream=channels", "-of", "json", folded,
        ])
      ).stdout,
    ) as { streams?: Array<{ channels?: number }> };
    expect(foldedProbe.streams?.[0]?.channels).toBe(1);

    // The QA report of the last delivery (mono + loudness) records both numbers, so
    // "the plan said mono" and "the file is mono" are checkable facts rather than a
    // promise.
    const qaArtifacts = (await client.getProject(project.projectId)).jobs
      .filter((job) => job.kind === "final")
      .flatMap((job) => job.artifacts)
      .filter((artifact) => artifact.kind === "qa");
    const foldedReports: Array<{ authored: number; delivered: number | null }> = [];
    for (const artifact of qaArtifacts) {
      const parsed = JSON.parse(
        new TextDecoder().decode(
          (
            await downloadArtifactBytes(
              client,
              { projectId: project.projectId, assetId: artifact.artifactId, revision: artifact.revision },
              sha256HexBrowserSafe,
            )
          ).bytes,
        ),
      ) as { audioChannels?: { authored: number; delivered: number | null } };
      if (parsed.audioChannels) foldedReports.push(parsed.audioChannels);
    }
    // Every delivery that authored a fold says so, and each one names the channel
    // count the file actually has.
    expect(foldedReports).toContainEqual({ authored: 1, delivered: 1 });
    expect(foldedReports).toContainEqual({ authored: 2, delivered: 2 });
    for (const rendered of [mix.file, mono.file, stereo.file, folded]) {
      await execFileAsync("ffmpeg", ["-v", "error", "-xerror", "-i", rendered, "-f", "null", "-"]);
    }
    client.close();
  }, 240_000);

  it("holds the sound level through a crossfade when the curve is equal-power", async () => {
    const { mediaDir, client } = await openWorkbench("ave-acurve-");
    // Two uncorrelated tones, so the curves have something to disagree about: a
    // linear crossfade sums two half-level sources (−3 dB) while an equal-power
    // one keeps the level of a single segment.
    const build = async (tag: string, color: string, frequency: number) => {
      const file = path.join(mediaDir, `${tag}.mp4`);
      await execFileAsync("ffmpeg", [
        "-v", "error", "-y",
        "-f", "lavfi", "-i", `color=c=${color}:s=320x180:r=25:d=1`,
        "-f", "lavfi", "-i", `sine=frequency=${frequency}:sample_rate=48000:d=1`,
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file,
      ]);
      return file;
    };
    const left = await build("ac-left", "red", 440);
    const right = await build("ac-right", "blue", 660);

    /** Overall RMS of one window of the delivered mix, in dBFS. */
    const rmsDb = async (file: string, from: number, to: number) => {
      const { stderr } = await execFileAsync("ffmpeg", [
        "-nostdin", "-ss", from.toFixed(3), "-t", (to - from).toFixed(3), "-i", file,
        "-af", "astats", "-f", "null", "-",
      ]);
      return Number(/RMS level dB: (-?[0-9.]+)/.exec(stderr)?.[1]);
    };

    const render = async (tag: string, curve?: "constantGain" | "constantPower") => {
      const project = await client.createProject({ requestId: `${tag}-proj`, title: tag });
      const leftAsset = await importMedia(client, project.projectId, left, `${tag}-l`);
      const rightAsset = await importMedia(client, project.projectId, right, `${tag}-r`);
      const snapshot = await client.getProject(project.projectId);
      const source = (asset: typeof leftAsset) => {
        const video = asset.streams.find((stream) => stream.kind === "video")!;
        return {
          assetId: asset.assetId,
          assetContentHash: asset.original.sha256,
          streamUid: video.streamUid,
          probeRevision: "1",
        };
      };
      const one = { num: "1", den: "1" };
      const draft: EditPlanDraftV1 = {
        schemaVersion: "video.edit-plan/v1",
        projectId: project.projectId,
        baseTimelineRevision: snapshot.revision,
        baseAssetManifestHash: snapshot.baseAssetManifestHash,
        preferredDeterministicBackendId: "ffmpeg",
        intent: `Crossfade with ${curve ?? "the default curve"}`,
        trimOperations: [
          {
            opId: "trim-ac-1",
            order: "1",
            trackId: "v1",
            clipId: "clip-ac-1",
            source: source(leftAsset),
            sourceRange: { start: { num: "0", den: "1" }, duration: one },
            recordRange: { start: { num: "0", den: "1" }, duration: one },
          },
          {
            opId: "trim-ac-2",
            order: "2",
            trackId: "v1",
            clipId: "clip-ac-2",
            source: source(rightAsset),
            sourceRange: { start: { num: "0", den: "1" }, duration: one },
            recordRange: { start: { num: "1", den: "1" }, duration: one },
          },
        ],
        transformOperations: [],
        audioOperations: [],
        transitionOperations: [
          {
            opId: "tr-ac-1",
            order: "1",
            trackId: "v1",
            clipId: "clip-ac-2",
            leftClipId: "clip-ac-1",
            rightClipId: "clip-ac-2",
            kind: "crossfade",
            duration: { num: "2", den: "5" },
            ...(curve ? { audioCurve: curve } : {}),
          },
        ],
        subtitleOperations: [],
        generationRequests: [],
        qaRequirements: [],
        externalDestinations: [],
        maxCostMicros: "0",
      };
      return deliver(client, draft, mediaDir, tag);
    };

    const powerFile = await render("ac-power", "constantPower");
    const gainFile = await render("ac-gain");
    // The overlap runs 0.6–1.0 s of the 1.6 s programme, so 0.2 s is a steady
    // single segment and 0.8 s is the exact middle of the crossfade.
    const reference = await rmsDb(powerFile, 0.2, 0.28);
    const powerMid = await rmsDb(powerFile, 0.76, 0.84);
    const gainMid = await rmsDb(gainFile, 0.76, 0.84);
    expect(Math.abs(powerMid - reference)).toBeLessThan(0.7);
    expect(gainMid).toBeLessThan(reference - 2);
    expect(powerMid - gainMid).toBeGreaterThan(2);
    for (const file of [powerFile, gainFile]) {
      await execFileAsync("ffmpeg", ["-v", "error", "-xerror", "-i", file, "-f", "null", "-"]);
    }
    client.close();
  }, 240_000);

  it("caps the delivered picture at the authored bitrate", async () => {
    const { mediaDir, client } = await openWorkbench("ave-bitrate-");
    // Noise at 640x360 is the one picture a CRF encoder cannot buy cheaply, so a
    // ceiling that is written and a ceiling that is missing look nothing alike.
    const noisy = path.join(mediaDir, "noisy.mp4");
    await execFileAsync("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "testsrc2=s=640x360:r=25:d=2,noise=alls=40:allf=t",
      "-c:v", "libx264", "-crf", "18", "-pix_fmt", "yuv420p", "-an", noisy,
    ]);

    const project = await client.createProject({ requestId: "kb-proj", title: "Bitrate cap" });
    const asset = await importMedia(client, project.projectId, noisy, "kb");
    const snapshot = await client.getProject(project.projectId);
    const draft: EditPlanDraftV1 = {
      ...clipDraft(snapshot, asset, { tag: "kb", intent: "上传上限 500 kbps" }),
      outputMaxBitrateKbps: "500",
    };
    // A cap below any usable picture, one above any platform, and one asked of a
    // delivery with no picture are all refused before anything renders.
    for (const [tag, patch, expected] of [
      ["tiny", { outputMaxBitrateKbps: "99" }, /must be 100–200000 kbps/i],
      ["huge", { outputMaxBitrateKbps: "200001" }, /must be 100–200000 kbps/i],
      ["audio", { outputMedia: "audio" }, /no picture bitrate to cap/i],
    ] as const) {
      await expect(
        client.submitPlan({
          requestId: `kb-plan-${tag}`,
          runId: `kb-run-${tag}`,
          toolCallId: `kb-tc-${tag}`,
          draft: { ...draft, ...patch },
        }),
      ).rejects.toThrow(expected);
    }

    const cappedFile = await deliver(client, draft, mediaDir, "kb");
    const capped = await videoBitrateKbps(cappedFile);
    // The ceiling holds with room for the muxer's overhead on a two-second file,
    // and the picture still decodes: this is a cap, not a broken stream.
    expect(capped).toBeLessThan(1_200);
    const probed = JSON.parse(
      (
        await execFileAsync("ffprobe", [
          "-v", "error", "-count_frames", "-select_streams", "v:0",
          "-show_entries", "stream=nb_read_frames", "-of", "json", cappedFile,
        ])
      ).stdout,
    ) as { streams: Array<{ nb_read_frames: string }> };
    expect(probed.streams[0]!.nb_read_frames).toBe("50");
    await execFileAsync("ffmpeg", ["-v", "error", "-xerror", "-i", cappedFile, "-f", "null", "-"]);

    // The same plan without the ceiling spends what the picture asks for.
    const other = await client.createProject({ requestId: "kn-proj", title: "No cap" });
    const otherAsset = await importMedia(client, other.projectId, noisy, "kn");
    const otherSnapshot = await client.getProject(other.projectId);
    const uncappedFile = await deliver(
      client,
      clipDraft(otherSnapshot, otherAsset, { tag: "kn", intent: "不限码率" }),
      mediaDir,
      "kn",
    );
    const uncapped = await videoBitrateKbps(uncappedFile);
    expect(uncapped).toBeGreaterThan(capped * 4);
    client.close();
  }, 180_000);

  it("encodes the file at the authored delivery rate without moving a cut", async () => {
    const mediaDir = await makeTempDir("ave-deliverate-");
    // Red / lime / blue, one second each at 25 fps: the colour boundary at 1.0 s is
    // the cut, so a delivery rate that shifts the program would move it.
    const stripes = path.join(mediaDir, "stripes.mp4");
    await execFileAsync("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=c=red:s=320x180:r=25:d=1",
      "-f", "lavfi", "-i", "color=c=lime:s=320x180:r=25:d=1",
      "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=25:d=1",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:d=3",
      "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
      "-map", "[v]", "-map", "3:a",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", stripes,
    ]);

    const daemon = await AveDaemon.create({ aveHome: mediaDir });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "dr-proj-1", title: "Delivery rate" });
    const bytes = await readFile(stripes);
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "stripes.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "dr-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "dr-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const snapshot = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    // A 2 s program on the footage's own 25 fps grid, delivered at 30 fps: the file
    // is re-timed, the program is not.
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "25p 剪辑交付 30p",
      outputRate: { num: "30", den: "1" },
      trimOperations: [
        {
          opId: "trim-dr-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-dr-1",
          source: {
            assetId: asset.assetId,
            assetContentHash: asset.original.sha256,
            streamUid: video.streamUid,
            probeRevision: "1",
          },
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
        },
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };
    // A rate that is not a positive rational is refused before any render.
    await expect(
      client.submitPlan({
        requestId: "dr-plan-bad",
        runId: "dr-run-bad",
        toolCallId: "dr-tc-bad",
        draft: { ...draft, outputRate: { num: "0", den: "1" } },
      }),
    ).rejects.toThrow(/delivery frame rate/);

    const { approval } = await client.submitPlan({
      requestId: "dr-plan-1",
      runId: "dr-run-1",
      toolCallId: "dr-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "dr-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const job = await client.createJob({
      requestId: "dr-job-1",
      projectId: project.projectId,
      approvalId: approval.approvalId,
      grantId: decided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const done = await waitForJobTerminal(client, project.projectId, job.job.jobId, [
      "awaiting_review",
    ]);
    const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
    const downloaded = await downloadArtifactBytes(
      client,
      { projectId: project.projectId, assetId: candidate.artifactId, revision: candidate.revision },
      sha256HexBrowserSafe,
    );
    const outPath = path.join(mediaDir, "delivery-30p.mp4");
    await writeFile(outPath, downloaded.bytes);

    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-count_frames", "-select_streams", "v:0",
      "-show_entries", "stream=avg_frame_rate,nb_read_frames",
      "-show_entries", "format=duration", "-of", "json", outPath,
    ]);
    const probed = JSON.parse(stdout) as {
      format: { duration: string };
      streams: Array<{ avg_frame_rate: string; nb_read_frames: string }>;
    };
    // 2 s at 30 fps: 60 frames, and the program is still 2 s long.
    expect(probed.streams[0]!.avg_frame_rate).toBe("30/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("60");
    expect(Number(probed.format.duration)).toBeCloseTo(2, 2);

    /** Average luma of one frame: red ≈ 76, lime ≈ 150, blue ≈ 29. */
    const luma = async (seconds: number) => {
      const { stdout: out } = await execFileAsync("ffmpeg", [
        "-v", "info", "-nostdin", "-y", "-ss", String(seconds), "-i", outPath,
        "-vf", "signalstats,metadata=mode=print:file=-", "-frames:v", "1", "-an", "-f", "null", "-",
      ]);
      return Number(/lavfi\.signalstats\.YAVG=([0-9.]+)/.exec(out)?.[1]);
    };
    // The cut is still at 1.0 s: re-timing the file must not slide the program.
    expect(await luma(0.9)).toBeLessThan(110);
    const afterCut = await luma(1.1);
    expect(afterCut).toBeGreaterThan(110);
    expect(afterCut).toBeLessThan(190);
    client.close();
  }, 120_000);

  it("delivers a file without a sound track when the plan asks for one", async () => {
    const mediaDir = await makeTempDir("ave-noaudio-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);

    const daemon = await AveDaemon.create({ aveHome: mediaDir });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "na-proj-1", title: "No audio" });
    const bytes = await readFile(path.join(mediaDir, "cfr_25fps_av.mp4"));
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "cfr_25fps_av.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "na-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "na-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const snapshot = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const draftFor = (audio: boolean): EditPlanDraftV1 => ({
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: audio ? "带声音交付" : "无声交付",
      ...(audio ? {} : { includeAudio: false }),
      trimOperations: [
        {
          opId: "trim-na-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-na-1",
          source: {
            assetId: asset.assetId,
            assetContentHash: asset.original.sha256,
            streamUid: video.streamUid,
            probeRevision: "1",
          },
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
        },
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    });

    const previewStreams = async (tag: string, audio: boolean) => {
      const { approval } = await client.submitPlan({
        requestId: `na-plan-${tag}`,
        runId: `na-run-${tag}`,
        toolCallId: `na-tc-${tag}`,
        draft: draftFor(audio),
      });
      const decided = await client.decideApproval({
        requestId: `na-dec-${tag}`,
        approvalId: approval.approvalId,
        expectedRevision: snapshot.revision,
        decision: "approve",
      });
      const job = await client.createJob({
        requestId: `na-job-${tag}`,
        projectId: project.projectId,
        approvalId: approval.approvalId,
        grantId: decided.grant!.grantId,
        expectedRevision: snapshot.revision,
      });
      const done = await waitForJobTerminal(client, project.projectId, job.job.jobId, [
        "awaiting_review",
      ]);
      const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
      const downloaded = await downloadArtifactBytes(
        client,
        { projectId: project.projectId, assetId: candidate.artifactId, revision: candidate.revision },
        sha256HexBrowserSafe,
      );
      const file = path.join(mediaDir, `${tag}-preview.mp4`);
      await writeFile(file, downloaded.bytes);
      const { stdout } = await execFileAsync("ffprobe", [
        "-v", "error", "-show_entries", "stream=codec_type",
        "-show_entries", "format=duration", "-of", "json", file,
      ]);
      const probed = JSON.parse(stdout) as {
        format: { duration: string };
        streams: Array<{ codec_type: string }>;
      };
      return {
        kinds: probed.streams.map((stream) => stream.codec_type).sort(),
        duration: Number(probed.format.duration),
      };
    };

    // The same plan with sound keeps both streams…
    const withSound = await previewStreams("audio", true);
    expect(withSound.kinds).toEqual(["audio", "video"]);
    // …and `includeAudio: false` drops the audio stream instead of muting it: one
    // stream, the same picture and the same length.
    const silent = await previewStreams("silent", false);
    expect(silent.kinds).toEqual(["video"]);
    expect(silent.duration).toBeCloseTo(withSound.duration, 2);
    expect(silent.duration).toBeCloseTo(2, 2);
    client.close();
  }, 120_000);

  it("freezes a segment on the frame the plan holds, while its sound plays on", async () => {
    const mediaDir = await makeTempDir("ave-hold-");
    // Red / lime / blue, one second each, with a tone: the held frame is the only
    // colour the picture may show, and the sound must still be there.
    const stripes = path.join(mediaDir, "stripes.mp4");
    await execFileAsync("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=c=red:s=320x180:r=25:d=1",
      "-f", "lavfi", "-i", "color=c=lime:s=320x180:r=25:d=1",
      "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=25:d=1",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:d=3",
      "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
      "-map", "[v]", "-map", "3:a",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", stripes,
    ]);

    const daemon = await AveDaemon.create({ aveHome: mediaDir });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "hold-proj-1", title: "Frame hold" });
    const bytes = await readFile(stripes);
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "stripes.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "hold-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "hold-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const snapshot = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const source = {
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid: video.streamUid,
      probeRevision: "1",
    };
    // One 2 s slot reading [0, 2) of media — red then lime — so a moving picture
    // would change colour inside the slot and a held one cannot.
    const draftFor = (frameHold: { num: string; den: string }): EditPlanDraftV1 => ({
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: `定格在 ${frameHold.num}/${frameHold.den}s`,
      trimOperations: [
        {
          opId: "trim-hold-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-hold-1",
          source,
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
          frameHold,
        },
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    });
    // 1/5 s is 0.2 s, 6/5 s is 1.2 s: a rational is a pair of integers, so the
    // hold names a frame exactly rather than as a decimal.
    const redAt = { num: "1", den: "5" };
    const limeAt = { num: "6", den: "5" };
    const base = draftFor(redAt);
    // The hold is a media time inside the segment's own window, and a frozen
    // picture cannot also be reversed: both are refused before any render.
    await expect(
      client.submitPlan({
        requestId: "hold-plan-outside",
        runId: "hold-run-outside",
        toolCallId: "hold-tc-outside",
        draft: {
          ...base,
          trimOperations: [
            { ...base.trimOperations[0]!, frameHold: { num: "5", den: "1" } },
          ],
        },
      }),
    ).rejects.toThrow(/frame hold/i);
    await expect(
      client.submitPlan({
        requestId: "hold-plan-rev",
        runId: "hold-run-rev",
        toolCallId: "hold-tc-rev",
        draft: {
          ...base,
          trimOperations: [{ ...base.trimOperations[0]!, reverse: true }],
        },
      }),
    ).rejects.toThrow(/frozen picture/i);

    const previewBytes = async (tag: string, frameHold: { num: string; den: string }) => {
      const { approval } = await client.submitPlan({
        requestId: `hold-plan-${tag}`,
        runId: `hold-run-${tag}`,
        toolCallId: `hold-tc-${tag}`,
        draft: draftFor(frameHold),
      });
      const decided = await client.decideApproval({
        requestId: `hold-dec-${tag}`,
        approvalId: approval.approvalId,
        expectedRevision: snapshot.revision,
        decision: "approve",
      });
      const job = await client.createJob({
        requestId: `hold-job-${tag}`,
        projectId: project.projectId,
        approvalId: approval.approvalId,
        grantId: decided.grant!.grantId,
        expectedRevision: snapshot.revision,
      });
      const done = await waitForJobTerminal(client, project.projectId, job.job.jobId, [
        "awaiting_review",
      ]);
      const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
      const downloaded = await downloadArtifactBytes(
        client,
        { projectId: project.projectId, assetId: candidate.artifactId, revision: candidate.revision },
        sha256HexBrowserSafe,
      );
      const file = path.join(mediaDir, `hold-${tag}-preview.mp4`);
      await writeFile(file, downloaded.bytes);
      return file;
    };

    /** Average luma of one frame: red ≈ 76, lime ≈ 150, blue ≈ 29. */
    const luma = async (file: string, seconds: number) => {
      const { stdout } = await execFileAsync("ffmpeg", [
        "-v", "info", "-nostdin", "-y", "-ss", String(seconds), "-i", file,
        "-vf", "signalstats,metadata=mode=print:file=-", "-frames:v", "1", "-an", "-f", "null", "-",
      ]);
      return Number(/lavfi\.signalstats\.YAVG=([0-9.]+)/.exec(stdout)?.[1]);
    };

    // Held on the red frame: the whole slot stays red, including its tail, where a
    // moving picture would already show the lime card.
    const redHold = await previewBytes("red", redAt);
    for (const at of [0.2, 1.0, 1.9]) {
      expect(await luma(redHold, at)).toBeLessThan(110);
    }
    // Held on the lime frame: the same slot is lime from its first frame, so the
    // colour follows `frameHold` and not the clock.
    const limeHold = await previewBytes("lime", limeAt);
    const firstLime = await luma(limeHold, 0.1);
    expect(firstLime).toBeGreaterThan(110);
    expect(firstLime).toBeLessThan(190);

    // The slot is still 2 s / 50 frames: holding a frame changes the picture, not
    // the program.
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-count_frames", "-select_streams", "v:0",
      "-show_entries", "stream=avg_frame_rate,nb_read_frames",
      "-show_entries", "format=duration", "-of", "json", redHold,
    ]);
    const probed = JSON.parse(stdout) as {
      format: { duration: string };
      streams: Array<{ avg_frame_rate: string; nb_read_frames: string }>;
    };
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("50");
    expect(Number(probed.format.duration)).toBeCloseTo(2, 2);
    // …and the sound kept playing: the hold is a picture property.
    const { stderr } = await execFileAsync("ffmpeg", [
      "-v", "info", "-nostdin", "-i", redHold, "-map", "0:a:0", "-af", "volumedetect",
      "-f", "null", "-",
    ]);
    const meanVolume = Number(/mean_volume: (-?[0-9.]+) dB/.exec(stderr)?.[1]);
    expect(meanVolume).toBeGreaterThan(-40);
    client.close();
  }, 120_000);

  it("plays one segment forwards and the next backwards, proven by the colours they reach", async () => {
    const mediaDir = await makeTempDir("ave-reverse-");
    const stripes = path.join(mediaDir, "stripes.mp4");
    await execFileAsync("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=c=red:s=320x180:r=25:d=1",
      "-f", "lavfi", "-i", "color=c=lime:s=320x180:r=25:d=1",
      "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=25:d=1",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:d=3",
      "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
      "-map", "[v]", "-map", "3:a",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", stripes,
    ]);

    const daemon = await AveDaemon.create({ aveHome: mediaDir });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "rev-proj-1", title: "Reverse" });
    const bytes = await readFile(stripes);
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "stripes.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "reverse-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "rev-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const snapshot = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const source = {
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid: video.streamUid,
      probeRevision: "1",
    };
    // The same 1.4 s window twice: forwards at [0, 1.4) and backwards at
    // [1.4, 2.8). One render therefore contains both directions, and the colour at
    // each end says which one is which.
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "一段正向一段倒放",
      trimOperations: [
        {
          opId: "trim-rev-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-rev-1",
          source,
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "7", den: "5" } },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "7", den: "5" } },
        },
        {
          opId: "trim-rev-2",
          order: "2",
          trackId: "v1",
          clipId: "clip-rev-2",
          source,
          sourceRange: { start: { num: "7", den: "5" }, duration: { num: "7", den: "5" } },
          recordRange: { start: { num: "7", den: "5" }, duration: { num: "7", den: "5" } },
          reverse: true,
        },
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };
    const { approval } = await client.submitPlan({
      requestId: "rev-plan-1",
      runId: "rev-run-1",
      toolCallId: "rev-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "rev-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "rev-job-1",
      projectId: project.projectId,
      approvalId: approval.approvalId,
      grantId: decided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const done = await waitForJobTerminal(client, project.projectId, jobRes.job.jobId, [
      "awaiting_review",
    ]);
    const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
    const downloaded = await downloadArtifactBytes(
      client,
      {
        projectId: project.projectId,
        assetId: candidate.artifactId,
        revision: candidate.revision,
      },
      sha256HexBrowserSafe,
    );
    const outPath = path.join(mediaDir, "reverse-preview.mp4");
    await writeFile(outPath, downloaded.bytes);

    const luma = async (seconds: number) => {
      const { stdout } = await execFileAsync("ffmpeg", [
        "-v", "info", "-nostdin", "-y", "-ss", String(seconds), "-i", outPath,
        "-vf", "signalstats,metadata=mode=print:file=-", "-frames:v", "1", "-an", "-f", "null", "-",
      ]);
      return Number(/lavfi\.signalstats\.YAVG=([0-9.]+)/.exec(stdout)?.[1]);
    };

    // Segment 1 forwards: red, then lime at its tail (source 1.4 s is the lime card).
    expect(await luma(0.2)).toBeLessThan(110);
    const firstTail = await luma(1.3);
    expect(firstTail).toBeGreaterThan(110);
    expect(firstTail).toBeLessThan(190);
    // Segment 2 backwards: it starts on the window's *end* (source 2.7 s = blue)
    // and finishes on its start (source 1.5 s = lime). Forwards, both readings
    // would be swapped — that is the whole proof.
    expect(await luma(1.5)).toBeLessThan(70);
    expect(await luma(2.7)).toBeGreaterThan(110);

    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-count_frames", "-select_streams", "v:0",
      "-show_entries", "stream=avg_frame_rate,nb_read_frames",
      "-show_entries", "format=duration", "-of", "json", outPath,
    ]);
    const probed = JSON.parse(stdout) as {
      format: { duration: string };
      streams: Array<{ avg_frame_rate: string; nb_read_frames: string }>;
    };
    // Reversing changes the order of the frames, not their number or the program.
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("70");
    expect(Number(probed.format.duration)).toBeCloseTo(2.8, 2);
    client.close();
  }, 120_000);

  it("delivers only the authored slice of the program, moving the captions with it", async () => {
    const mediaDir = await makeTempDir("ave-range-");
    const stripes = path.join(mediaDir, "stripes.mp4");
    await execFileAsync("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=c=red:s=320x180:r=25:d=1",
      "-f", "lavfi", "-i", "color=c=lime:s=320x180:r=25:d=1",
      "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=25:d=1",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:d=3",
      "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
      "-map", "[v]", "-map", "3:a",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", stripes,
    ]);

    const daemon = await AveDaemon.create({ aveHome: mediaDir });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "range-proj-1", title: "Range" });
    const bytes = await readFile(stripes);
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "stripes.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "range-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "range-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const snapshot = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const source = {
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid: video.streamUid,
      probeRevision: "1",
    };
    // A three-second program (red / lime / blue) delivering only its middle
    // second: 25 frames of pure lime, and a cue that sat at 1.2–1.8 s of the
    // program has to arrive at 0.2–0.8 s of the file.
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "只交付中间一秒",
      outputRange: { start: { num: "1", den: "1" }, duration: { num: "1", den: "1" } },
      trimOperations: [
        {
          opId: "trim-range-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-range-1",
          source,
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "3", den: "1" } },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "3", den: "1" } },
        },
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [
        {
          opId: "caption-range-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-range-1",
          cueId: "cue-range-1",
          range: { start: { num: "6", den: "5" }, duration: { num: "3", den: "5" } },
          text: "区间字幕",
          mode: "metadata",
        },
      ],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };

    // A slice that leaves the program is refused before approval: the range is a
    // part of the timeline, not a second timeline.
    await expect(
      client.submitPlan({
        requestId: "range-plan-bad",
        runId: "range-run-bad",
        toolCallId: "range-tc-bad",
        draft: { ...draft, outputRange: { start: { num: "2", den: "1" }, duration: { num: "2", den: "1" } } },
      }),
    ).rejects.toThrow(/must fit inside the program/);

    const { approval } = await client.submitPlan({
      requestId: "range-plan-1",
      runId: "range-run-1",
      toolCallId: "range-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "range-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "range-job-1",
      projectId: project.projectId,
      approvalId: approval.approvalId,
      grantId: decided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const done = await waitForJobTerminal(client, project.projectId, jobRes.job.jobId, [
      "awaiting_review",
    ]);
    const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
    const downloaded = await downloadArtifactBytes(
      client,
      {
        projectId: project.projectId,
        assetId: candidate.artifactId,
        revision: candidate.revision,
      },
      sha256HexBrowserSafe,
    );
    const outPath = path.join(mediaDir, "range-preview.mp4");
    await writeFile(outPath, downloaded.bytes);

    const luma = async (seconds: number) => {
      const { stdout } = await execFileAsync("ffmpeg", [
        "-v", "info", "-nostdin", "-y", "-ss", String(seconds), "-i", outPath,
        "-vf", "signalstats,metadata=mode=print:file=-", "-frames:v", "1", "-an", "-f", "null", "-",
      ]);
      return Number(/lavfi\.signalstats\.YAVG=([0-9.]+)/.exec(stdout)?.[1]);
    };
    // Lime at both ends: the red second was dropped in front of the slice and the
    // blue one after it, so this can only be the authored second.
    const head = await luma(0.1);
    expect(head).toBeGreaterThan(110);
    expect(head).toBeLessThan(190);
    const tail = await luma(0.9);
    expect(tail).toBeGreaterThan(110);
    expect(tail).toBeLessThan(190);

    const { stdout: probed } = await execFileAsync("ffprobe", [
      "-v", "error", "-count_frames", "-select_streams", "v:0",
      "-show_entries", "stream=avg_frame_rate,nb_read_frames",
      "-show_entries", "format=duration", "-of", "json", outPath,
    ]);
    const probe = JSON.parse(probed) as {
      format: { duration: string };
      streams: Array<{ avg_frame_rate: string; nb_read_frames: string }>;
    };
    expect(probe.streams[0]!.nb_read_frames).toBe("25");
    expect(Number(probe.format.duration)).toBeCloseTo(1, 2);

    // The sidecar cue moved with the slice: program 1.2–1.8 s → file 0.2–0.8 s.
    const { stdout: srt } = await execFileAsync("ffmpeg", [
      "-v", "error", "-i", outPath, "-map", "0:s:0", "-f", "srt", "-",
    ]);
    expect(srt).toContain("区间字幕");
    expect(srt).toContain("00:00:00,200 --> 00:00:00,800");
    await execFileAsync("ffmpeg", ["-v", "error", "-xerror", "-i", outPath, "-f", "null", "-"]);
    client.close();
  }, 120_000);

  it("encodes on an authored sequence rate instead of the footage's", async () => {
    const mediaDir = await makeTempDir("ave-rate-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);

    const daemon = await AveDaemon.create({ aveHome: mediaDir });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "rate-proj-1", title: "Authored rate" });
    const bytes = await readFile(path.join(mediaDir, "cfr_25fps_av.mp4"));
    const clip = await new SourceImport(
      project.projectId,
      {
        name: "cfr_25fps_av.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "rate-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "rate-an-1",
      projectId: project.projectId,
      assetId: clip.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const snapshot = await client.getProject(project.projectId);
    const video = clip.streams.find((stream) => stream.kind === "video")!;
    expect(video.averageRate).toEqual({ num: "25", den: "1" });
    const source = {
      assetId: clip.assetId,
      assetContentHash: clip.original.sha256,
      streamUid: video.streamUid,
      probeRevision: "1",
    };
    const segment = (index: number, start: string, duration: string) => ({
      opId: `trim-rate-${index}`,
      order: String(index),
      trackId: "v1" as const,
      clipId: `clip-rate-${index}`,
      source,
      sourceRange: { start: { num: "0", den: "1" }, duration: { num: duration, den: "1" } },
      recordRange: { start: { num: start, den: "1" }, duration: { num: duration, den: "1" } },
    });
    // 1 s + 1 s of 25 fps footage, delivered on a 30 fps grid: the program keeps
    // its 2.0 s length and gains the frames 30 fps needs.
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "作者帧率 30",
      sequenceRate: { num: "30", den: "1" },
      trimOperations: [segment(1, "0", "1"), segment(2, "1", "1")],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };
    const { approval } = await client.submitPlan({
      requestId: "rate-plan-1",
      runId: "rate-run-1",
      toolCallId: "rate-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "rate-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "rate-job-1",
      projectId: project.projectId,
      approvalId: approval.approvalId,
      grantId: decided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const done = await waitForJobTerminal(client, project.projectId, jobRes.job.jobId, [
      "awaiting_review",
    ]);
    const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
    const downloaded = await downloadArtifactBytes(
      client,
      {
        projectId: project.projectId,
        assetId: candidate.artifactId,
        revision: candidate.revision,
      },
      sha256HexBrowserSafe,
    );
    const outPath = path.join(mediaDir, "rate-preview.mp4");
    await writeFile(outPath, downloaded.bytes);

    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-count_frames", "-select_streams", "v:0",
      "-show_entries", "stream=avg_frame_rate,nb_read_frames,r_frame_rate",
      "-show_entries", "format=duration", "-of", "json", outPath,
    ]);
    const probed = JSON.parse(stdout) as {
      format: { duration: string };
      streams: Array<{ avg_frame_rate: string; r_frame_rate: string; nb_read_frames: string }>;
    };
    // 2.0 s on a 30 fps grid is 60 frames — the 25 fps footage was re-timed, not
    // stretched, so the program still lasts two seconds.
    expect(probed.streams[0]!.avg_frame_rate).toBe("30/1");
    expect(probed.streams[0]!.r_frame_rate).toBe("30/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("60");
    expect(Number(probed.format.duration)).toBeCloseTo(2, 3);
    client.close();
  }, 120_000);

  it("holds an imported still picture for its whole segment on the sequence grid", async () => {
    const mediaDir = await makeTempDir("ave-still-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);
    // One orange frame. A still has no duration of its own, so the only thing
    // that can give it one is the length of the clip that placed it.
    const cardPath = path.join(mediaDir, "card.png");
    await execFileAsync("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "color=c=orange:s=320x180:d=1",
      "-frames:v", "1", "-y", cardPath,
    ]);

    const daemon = await AveDaemon.create({ aveHome: mediaDir });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "still-proj-1", title: "Stills" });
    const upload = async (name: string, type: string, bytes: Uint8Array, requestId: string) =>
      new SourceImport(
        project.projectId,
        {
          name,
          size: bytes.byteLength,
          type,
          slice: (s = 0, e = bytes.byteLength) => ({
            arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
          }),
        },
        requestId,
      ).transfer(createUploadChannels(client), sha256HexBrowserSafe);

    const videoBytes = await readFile(path.join(mediaDir, "cfr_25fps_av.mp4"));
    const clip = await upload("cfr_25fps_av.mp4", "video/mp4", videoBytes, "still-up-1");
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "still-an-1",
      projectId: project.projectId,
      assetId: clip.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const cardBytes = await readFile(cardPath);
    const card = await upload("card.png", "image/png", cardBytes, "still-up-2");
    const cardVideo = card.streams.find((stream) => stream.kind === "video")!;
    // The probe records the still at import: the file is read by an image demuxer,
    // so it holds one picture and no rate, and the asset says so.
    expect(cardVideo.still).toBe(true);
    expect(cardVideo.averageRate).toBeUndefined();
    expect(cardVideo.width).toBe(320);
    expect(cardVideo.height).toBe(180);
    expect(clip.streams.find((stream) => stream.kind === "video")!.still).toBeUndefined();
    // A still offers no sound, and a proxy is still made so the pool can show it.
    expect(card.streams.filter((stream) => stream.kind === "audio")).toHaveLength(0);
    expect(card.proxy).toBeDefined();

    const snapshot = await client.getProject(project.projectId);
    const video = clip.streams.find((stream) => stream.kind === "video")!;
    const sourceOf = (asset: SourceAsset, streamUid: string) => ({
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid,
      probeRevision: "1",
    });
    // 1 s of real 25 fps footage, then the photograph held for 2 s. The still's
    // source range starts at zero and matches its record range, so the renderer
    // has to loop one frame into two seconds of program.
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "视频接静帧",
      trimOperations: [
        {
          opId: "trim-still-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-still-1",
          source: sourceOf(clip, video.streamUid),
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "1", den: "1" } },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "1", den: "1" } },
        },
        {
          opId: "trim-still-2",
          order: "2",
          trackId: "v1",
          clipId: "clip-still-2",
          source: sourceOf(card, cardVideo.streamUid),
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } },
          recordRange: { start: { num: "1", den: "1" }, duration: { num: "2", den: "1" } },
        },
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };
    const { approval } = await client.submitPlan({
      requestId: "still-plan-1",
      runId: "still-run-1",
      toolCallId: "still-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "still-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "still-job-1",
      projectId: project.projectId,
      approvalId: approval.approvalId,
      grantId: decided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const done = await waitForJobTerminal(client, project.projectId, jobRes.job.jobId, [
      "awaiting_review",
    ]);
    const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
    const downloaded = await downloadArtifactBytes(
      client,
      {
        projectId: project.projectId,
        assetId: candidate.artifactId,
        revision: candidate.revision,
      },
      sha256HexBrowserSafe,
    );
    const outPath = path.join(mediaDir, "still-preview.mp4");
    await writeFile(outPath, downloaded.bytes);

    /** Average luma of one frame, the same measure for the source and the render. */
    const luma = async (file: string, seconds: number) => {
      const { stdout } = await execFileAsync("ffmpeg", [
        "-v", "info", "-nostdin", "-y", "-ss", String(seconds), "-i", file,
        "-vf", "signalstats,metadata=mode=print:file=-", "-frames:v", "1", "-an", "-f", "null", "-",
      ]);
      return Number(/lavfi\.signalstats\.YAVG=([0-9.]+)/.exec(stdout)?.[1]);
    };

    // The program is 1 s + 2 s at the grid rate, not one frame of still.
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-count_frames", "-select_streams", "v:0",
      "-show_entries", "stream=width,height,avg_frame_rate,nb_read_frames",
      "-show_entries", "format=duration", "-of", "json", outPath,
    ]);
    const probed = JSON.parse(stdout) as {
      format: { duration: string };
      streams: Array<{ width: number; height: number; avg_frame_rate: string; nb_read_frames: string }>;
    };
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.width).toBe(640);
    expect(probed.streams[0]!.height).toBe(360);
    expect(probed.streams[0]!.nb_read_frames).toBe("75");
    expect(Number(probed.format.duration)).toBeCloseTo(3, 3);

    // The photograph is what covers the last two seconds, and it holds the same
    // picture for both of them.
    const cardLuma = await luma(cardPath, 0);
    expect(cardLuma).toBeGreaterThan(60);
    const halfwayThrough = await luma(outPath, 1.5);
    const lateInTheHold = await luma(outPath, 2.9);
    expect(Math.abs(halfwayThrough - cardLuma)).toBeLessThan(4);
    expect(Math.abs(lateInTheHold - cardLuma)).toBeLessThan(4);
    // …and the footage before it is not the photograph.
    expect(Math.abs((await luma(outPath, 0.5)) - cardLuma)).toBeGreaterThan(20);
    client.close();
  }, 120_000);

  it("renders each clip from its own source in-point, proven against the source frames", async () => {
    const mediaDir = await makeTempDir("ave-inpoint-");
    // One second each of red / lime / blue: an in-point mistake changes the colour,
    // which no re-encode can hide (the golden sample is too static to tell 0.7 s
    // from 1.2 s apart — measured YMAX 3).
    const stripes = path.join(mediaDir, "stripes.mp4");
    await execFileAsync("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=c=red:s=320x180:r=25:d=1",
      "-f", "lavfi", "-i", "color=c=lime:s=320x180:r=25:d=1",
      "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=25:d=1",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:d=3",
      "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
      "-map", "[v]", "-map", "3:a",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", stripes,
    ]);

    const daemon = await AveDaemon.create({ aveHome: mediaDir });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "in-proj-1", title: "In points" });
    const bytes = await readFile(stripes);
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "stripes.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "in-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "in-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const snapshot = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const source = {
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid: video.streamUid,
      probeRevision: "1",
    };
    // Two windows of the same asset, retyped the way the band's 逐段 row does:
    // clip 1 = source [0.5, 1.5), clip 2 = source [1.0, 2.4). Program = 2.4 s.
    const segment = (index: number, start: Rational, duration: Rational) => ({
      opId: `trim-in-${index}`,
      order: String(index),
      trackId: "v1" as const,
      clipId: `clip-in-${index}`,
      source,
      sourceRange: { start, duration },
      recordRange: {
        start: { num: index === 1 ? "0" : "1", den: "1" },
        duration,
      },
    });
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "两个不同入点的片段",
      trimOperations: [
        segment(1, { num: "1", den: "2" }, { num: "1", den: "1" }),
        segment(2, { num: "1", den: "1" }, { num: "7", den: "5" }),
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };
    const { approval } = await client.submitPlan({
      requestId: "in-plan-1",
      runId: "in-run-1",
      toolCallId: "in-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "in-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "in-job-1",
      projectId: project.projectId,
      approvalId: approval.approvalId,
      grantId: decided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const done = await waitForJobTerminal(client, project.projectId, jobRes.job.jobId, [
      "awaiting_review",
    ]);
    const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
    const downloaded = await downloadArtifactBytes(
      client,
      { projectId: project.projectId, assetId: candidate.artifactId, revision: candidate.revision },
      sha256HexBrowserSafe,
    );
    const outPath = path.join(mediaDir, "inpoints-preview.mp4");
    await writeFile(outPath, downloaded.bytes);

    /** Decode one frame from each input and report the brightest pixel difference. */
    const frameDiff = async (left: string, leftSec: number, right: string, rightSec: number) => {
      const grab = async (file: string, seconds: number, tag: string) => {
        const frame = path.join(mediaDir, `${tag}.png`);
        await execFileAsync("ffmpeg", [
          "-v", "error", "-y", "-ss", String(seconds), "-i", file, "-frames:v", "1", frame,
        ]);
        return frame;
      };
      const a = await grab(left, leftSec, `l-${leftSec}`);
      const b = await grab(right, rightSec, `r-${rightSec}`);
      const { stdout } = await execFileAsync("ffmpeg", [
        "-v", "info", "-nostdin", "-y", "-i", a, "-i", b,
        "-filter_complex",
        // The candidate is the 640x360 preview, the reference is the 320x180 source,
        // so both sides are conformed before the difference.
        "[0:v]scale=320:180[a];[1:v]scale=320:180[b];[a][b]blend=all_mode=difference,format=gray,signalstats,metadata=mode=print:file=-",
        "-frames:v", "1", "-f", "null", "-",
      ]);
      const match = /lavfi\.signalstats\.YMAX=([0-9.]+)/.exec(stdout);
      return Number(match?.[1]);
    };

    // Program 0.2 s is source 0.7 s of clip 1 (in-point 0.5 + 0.2) …
    const firstInPoint = await frameDiff(outPath, 0.2, stripes, 0.7);
    // … and program 1.2 s is source 1.2 s of clip 2 (in-point 1.0 + 0.2).
    const secondInPoint = await frameDiff(outPath, 1.2, stripes, 1.2);
    // The wrong in-point would land on different content: use that as the control.
    const wrongContent = await frameDiff(outPath, 0.2, stripes, 1.2);
    expect(firstInPoint).toBeLessThan(20);
    expect(secondInPoint).toBeLessThan(20);
    expect(wrongContent).toBeGreaterThan(firstInPoint * 3);

    // 1.0 s + 1.4 s = 2.4 s of program at 25 fps, whatever the in-points were.
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-count_frames", "-select_streams", "v:0",
      "-show_entries", "stream=avg_frame_rate,nb_read_frames",
      "-show_entries", "format=duration", "-of", "json", outPath,
    ]);
    const probed = JSON.parse(stdout) as {
      format: { duration: string };
      streams: Array<{ avg_frame_rate: string; nb_read_frames: string }>;
    };
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("60");
    expect(Number(probed.format.duration)).toBeCloseTo(2.4, 3);
    client.close();
  }, 120_000);

  it("carries per-clip captions as a mov_text sidecar timed in program order", async () => {
    const mediaDir = await makeTempDir("ave-caption-media-");
    const aveHome = await makeTempDir("ave-caption-home-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);

    const daemon = await AveDaemon.create({ aveHome });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "cap-proj-1", title: "Captions" });
    const bytes = await readFile(path.join(mediaDir, "cfr_25fps_av.mp4"));
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "cfr_25fps_av.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "cap-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "cap-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const snap = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const source = {
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid: video.streamUid,
      probeRevision: "1",
    };
    const clip = (index: number, duration: { num: string; den: string }, start: string) => ({
      opId: `trim-cap-${index}`,
      order: String(index),
      trackId: "v1" as const,
      clipId: `clip-cap-${index}`,
      source,
      sourceRange: { start: { num: "0", den: "1" }, duration },
      recordRange: { start: { num: start, den: "1" }, duration },
    });
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snap.revision,
      baseAssetManifestHash: snap.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "Two captioned segments with a 0.4 s dissolve",
      trimOperations: [
        clip(1, { num: "2", den: "1" }, "0"),
        clip(2, { num: "8", den: "5" }, "2"),
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [
        {
          opId: "tr-cap-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-cap-2",
          leftClipId: "clip-cap-1",
          rightClipId: "clip-cap-2",
          kind: "crossfade",
          duration: { num: "2", den: "5" },
        },
      ],
      // Program time: the second cue starts where the dissolve ends (1.6 s), not at 2 s.
      subtitleOperations: [
        {
          opId: "caption-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-cap-1",
          cueId: "cue-1",
          range: { start: { num: "0", den: "1" }, duration: { num: "8", den: "5" } },
          text: "开场白",
          mode: "metadata",
        },
        {
          opId: "caption-2",
          order: "2",
          trackId: "v1",
          clipId: "clip-cap-2",
          cueId: "cue-2",
          range: { start: { num: "8", den: "5" }, duration: { num: "8", den: "5" } },
          text: "第二句",
          mode: "metadata",
        },
      ],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };

    // A cue that overruns the dissolved program is refused before approval.
    await expect(
      client.submitPlan({
        requestId: "cap-plan-bad",
        runId: "cap-run-bad",
        toolCallId: "cap-tc-bad",
        draft: {
          ...draft,
          subtitleOperations: [
            draft.subtitleOperations[0]!,
            {
              ...draft.subtitleOperations[1]!,
              range: { start: { num: "8", den: "5" }, duration: { num: "2", den: "1" } },
            },
          ],
        },
      }),
    ).rejects.toThrow(/past the output duration/);

    const { approval } = await client.submitPlan({
      requestId: "cap-plan-1",
      runId: "cap-run-1",
      toolCallId: "cap-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "cap-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snap.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "cap-job-1",
      projectId: project.projectId,
      approvalId: approval.approvalId,
      grantId: decided.grant!.grantId,
      expectedRevision: snap.revision,
    });
    const done = await waitForJobTerminal(client, project.projectId, jobRes.job.jobId, [
      "awaiting_review",
    ]);
    const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
    const downloaded = await downloadArtifactBytes(
      client,
      { projectId: project.projectId, assetId: candidate.artifactId, revision: candidate.revision },
      sha256HexBrowserSafe,
    );
    const outPath = path.join(mediaDir, "captioned-preview.mp4");
    await writeFile(outPath, downloaded.bytes);

    const { stdout: probed } = await execFileAsync("ffprobe", [
      "-v", "error", "-show_entries", "stream=codec_type,codec_name",
      "-of", "json", outPath,
    ]);
    const streams = (JSON.parse(probed) as { streams: Array<{ codec_type: string; codec_name: string }> }).streams;
    expect(streams.find((stream) => stream.codec_type === "video")?.codec_name).toBe("h264");
    expect(streams.find((stream) => stream.codec_type === "audio")?.codec_name).toBe("aac");
    expect(streams.find((stream) => stream.codec_type === "subtitle")?.codec_name).toBe("mov_text");

    // The sidecar carries both cues on the rendered program clock.
    const { stdout: srt } = await execFileAsync("ffmpeg", [
      "-v", "error", "-i", outPath, "-map", "0:s:0", "-f", "srt", "-",
    ]);
    expect(srt).toContain("开场白");
    expect(srt).toContain("第二句");
    expect(srt).toContain("00:00:00,000 --> 00:00:01,600");
    expect(srt).toContain("00:00:01,600 --> 00:00:03,200");
    await execFileAsync("ffmpeg", ["-v", "error", "-xerror", "-i", outPath, "-f", "null", "-"]);
    client.close();
  }, 60_000);

  it("carries several cues per shot and a cue that runs across the cut", async () => {
    const mediaDir = await makeTempDir("ave-cue-list-media-");
    const aveHome = await makeTempDir("ave-cue-list-home-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);

    const daemon = await AveDaemon.create({ aveHome });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "cue-list-proj", title: "Cue list" });
    const bytes = await readFile(path.join(mediaDir, "cfr_25fps_av.mp4"));
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "cfr_25fps_av.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "cue-list-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "cue-list-an",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const snap = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const source = {
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid: video.streamUid,
      probeRevision: "1",
    };
    const clip = (index: number, duration: { num: string; den: string }, start: string) => ({
      opId: `trim-cue-${index}`,
      order: String(index),
      trackId: "v1" as const,
      clipId: `clip-cue-${index}`,
      source,
      sourceRange: { start: { num: "0", den: "1" }, duration },
      recordRange: { start: { num: start, den: "1" }, duration },
    });
    // FilmCraft's caption track is a cue list, not one cue per clip: two lines
    // share the first shot, and the third line starts inside the second shot but
    // keeps drawing past the cut — so its span straddles two clips.
    const cues = [
      { cueId: "cue-a", clipId: "clip-cue-1", start: "0", duration: "4", text: "第一次开口" },
      { cueId: "cue-b", clipId: "clip-cue-1", start: "4", duration: "3", text: "同一镜头第二句" },
      { cueId: "cue-c", clipId: "clip-cue-2", start: "7", duration: "6", text: "跨过剪辑点" },
    ];
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snap.revision,
      baseAssetManifestHash: snap.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "Two cues in one shot and one cue across the cut",
      trimOperations: [
        clip(1, { num: "2", den: "1" }, "0"),
        clip(2, { num: "8", den: "5" }, "2"),
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: cues.map((cue, index) => ({
        opId: `caption-cue-${index + 1}`,
        order: String(index + 1),
        trackId: "v1" as const,
        clipId: cue.clipId,
        cueId: cue.cueId,
        range: {
          start: { num: String(cue.start), den: "5" },
          duration: { num: String(cue.duration), den: "5" },
        },
        text: cue.text,
        mode: "metadata" as const,
      })),
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };

    const { approval } = await client.submitPlan({
      requestId: "cue-list-plan",
      runId: "cue-list-run",
      toolCallId: "cue-list-tc",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "cue-list-dec",
      approvalId: approval.approvalId,
      expectedRevision: snap.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "cue-list-job",
      projectId: project.projectId,
      approvalId: approval.approvalId,
      grantId: decided.grant!.grantId,
      expectedRevision: snap.revision,
    });
    const done = await waitForJobTerminal(client, project.projectId, jobRes.job.jobId, [
      "awaiting_review",
    ]);
    const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
    const downloaded = await downloadArtifactBytes(
      client,
      { projectId: project.projectId, assetId: candidate.artifactId, revision: candidate.revision },
      sha256HexBrowserSafe,
    );
    const outPath = path.join(mediaDir, "cue-list-preview.mp4");
    await writeFile(outPath, downloaded.bytes);

    // The sidecar keeps all three cues on the program clock: 0.8 s and 0.6 s of
    // the first shot, then a line that starts at 1.4 s and runs to 2.6 s, i.e.
    // 0.6 s of the second shot after the cut at 2.0 s.
    const { stdout: srt } = await execFileAsync("ffmpeg", [
      "-v", "error", "-i", outPath, "-map", "0:s:0", "-f", "srt", "-",
    ]);
    expect(srt).toContain("00:00:00,000 --> 00:00:00,800");
    expect(srt).toContain("00:00:00,800 --> 00:00:01,400");
    expect(srt).toContain("00:00:01,400 --> 00:00:02,600");
    expect(srt.indexOf("第一次开口")).toBeLessThan(srt.indexOf("同一镜头第二句"));
    expect(srt.indexOf("同一镜头第二句")).toBeLessThan(srt.indexOf("跨过剪辑点"));
    // Still a normal deliverable: full decode, both segments on the record clock.
    const { stdout: probed } = await execFileAsync("ffprobe", [
      "-v", "error", "-show_entries", "format=duration", "-of", "json", outPath,
    ]);
    expect(Number((JSON.parse(probed) as { format: { duration: string } }).format.duration)).toBeCloseTo(
      3.6,
      1,
    );
    await execFileAsync("ffmpeg", ["-v", "error", "-xerror", "-i", outPath, "-f", "null", "-"]);
    client.close();
  }, 60_000);

  it("burns each cue into its own band and size, proven by pixels", async (ctx) => {
    const mediaDir = await makeTempDir("ave-burn-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);

    const daemon = await AveDaemon.create({ aveHome: mediaDir });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    // Burn-in needs libass plus fontconfig fonts; the plan says so on hosts that
    // have neither, and the placement claim is only checkable where it can draw.
    const capabilities = await client.getCapabilities();
    if (!capabilities.features.includes("burn-in-subtitles")) {
      client.close();
      ctx.skip();
      return;
    }

    const project = await client.createProject({ requestId: "burn-proj-1", title: "Burn-in" });
    const bytes = await readFile(path.join(mediaDir, "cfr_25fps_av.mp4"));
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "cfr_25fps_av.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "burn-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "burn-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const source = {
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid: video.streamUid,
      probeRevision: "1",
    };
    const segment = (index: number, start: Rational, duration: Rational) => ({
      opId: `trim-burn-${index}`,
      order: String(index),
      trackId: "v1" as const,
      clipId: `clip-burn-${index}`,
      source,
      sourceRange: { start: { num: "0", den: "1" }, duration },
      recordRange: { start, duration },
    });
    const cue = (
      index: number,
      start: Rational,
      duration: Rational,
      text: string,
      style?: { anchor: "bottom" | "top"; size: "small" | "medium" | "large" },
    ) => ({
      opId: `caption-burn-${index}`,
      order: String(index),
      trackId: "v1" as const,
      clipId: `clip-burn-${index}`,
      cueId: `cue-burn-${index}`,
      range: { start, duration },
      text,
      mode: "burn-in" as const,
      ...(style ? { style } : {}),
    });
    // 2.0 s + 1.6 s, no transition: cue 1 owns the bottom band of the first clip,
    // cue 2 the top band of the second one at the large tier.
    const plan = (subtitleOperations: EditPlanDraftV1["subtitleOperations"], tag: string) => {
      const draft: EditPlanDraftV1 = {
        schemaVersion: "video.edit-plan/v1",
        projectId: project.projectId,
        baseTimelineRevision: "1",
        baseAssetManifestHash: "0".repeat(64),
        preferredDeterministicBackendId: "ffmpeg",
        intent: `Burn-in ${tag}`,
        trimOperations: [
          segment(1, { num: "0", den: "1" }, { num: "2", den: "1" }),
          segment(2, { num: "2", den: "1" }, { num: "8", den: "5" }),
        ],
        transformOperations: [],
        audioOperations: [],
        transitionOperations: [],
        subtitleOperations,
        generationRequests: [],
        qaRequirements: [],
        externalDestinations: [],
        maxCostMicros: "0",
      };
      return draft;
    };

    const render = async (draft: EditPlanDraftV1, tag: string) => {
      const snapshot = await client.getProject(project.projectId);
      const { approval } = await client.submitPlan({
        requestId: `burn-plan-${tag}`,
        runId: `burn-run-${tag}`,
        toolCallId: `burn-tc-${tag}`,
        draft: {
          ...draft,
          baseTimelineRevision: snapshot.revision,
          baseAssetManifestHash: snapshot.baseAssetManifestHash,
        },
      });
      const decided = await client.decideApproval({
        requestId: `burn-dec-${tag}`,
        approvalId: approval.approvalId,
        expectedRevision: snapshot.revision,
        decision: "approve",
      });
      const jobRes = await client.createJob({
        requestId: `burn-job-${tag}`,
        projectId: project.projectId,
        approvalId: approval.approvalId,
        grantId: decided.grant!.grantId,
        expectedRevision: snapshot.revision,
      });
      const done = await waitForJobTerminal(client, project.projectId, jobRes.job.jobId, [
        "awaiting_review",
      ]);
      const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
      const downloaded = await downloadArtifactBytes(
        client,
        {
          projectId: project.projectId,
          assetId: candidate.artifactId,
          revision: candidate.revision,
        },
        sha256HexBrowserSafe,
      );
      const outPath = path.join(mediaDir, `${tag}.mp4`);
      await writeFile(outPath, downloaded.bytes);
      return outPath;
    };

    const plainPath = await render(plan([], "burn-plain"), "plain");
    const styledPath = await render(
      plan(
        [
          cue(1, { num: "0", den: "1" }, { num: "2", den: "1" }, "BOTTOM", {
            anchor: "bottom",
            size: "small",
          }),
          cue(2, { num: "2", den: "1" }, { num: "8", den: "5" }, "TOP", {
            anchor: "top",
            size: "large",
          }),
        ],
        "styled",
      ),
      "styled",
    );

    // Burned text is pixels, not a stream: the candidate carries exactly the
    // video and audio the plan's segments produce.
    const { stdout: probed } = await execFileAsync("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "stream=codec_type",
      "-of",
      "json",
      styledPath,
    ]);
    const kinds = (JSON.parse(probed) as { streams: Array<{ codec_type: string }> }).streams.map(
      (stream) => stream.codec_type,
    );
    expect(kinds).not.toContain("subtitle");
    expect(kinds.filter((kind) => kind === "video")).toHaveLength(1);

    /** Pixel difference of two renders, restricted to one crop band. */
    const bandDiff = async (crop: string, seconds: number) => {
      const frames: string[] = [];
      for (const [tag, sourcePath] of [
        ["styled", styledPath],
        ["plain", plainPath],
      ] as const) {
        const framePath = path.join(mediaDir, `${tag}-${seconds}.png`);
        await execFileAsync("ffmpeg", [
          "-v",
          "error",
          "-y",
          "-ss",
          String(seconds),
          "-i",
          sourcePath,
          "-frames:v",
          "1",
          framePath,
        ]);
        frames.push(framePath);
      }
      const { stdout } = await execFileAsync("ffmpeg", [
        "-v",
        "info",
        "-nostdin",
        "-y",
        "-i",
        frames[0]!,
        "-i",
        frames[1]!,
        "-filter_complex",
        `[0:v][1:v]blend=all_mode=difference,format=gray,${crop},signalstats,metadata=mode=print:file=-`,
        "-frames:v",
        "1",
        "-f",
        "null",
        "-",
      ]);
      const stat = (key: string) => Number(new RegExp(`lavfi\\.signalstats\\.${key}=([0-9.]+)`).exec(stdout)?.[1]);
      return { max: stat("YMAX"), avg: stat("YAVG") };
    };

    // Two independent encodes of the same frames differ by rounding noise, so the
    // oracle is relative: the band that carries the cue must stand an order of
    // magnitude above the band that carries nothing.
    const expectDrawnIn = (drawn: { max: number; avg: number }, clean: { max: number; avg: number }) => {
      expect(drawn.max).toBeGreaterThan(100);
      expect(drawn.max).toBeGreaterThan(clean.max * 8);
      expect(drawn.avg).toBeGreaterThan(clean.avg * 4);
    };

    // Cue 1 is a small bottom-centre caption over the first clip.
    const bottomFirstClip = await bandDiff("crop=iw:ih/3:0:ih*2/3", 1);
    const topFirstClip = await bandDiff("crop=iw:ih/3:0:0", 1);
    expectDrawnIn(bottomFirstClip, topFirstClip);

    // Cue 2 moved to the top band at the large tier, and the bottom band is clean
    // again — the first cue ended where the clips meet.
    const topSecondClip = await bandDiff("crop=iw:ih/3:0:0", 2.6);
    const bottomSecondClip = await bandDiff("crop=iw:ih/3:0:ih*2/3", 2.6);
    expectDrawnIn(topSecondClip, bottomSecondClip);
    client.close();
  }, 120_000);

  it("draws the authored caption colour and outline width, proven by the glyph luma", async () => {
    const mediaDir = await makeTempDir("ave-caption-style-");
    const lime = path.join(mediaDir, "lime.mp4");
    await execFileAsync("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=c=lime:s=320x180:r=25:d=4",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:d=4",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", lime,
    ]);

    const daemon = await AveDaemon.create({ aveHome: mediaDir });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "cstyle-proj-1", title: "Caption style" });
    const bytes = await readFile(lime);
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "lime.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "cstyle-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "cstyle-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const snapshot = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const source = {
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid: video.streamUid,
      probeRevision: "1",
    };
    // Three cues over one lime card, changing one knob at a time: white + thick
    // edge, white + no edge, black + thick edge. White glyphs lift YMAX far above
    // lime, a black edge drops YMIN far below it, and a cue with neither stays at
    // the card's own luma — one render, three readings.
    const cue = (
      index: number,
      style: {
        color?: "white" | "black";
        outline?: "none" | "thick";
        background?: "box";
      },
      text: string,
    ) => ({
      opId: `caption-cstyle-${index}`,
      order: String(index),
      trackId: "v1",
      clipId: "clip-cstyle-1",
      cueId: `cue-cstyle-${index}`,
      range: {
        start: { num: String(index - 1), den: "1" },
        duration: { num: "1", den: "1" },
      },
      text,
      mode: "burn-in" as const,
      style: { anchor: "bottom" as const, size: "medium" as const, ...style },
    });
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "字幕颜色与描边",
      trimOperations: [
        {
          opId: "trim-cstyle-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-cstyle-1",
          source,
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "4", den: "1" } },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "4", den: "1" } },
        },
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [
        cue(1, { color: "white", outline: "thick" }, "白字粗边"),
        cue(2, { color: "white", outline: "none" }, "白字无描边"),
        cue(3, { color: "black", outline: "thick" }, "黑字粗边"),
        cue(4, { background: "box" }, "白字黑底"),
      ],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };
    const { approval } = await client.submitPlan({
      requestId: "cstyle-plan-1",
      runId: "cstyle-run-1",
      toolCallId: "cstyle-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "cstyle-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "cstyle-job-1",
      projectId: project.projectId,
      approvalId: approval.approvalId,
      grantId: decided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const done = await waitForJobTerminal(client, project.projectId, jobRes.job.jobId, [
      "awaiting_review",
    ]);
    const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
    const downloaded = await downloadArtifactBytes(
      client,
      {
        projectId: project.projectId,
        assetId: candidate.artifactId,
        revision: candidate.revision,
      },
      sha256HexBrowserSafe,
    );
    const outPath = path.join(mediaDir, "cstyle-preview.mp4");
    await writeFile(outPath, downloaded.bytes);

    /** Lowest and highest luma across the bottom third at one program second. */
    const band = async (seconds: number) => {
      const { stdout } = await execFileAsync("ffmpeg", [
        "-v", "info", "-nostdin", "-y", "-ss", String(seconds), "-i", outPath,
        "-vf", "crop=iw:ih/3:0:ih*2,signalstats,metadata=mode=print:file=-",
        "-frames:v", "1", "-an", "-f", "null", "-",
      ]);
      const read = (key: string) =>
        Number(new RegExp(`lavfi\\.signalstats\\.${key}=([0-9.]+)`).exec(stdout)?.[1]);
      return { min: read("YMIN"), max: read("YMAX") };
    };

    // White glyphs on lime: something in the band is far brighter than the card.
    const whiteThick = await band(0.5);
    expect(whiteThick.max).toBeGreaterThan(210);
    // …and the thick black edge puts genuinely dark pixels next to them.
    expect(whiteThick.min).toBeLessThan(70);
    // The same white text with no edge never gets dark: the darkest pixel is the
    // lime card itself, not an outline.
    const whiteNone = await band(1.5);
    expect(whiteNone.max).toBeGreaterThan(210);
    expect(whiteNone.min).toBeGreaterThan(110);
    // Black glyphs never get bright: nothing in the band rises above the card.
    const blackThick = await band(2.5);
    expect(blackThick.max).toBeLessThan(180);
    expect(blackThick.min).toBeLessThan(70);
    // A box fills a 75 % black bar behind the line, so the band turns dark again
    // although this cue draws no edge around its glyphs at all.
    const boxed = await band(3.5);
    expect(boxed.max).toBeGreaterThan(210);
    expect(boxed.min).toBeLessThan(70);

    // The programme is untouched by the styling: four seconds, 100 frames.
    const { stdout: probed } = await execFileAsync("ffprobe", [
      "-v", "error", "-count_frames", "-select_streams", "v:0",
      "-show_entries", "stream=avg_frame_rate,nb_read_frames",
      "-show_entries", "format=duration", "-of", "json", outPath,
    ]);
    const probe = JSON.parse(probed) as {
      format: { duration: string };
      streams: Array<{ avg_frame_rate: string; nb_read_frames: string }>;
    };
    expect(probe.streams[0]!.nb_read_frames).toBe("100");
    expect(Number(probe.format.duration)).toBeCloseTo(4, 2);
    // Burned-in cues leave no subtitle stream behind.
    await expect(
      execFileAsync("ffmpeg", ["-v", "error", "-i", outPath, "-map", "0:s:0", "-f", "null", "-"]),
    ).rejects.toThrow();
    client.close();
  }, 120_000);

  it("sweeps a hard edge across the frame for kind=wipe and kind=slide", async () => {
    const { mediaDir, client } = await openWorkbench("ave-wipe-");
    const build = async (tag: string, color: string, frequency: number) => {
      const file = path.join(mediaDir, `${tag}.mp4`);
      await execFileAsync("ffmpeg", [
        "-v", "error", "-y",
        "-f", "lavfi", "-i", `color=c=${color}:s=320x180:r=25:d=1`,
        "-f", "lavfi", "-i", `sine=frequency=${frequency}:sample_rate=48000:d=1`,
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file,
      ]);
      return file;
    };
    const red = await build("wp-red", "red", 440);
    const blue = await build("wp-blue", "blue", 660);

    /**
     * Mean luma of the outer thirds at the middle of the overlap. The review proxy
     * is 640x360, so the thirds are 200 wide at x=0 and x=440.
     */
    const thirds = async (file: string) => {
      const luma = async (crop: string) => {
        const { stdout } = await execFileAsync("ffmpeg", [
          "-v", "info", "-nostdin", "-y", "-ss", "0.79", "-i", file, "-frames:v", "1",
          "-vf", `${crop},signalstats,metadata=mode=print:file=-`, "-an", "-f", "null", "-",
        ]);
        return Number(/lavfi\.signalstats\.YAVG=([0-9.]+)/.exec(stdout)?.[1]);
      };
      return { left: await luma("crop=200:360:0:0"), right: await luma("crop=200:360:440:0") };
    };

    const render = async (kind: "crossfade" | "wipe" | "slide") => {
      const project = await client.createProject({ requestId: `wp-${kind}`, title: kind });
      const leftAsset = await importMedia(client, project.projectId, red, `wp-${kind}-r`);
      const rightAsset = await importMedia(client, project.projectId, blue, `wp-${kind}-b`);
      const snapshot = await client.getProject(project.projectId);
      const source = (asset: typeof leftAsset) => {
        const video = asset.streams.find((stream) => stream.kind === "video")!;
        return {
          assetId: asset.assetId,
          assetContentHash: asset.original.sha256,
          streamUid: video.streamUid,
          probeRevision: "1",
        };
      };
      const one = { num: "1", den: "1" };
      const draft: EditPlanDraftV1 = {
        schemaVersion: "video.edit-plan/v1",
        projectId: project.projectId,
        baseTimelineRevision: snapshot.revision,
        baseAssetManifestHash: snapshot.baseAssetManifestHash,
        preferredDeterministicBackendId: "ffmpeg",
        intent: `Transition ${kind}`,
        trimOperations: [
          {
            opId: "trim-wp-1", order: "1", trackId: "v1", clipId: "clip-wp-1",
            source: source(leftAsset),
            sourceRange: { start: { num: "0", den: "1" }, duration: one },
            recordRange: { start: { num: "0", den: "1" }, duration: one },
          },
          {
            opId: "trim-wp-2", order: "2", trackId: "v1", clipId: "clip-wp-2",
            source: source(rightAsset),
            sourceRange: { start: { num: "0", den: "1" }, duration: one },
            recordRange: { start: { num: "1", den: "1" }, duration: one },
          },
        ],
        transformOperations: [],
        audioOperations: [],
        transitionOperations: [
          {
            opId: "tr-wp-1", order: "1", trackId: "v1", clipId: "clip-wp-2",
            leftClipId: "clip-wp-1", rightClipId: "clip-wp-2",
            kind, duration: { num: "2", den: "5" },
          },
        ],
        subtitleOperations: [],
        generationRequests: [],
        qaRequirements: [],
        externalDestinations: [],
        maxCostMicros: "0",
      };
      const { approval } = await client.submitPlan({
        requestId: `wp-plan-${kind}`, runId: `wp-run-${kind}`, toolCallId: `wp-tc-${kind}`, draft,
      });
      const decided = await client.decideApproval({
        requestId: `wp-dec-${kind}`,
        approvalId: approval.approvalId,
        expectedRevision: snapshot.revision,
        decision: "approve",
      });
      const job = await client.createJob({
        requestId: `wp-job-${kind}`,
        projectId: project.projectId,
        approvalId: approval.approvalId,
        grantId: decided.grant!.grantId,
        expectedRevision: snapshot.revision,
      });
      const done = await waitForJobTerminal(client, project.projectId, job.job.jobId, [
        "awaiting_review",
      ]);
      const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
      const bytes = await downloadArtifactBytes(
        client,
        { projectId: project.projectId, assetId: candidate.artifactId, revision: candidate.revision },
        sha256HexBrowserSafe,
      );
      const file = path.join(mediaDir, `wp-${kind}.mp4`);
      await writeFile(file, bytes.bytes);
      return file;
    };

    // At the middle of the overlap a blend shows one colour across the frame,
    // while a wipe or a slide shows the outgoing red on one side and the
    // incoming blue on the other.
    const blended = await thirds(await render("crossfade"));
    expect(Math.abs(blended.left - blended.right)).toBeLessThan(6);
    for (const kind of ["wipe", "slide"] as const) {
      const swept = await thirds(await render(kind));
      expect(swept.right - swept.left).toBeGreaterThan(25);
      expect(swept.right).toBeGreaterThan(70);
      expect(swept.left).toBeLessThan(50);
    }
    client.close();
  }, 240_000);

  it("dips through white for kind=fadeWhite and keeps black a separate look", async () => {
    const { mediaDir, client } = await openWorkbench("ave-wdip-");
    const build = async (tag: string, color: string, frequency: number) => {
      const file = path.join(mediaDir, `${tag}.mp4`);
      await execFileAsync("ffmpeg", [
        "-v", "error", "-y",
        "-f", "lavfi", "-i", `color=c=${color}:s=320x180:r=25:d=1`,
        "-f", "lavfi", "-i", `sine=frequency=${frequency}:sample_rate=48000:d=1`,
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file,
      ]);
      return file;
    };
    const red = await build("wd-red", "red", 440);
    const blue = await build("wd-blue", "blue", 660);

    /** Mean luma of the whole frame at the middle of the overlap. */
    const midLuma = async (file: string) => {
      const { stdout } = await execFileAsync("ffmpeg", [
        "-v", "info", "-nostdin", "-y", "-ss", "0.79", "-i", file, "-frames:v", "1",
        "-vf", "signalstats,metadata=mode=print:file=-", "-an", "-f", "null", "-",
      ]);
      return Number(/lavfi\.signalstats\.YAVG=([0-9.]+)/.exec(stdout)?.[1]);
    };

    const render = async (kind: "crossfade" | "fade" | "fadeWhite") => {
      const project = await client.createProject({ requestId: `wd-${kind}`, title: kind });
      const leftAsset = await importMedia(client, project.projectId, red, `wd-${kind}-r`);
      const rightAsset = await importMedia(client, project.projectId, blue, `wd-${kind}-b`);
      const snapshot = await client.getProject(project.projectId);
      const source = (asset: typeof leftAsset) => {
        const video = asset.streams.find((stream) => stream.kind === "video")!;
        return {
          assetId: asset.assetId,
          assetContentHash: asset.original.sha256,
          streamUid: video.streamUid,
          probeRevision: "1",
        };
      };
      const one = { num: "1", den: "1" };
      const draft: EditPlanDraftV1 = {
        schemaVersion: "video.edit-plan/v1",
        projectId: project.projectId,
        baseTimelineRevision: snapshot.revision,
        baseAssetManifestHash: snapshot.baseAssetManifestHash,
        preferredDeterministicBackendId: "ffmpeg",
        intent: `Transition ${kind}`,
        trimOperations: [
          {
            opId: "trim-wd-1", order: "1", trackId: "v1", clipId: "clip-wd-1",
            source: source(leftAsset),
            sourceRange: { start: { num: "0", den: "1" }, duration: one },
            recordRange: { start: { num: "0", den: "1" }, duration: one },
          },
          {
            opId: "trim-wd-2", order: "2", trackId: "v1", clipId: "clip-wd-2",
            source: source(rightAsset),
            sourceRange: { start: { num: "0", den: "1" }, duration: one },
            recordRange: { start: { num: "1", den: "1" }, duration: one },
          },
        ],
        transformOperations: [],
        audioOperations: [],
        transitionOperations: [
          {
            opId: "tr-wd-1", order: "1", trackId: "v1", clipId: "clip-wd-2",
            leftClipId: "clip-wd-1", rightClipId: "clip-wd-2",
            kind, duration: { num: "2", den: "5" },
          },
        ],
        subtitleOperations: [],
        generationRequests: [],
        qaRequirements: [],
        externalDestinations: [],
        maxCostMicros: "0",
      };
      const { approval } = await client.submitPlan({
        requestId: `wd-plan-${kind}`, runId: `wd-run-${kind}`, toolCallId: `wd-tc-${kind}`, draft,
      });
      const decided = await client.decideApproval({
        requestId: `wd-dec-${kind}`,
        approvalId: approval.approvalId,
        expectedRevision: snapshot.revision,
        decision: "approve",
      });
      const job = await client.createJob({
        requestId: `wd-job-${kind}`,
        projectId: project.projectId,
        approvalId: approval.approvalId,
        grantId: decided.grant!.grantId,
        expectedRevision: snapshot.revision,
      });
      const done = await waitForJobTerminal(client, project.projectId, job.job.jobId, [
        "awaiting_review",
      ]);
      const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
      const bytes = await downloadArtifactBytes(
        client,
        { projectId: project.projectId, assetId: candidate.artifactId, revision: candidate.revision },
        sha256HexBrowserSafe,
      );
      const file = path.join(mediaDir, `wd-${kind}.mp4`);
      await writeFile(file, bytes.bytes);
      return file;
    };

    // Three looks, three different frames at the same moment: a white dip is
    // bright, a black dip is dark, and a crossfade is neither.
    const white = await midLuma(await render("fadeWhite"));
    const black = await midLuma(await render("fade"));
    const blend = await midLuma(await render("crossfade"));
    expect(white).toBeGreaterThan(150);
    expect(black).toBeLessThan(30);
    expect(blend).toBeGreaterThan(50);
    expect(blend).toBeLessThan(72);
    client.close();
  }, 240_000);

  it("renders a dip through black for kind=fade and a blend for kind=crossfade", async () => {
    const mediaDir = await makeTempDir("ave-dip-");
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);

    const daemon = await AveDaemon.create({ aveHome: mediaDir });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "dip-proj-1", title: "Transitions" });
    const bytes = await readFile(path.join(mediaDir, "cfr_25fps_av.mp4"));
    const asset = await new SourceImport(
      project.projectId,
      {
        name: "cfr_25fps_av.mp4",
        size: bytes.byteLength,
        type: "video/mp4",
        slice: (s = 0, e = bytes.byteLength) => ({
          arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
        }),
      },
      "dip-up-1",
    ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
      requestId: "dip-an-1",
      projectId: project.projectId,
      assetId: asset.assetId,
    });
    await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);

    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const source = {
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid: video.streamUid,
      probeRevision: "1",
    };
    const segment = (index: number, duration: Rational) => ({
      opId: `trim-dip-${index}`,
      order: String(index),
      trackId: "v1" as const,
      clipId: `clip-dip-${index}`,
      source,
      sourceRange: { start: { num: "0", den: "1" }, duration },
      recordRange: {
        start: { num: index === 1 ? "0" : "2", den: "1" },
        duration,
      },
    });

    const render = async (kind: "crossfade" | "fade") => {
      const snapshot = await client.getProject(project.projectId);
      const draft: EditPlanDraftV1 = {
        schemaVersion: "video.edit-plan/v1",
        projectId: project.projectId,
        baseTimelineRevision: snapshot.revision,
        baseAssetManifestHash: snapshot.baseAssetManifestHash,
        preferredDeterministicBackendId: "ffmpeg",
        intent: `Two clips joined by ${kind}`,
        trimOperations: [
          segment(1, { num: "2", den: "1" }),
          segment(2, { num: "8", den: "5" }),
        ],
        transformOperations: [],
        audioOperations: [],
        transitionOperations: [
          {
            opId: "tr-dip-1",
            order: "1",
            trackId: "v1",
            clipId: "clip-dip-2",
            leftClipId: "clip-dip-1",
            rightClipId: "clip-dip-2",
            kind,
            duration: { num: "2", den: "5" },
          },
        ],
        subtitleOperations: [],
        generationRequests: [],
        qaRequirements: [],
        externalDestinations: [],
        maxCostMicros: "0",
      };
      const { approval } = await client.submitPlan({
        requestId: `dip-plan-${kind}`,
        runId: `dip-run-${kind}`,
        toolCallId: `dip-tc-${kind}`,
        draft,
      });
      const decided = await client.decideApproval({
        requestId: `dip-dec-${kind}`,
        approvalId: approval.approvalId,
        expectedRevision: snapshot.revision,
        decision: "approve",
      });
      const jobRes = await client.createJob({
        requestId: `dip-job-${kind}`,
        projectId: project.projectId,
        approvalId: approval.approvalId,
        grantId: decided.grant!.grantId,
        expectedRevision: snapshot.revision,
      });
      const done = await waitForJobTerminal(client, project.projectId, jobRes.job.jobId, [
        "awaiting_review",
      ]);
      const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
      const downloaded = await downloadArtifactBytes(
        client,
        {
          projectId: project.projectId,
          assetId: candidate.artifactId,
          revision: candidate.revision,
        },
        sha256HexBrowserSafe,
      );
      const outPath = path.join(mediaDir, `dip-${kind}.mp4`);
      await writeFile(outPath, downloaded.bytes);
      return outPath;
    };

    /** Decode one window and report the darkest and brightest frame mean luma. */
    const windowLuma = async (file: string, from: number, to: number) => {
      const { stdout } = await execFileAsync("ffmpeg", [
        "-v",
        "info",
        "-nostdin",
        "-y",
        "-i",
        file,
        "-vf",
        `select='between(t,${from},${to})',signalstats,metadata=mode=print:file=-`,
        "-an",
        "-f",
        "null",
        "-",
      ]);
      const values = [...stdout.matchAll(/lavfi\.signalstats\.YAVG=([0-9.]+)/g)].map((match) =>
        Number(match[1]),
      );
      expect(values.length).toBeGreaterThan(5);
      return { min: Math.min(...values), max: Math.max(...values) };
    };

    const crossfadePath = await render("crossfade");
    const fadePath = await render("fade");

    // Program time: 2.0 s + 1.6 s − 0.4 s transition = 3.2 s, so the transition
    // occupies [1.6, 2.0) and t=1.2 is plain first-clip footage in both plans.
    const outside = { from: 1.0, to: 1.4 };
    const cut = { from: 1.6, to: 2.0 };
    const crossOutside = await windowLuma(crossfadePath, outside.from, outside.to);
    const fadeOutside = await windowLuma(fadePath, outside.from, outside.to);
    // Outside the transition the two plans are the same timeline …
    expect(Math.abs(crossOutside.max - fadeOutside.max)).toBeLessThan(1);

    // … but the kind decides what happens at the cut: fadeblack reaches black,
    // xfade=fade keeps both shots on screen.
    const crossCut = await windowLuma(crossfadePath, cut.from, cut.to);
    const fadeCut = await windowLuma(fadePath, cut.from, cut.to);
    expect(fadeCut.min).toBeLessThan(20);
    expect(crossCut.min).toBeGreaterThan(90);
    expect(crossCut.min).toBeGreaterThan(fadeCut.min * 5);
    client.close();
  }, 120_000);

  it("enforces device pairing, RBAC, and immediate WebSocket disconnection on device revocation", async () => {
    const aveHome = await makeTempDir("ave-r2-rbac-");
    const daemon = await AveDaemon.create({ aveHome });
    daemons.push(daemon);
    const addr = await daemon.start();

    const owner = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await owner.connect();
    const project = await owner.createProject({ requestId: "rbac-p1", title: "RBAC" });

    const inv = await owner.call<{ invitationId: string; token: string }>("video.v1.create_invitation", {
      role: "viewer",
      projectIds: [project.projectId],
    });
    const redeemed = await owner.call<{ deviceId: string; credential: string }>(
      "video.v1.redeem_invitation",
      { invitationId: inv.invitationId, token: inv.token },
    );

    const viewer = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "device", deviceId: redeemed.deviceId, credential: redeemed.credential },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    const vp = await viewer.connect();
    expect(vp.role).toBe("viewer");

    const got = await viewer.getProject(project.projectId);
    expect(got.projectId).toBe(project.projectId);
    await expect(
      viewer.createProject({ requestId: "viewer-bad", title: "Forbidden" }),
    ).rejects.toThrow(/cannot modify|requires operator/i);

    await owner.call("video.v1.revoke_device", { deviceId: redeemed.deviceId });
    await new Promise((r) => setTimeout(r, 50));
    expect(viewer.connected).toBe(false);

    owner.close();
    viewer.close();
  });
});
