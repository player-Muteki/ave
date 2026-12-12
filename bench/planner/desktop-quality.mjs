// Opt-in real-model evaluation. Uses the desktop's existing authorization,
// sends only synthetic fixture context, and creates projects in a temporary profile.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { _electron } from "playwright-core";
import { WebSocket } from "ws";
import {
  AveClient,
  SourceImport,
  createUploadChannels,
  downloadArtifactBytes,
  sha256HexBrowserSafe,
} from "@ave/client-sdk";

const [executablePath, reportPath, modelId = "gpt-6.2-sol"] = process.argv.slice(2);
const accountDir = process.env.AVE_EVAL_ACCOUNT_DIR;
if (!executablePath || !reportPath || !accountDir)
  throw new Error("Set AVE_EVAL_ACCOUNT_DIR and pass AVE executable path, JSON report path and optional model ID.");
const exec = promisify(execFile);
const profile = await mkdtemp(path.join(os.tmpdir(), "ave-planner-quality-"));
const resources = path.resolve(path.dirname(executablePath), "../Resources");
const ffmpeg = path.join(resources, "native-media", "bin", "ffmpeg");
const ffprobe = path.join(resources, "native-media", "bin", "ffprobe");
const report = { modelId, machine: os.cpus()[0].model, cases: [] };
const time = (num, den = 1) => ({ num: String(num), den: String(den) });
const range = (start, duration) => ({ start: time(start), duration: time(duration) });
const seconds = (value) => Number(value.num) / Number(value.den);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let app;
let client;
let page;

async function waitFor(get, predicate, timeout) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const value = await get();
    if (predicate(value)) return value;
    await pause(200);
  }
  throw new Error("Timed out awaiting a terminal AVE state.");
}

async function prepare(label) {
  const { projectId } = await client.createProject({ requestId: randomUUID(), title: label });
  await client.call("video.v1.set_project_cloud_policy", { projectId, requestId: randomUUID(), allowCloudModels: true });
  await client.call("video.v1.set_model_policy", {
    projectId, requestId: randomUUID(),
    policy: { enabled: true, location: "cloud", provider: "chatgpt", modelId, stages: ["planning"] },
  });
  const blob = await readFile(path.join(profile, "four-colors.mp4"));
  const asset = await new SourceImport(
    projectId, new File([blob], "four-colors.mp4", { type: "video/mp4" }), randomUUID(),
  ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
  return { projectId, asset };
}

async function plan(input, result) {
  const start = performance.now();
  const { runId } = await page.evaluate(
    (request) => window.aveDesktop.accountPlan(request),
    { ...input, requestId: randomUUID(), model: { provider: "chatgpt", id: modelId } },
  );
  const { projectId } = input;
  const run = await waitFor(
    () => client.call("video.v1.get_planning_run", { projectId, runId }),
    (state) => ["settled", "failed", "interrupted"].includes(state.state), 180_000,
  );
  result.wallMs = Math.round(performance.now() - start);
  result.state = run.state;
  const { events } = await client.call("video.v1.get_run_events", { projectId, runId, requestId: randomUUID() });
  const turns = events.filter((event) => event.type === "agent.turn");
  result.modelTurns = turns.length;
  result.toolErrors = events.filter((event) => event.type === "agent.tool_rejected" ||
    (event.type === "agent.tool_execution_end" && event.payload.ok === false)).map(({ payload }) => ({ tool: payload.tool, code: payload.code ?? payload.reason }));
  const usage = turns.map(({ payload }) => payload.usage).filter(Boolean);
  if (usage.length) result.usage = {
    measuredTurns: usage.length,
    inputTokens: usage.reduce((sum, entry) => sum + entry.inputTokens, 0),
    outputTokens: usage.reduce((sum, entry) => sum + entry.outputTokens, 0),
  };
  const project = await client.getProject(projectId);
  const summary = project.planningRuns?.find((entry) => entry.runId === runId);
  if (summary?.error) result.runError = summary.error;
  assert.equal(run.state, "settled", summary?.error?.sanitizedDetail ?? summary?.detail);
  const accepted = project.plans.filter((entry) => entry.runId === runId);
  assert.equal(accepted.length, 1, summary?.detail);
  return { project, runId, plan: accepted[0] };
}

async function evaluate(name, operation) {
  const result = { name };
  report.cases.push(result);
  try {
    await operation(result);
    result.passed = true;
  } catch (error) {
    result.passed = false;
    result.error = error.message;
  }
  console.log(JSON.stringify(result));
}

async function verifyTail(result) {
  const { projectId, asset } = await prepare("合成素材 · 末尾裁剪");
  const { plan: accepted, project } = await plan({
    projectId,
    prompt: "对唯一素材 four-colors.mp4 剪辑。只保留最后 2 秒，节目从 0 秒起，整段静音，但成片保留音轨。不要添加字幕或转场。请校验并提交方案。",
  }, result);
  const [clip] = accepted.trimOperations;
  result.planChecks = {
    oneClip: accepted.trimOperations.length === 1,
    onlyFixture: clip?.source.assetId === asset.assetId,
    sourceStart: clip && seconds(clip.sourceRange.start),
    duration: clip && seconds(clip.sourceRange.duration),
    programStart: clip && seconds(clip.recordRange.start),
    clean: accepted.subtitleOperations.length === 0 && accepted.transitionOperations.length === 0,
  };
  assert.deepEqual(result.planChecks, { oneClip: true, onlyFixture: true, sourceStart: 2, duration: 2, programStart: 0, clean: true });
  const approval = project.approvals.find((entry) => entry.subjectId === accepted.planId);
  assert.equal(approval?.status, "pending");
  const { grant } = await client.decideApproval({
    requestId: randomUUID(), approvalId: approval.approvalId, expectedRevision: project.revision, decision: "approve",
  });
  const { job } = await client.createJob({
    requestId: randomUUID(), projectId, approvalId: approval.approvalId, grantId: grant.grantId, expectedRevision: project.revision,
  });
  const ready = await waitFor(
    () => client.getJob(projectId, job.jobId),
    (entry) => ["awaiting_review", "failed", "cancelled"].includes(entry.state), 35_000,
  );
  assert.equal(ready.state, "awaiting_review");
  const artifact = ready.artifacts.find((entry) => entry.kind === "candidate");
  const { bytes } = await downloadArtifactBytes(client, { projectId, assetId: artifact.artifactId, revision: artifact.revision }, sha256HexBrowserSafe);
  const media = path.join(profile, "export.mp4");
  await writeFile(media, bytes);
  const probe = await exec(ffprobe, ["-v", "error", "-count_frames", "-show_entries", "stream=codec_type,nb_read_frames,duration", "-of", "json", media]);
  const [picture, audio] = JSON.parse(probe.stdout).streams;
  const pcm = await exec(ffmpeg, ["-v", "error", "-i", media, "-map", "0:a:0", "-f", "s16le", "pipe:1"], { encoding: "buffer" });
  result.media = {
    frames: Number(picture.nb_read_frames), duration: Number(picture.duration),
    hasAudio: audio?.codec_type === "audio", silent: pcm.stdout.length > 0 && pcm.stdout.every((value) => value === 0),
  };
  assert.deepEqual(result.media, { frames: 50, duration: 2, hasAudio: true, silent: true });
}

async function verifyScopedEdit(result) {
  const { projectId, asset } = await prepare("合成素材 · 人工保护与局部修改");
  const { conversationId } = await client.call("video.v1.create_conversation", { projectId, requestId: randomUUID() });
  const current = await client.getProject(projectId);
  const source = {
    assetId: asset.assetId, assetContentHash: asset.original.sha256, probeRevision: "1",
    streamUid: asset.streams.find((stream) => stream.kind === "video").streamUid,
  };
  const draft = {
    schemaVersion: "video.edit-plan/v1", projectId, intent: "两段基础节目",
    baseTimelineRevision: current.revision, baseAssetManifestHash: current.baseAssetManifestHash,
    trimOperations: ["clip-1", "clip-2"].map((clipId, index) => ({
      opId: "shot-" + clipId, clipId, order: String(index + 1), trackId: "v1", source,
      sourceRange: range(index, 1), recordRange: range(index, 1),
    })),
    transformOperations: [], audioOperations: [], transitionOperations: [], subtitleOperations: [],
    generationRequests: [], externalDestinations: [], qaRequirements: [], maxCostMicros: "0",
  };
  const initialized = await client.changeEditingSequence({
    projectId, conversationId, action: "initialize", baseVersion: 0, requestId: randomUUID(),
    document: { schemaVersion: "ave.editing/v1", sequenceId: "quality", draft, protectedClips: [], lockedTrackIds: [], manualClipIds: [], splitSources: [] },
  });
  const manual = await client.changeEditingSequence({
    projectId, conversationId, action: "edit", baseVersion: initialized.current.version, requestId: randomUUID(),
    changes: [
      { kind: "subtitle", clipId: "clip-1", cueId: "manual-caption", text: "保留的手动字幕", range: range(0, 1) },
      { kind: "protect", clipId: "clip-1", mode: "position" },
    ],
  });
  const { runId } = await plan({
    projectId, conversationId, editing: { baseVersion: manual.current.version, scope: { clipIds: ["clip-2"] } },
    prompt: "只把选中的 clip-2 的素材入点从 1 秒滑移到 1.2 秒，源和节目时长不变，节目位置保持不动。保留第一段和所有字幕及保护。请提交完整候选供预览。",
  }, result);
  const state = await client.getEditingState({ projectId, conversationId });
  const candidates = state.candidates.filter((entry) => entry.runId === runId);
  assert.equal(candidates.length, 1);
  const [candidate] = candidates;
  const edited = candidate.document.draft.trimOperations.find((clip) => clip.clipId === "clip-2");
  result.timeline = {
    versionUnchanged: state.current.version === manual.current.version,
    status: candidate.status,
    changedClips: [...new Set(candidate.differences.map(({ clipId }) => clipId))],
    sourceStart: edited && seconds(edited.sourceRange.start),
    sameDuration: edited && seconds(edited.sourceRange.duration) === 1,
    samePosition: edited && seconds(edited.recordRange.start) === 1 && seconds(edited.recordRange.duration) === 1,
    sameCaptions: JSON.stringify(candidate.document.draft.subtitleOperations) === JSON.stringify(manual.current.document.draft.subtitleOperations),
    sameProtection: JSON.stringify(candidate.document.protectedClips) === JSON.stringify(manual.current.document.protectedClips),
  };
  assert.deepEqual(result.timeline, {
    versionUnchanged: true, status: "pending", changedClips: ["clip-2"], sourceStart: 1.2,
    sameDuration: true, samePosition: true, sameCaptions: true, sameProtection: true,
  });
}

try {
  report.sourceSha = (await readFile(path.join(resources, "native-ave", "SOURCE_SHA"), "utf8")).trim();
  await symlink(accountDir, path.join(profile, "chatgpt"), "dir");
  await exec(ffmpeg, [
    "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=256x144:r=25:d=4",
    "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=4",
    "-c:v", "libx264", "-c:a", "aac", "-shortest", path.join(profile, "four-colors.mp4"),
  ]);
  app = await _electron.launch({ executablePath, args: ["--user-data-dir=" + profile], timeout: 25_000 });
  page = await app.firstWindow({ timeout: 25_000 });
  await page.getByLabel("后台已连接", { exact: true }).waitFor({ timeout: 20_000 });
  const enabled = await page.evaluate(async () => (await window.aveDesktop.accountStatus()).enabled);
  assert(enabled, "该 AVE 实例尚未获批使用 ChatGPT。");
  const config = await page.evaluate(() => window.aveDesktop.getDaemonConfig());
  client = new AveClient({ url: config.wsUrl, auth: { kind: "localOwner", token: config.ownerToken }, WebSocketImpl: WebSocket, reconnect: false });
  await client.connect();
  const only = process.env.AVE_EVAL_CASE;
  if (!only || only === "tail") await evaluate("精确裁剪与静音输出", verifyTail);
  if (!only || only === "scoped") await evaluate("局部滑移与手动字幕保护", verifyScopedEdit);
  assert(report.cases.length, "AVE_EVAL_CASE must be tail or scoped.");
  if (report.cases.some((result) => !result.passed)) process.exitCode = 1;
} catch (error) {
  report.blocker = error.message.split("\n")[0];
  console.error(report.blocker);
  process.exitCode = 1;
} finally {
  client?.close();
  await app?.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  await mkdir(path.dirname(path.resolve(reportPath)), { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
}
