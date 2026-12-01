import { mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { WebSocket } from "ws";
import { AveClient } from "@ave/client-sdk";
import type { ConversationSummary, JobSnapshot } from "@ave/contracts";
import { AveDaemon } from "../src/index.js";
import { clipDraft, importMedia, sha256Buf } from "./e2e/harness.js";

const roots: string[] = [];
const daemons: AveDaemon[] = [];
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

it("automatically executes a local edit, saves verified media in its workspace, restores chats and refuses output symlinks", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "ave-workspace-e2e-"));
  roots.push(home);
  let daemon = await AveDaemon.create({ aveHome: home });
  daemons.push(daemon);
  const address = await daemon.start();
  const client = new AveClient({ url: address.wsUrl, auth: { kind: "localOwner", token: address.ownerToken }, WebSocketImpl: WebSocket as never, reconnect: false });
  await client.connect();
  const project = await client.createProject({ requestId: "workspace-project", title: "工作目录测试", automaticExecution: true });
  expect(project.workspace?.directory).toBe(await realpath(path.join(home, "workspaces", project.projectId)));
  const first = project.conversations![0]!;
  const second = await client.call<ConversationSummary>("video.v1.create_conversation", { projectId: project.projectId, requestId: "second-chat", title: "另一段聊天" });
  expect(second.conversationId).not.toBe(first.conversationId);
  expect(await client.call("video.v1.create_conversation", { projectId: project.projectId, requestId: "second-chat", title: "另一段聊天" })).toEqual(second);
  const other = await client.createProject({ requestId: "other-project", title: "隔离项目" });
  await expect(client.call("video.v1.start_planning_run", { projectId: other.projectId, requestId: "cross-chat", conversationId: first.conversationId, prompt: "不得跨项目" })).rejects.toThrow("聊天不属于当前项目");

  const source = path.join(home, "source.mp4");
  await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x96:r=25", "-t", "3", "-c:v", "libx264", source]);
  const asset = await importMedia(client, project.projectId, source, "workspace");
  const current = await client.getProject(project.projectId);
  await client.submitPlan({ requestId: "auto-plan", runId: "auto-run", toolCallId: "auto-tc", conversationId: first.conversationId, draft: clipDraft(current, asset, { tag: "auto", intent: "保留前两秒" }) });
  let exported: JobSnapshot | undefined;
  await expect.poll(async () => {
    const snapshot = await client.getProject(project.projectId);
    exported = snapshot.jobs.find(job => job.kind === "export");
    if (exported?.saveError) throw new Error(exported.saveError);
    const executionError = snapshot.planningRuns?.find(run => run.executionError)?.executionError;
    if (executionError) throw new Error(executionError);
    const failure = snapshot.jobs.find(job => job.state === "failed");
    if (failure) throw new Error(JSON.stringify(failure.error));
    return Boolean(exported?.savedFile);
  }, { timeout: 30000 }).toBe(true);
  const output = path.join(project.workspace!.directory!, exported!.savedFile!.relativePath);
  const bytes = await readFile(output);
  expect(sha256Buf(bytes)).toBe(exported!.savedFile!.sha256);
  await promisify(execFile)("ffmpeg", ["-v", "error", "-i", output, "-f", "null", "-"]);
  const { stdout } = await promisify(execFile)("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "json", output]);
  expect(Number(JSON.parse(stdout).format.duration)).toBeCloseTo(2, 2);
  const done = await client.getProject(project.projectId);
  expect(done.jobs.filter(job => job.kind !== "analysis").map(job => job.kind).sort()).toEqual(["export", "final", "preview"]);
  expect(done.approvals.every(approval => approval.status === "approved")).toBe(true);
  expect(done.planningRuns?.find(run => run.runId === "auto-run")?.conversationId).toBe(first.conversationId);
  daemon.store.projects.setProjectCloudPolicy({ projectId: project.projectId, requestId: "cloud-policy", allowCloudModels: true }, daemon.ownerPrincipal());
  expect((await client.getProject(project.projectId)).workspace).toEqual(project.workspace);
  client.close();
  await daemon.stop(); daemons.pop();
  daemon = await AveDaemon.create({ aveHome: home }); daemons.push(daemon);
  await daemon.start();
  const restored = daemon.store.projects.getProjectSnapshot(project.projectId, daemon.ownerPrincipal());
  expect(restored.conversations?.map(chat => chat.conversationId)).toContain(second.conversationId);
  expect(restored.jobs.find(job => job.jobId === exported!.jobId)?.savedFile).toEqual(exported!.savedFile);

  // A changed directory entry must never overwrite an unrelated user file during retry/recovery.
  const unrelated = path.join(home, "user-file.txt");
  await writeFile(unrelated, "保留这个用户文件");
  await unlink(output);
  await symlink(unrelated, output);
  daemon.store.jobs.updateJob(project.projectId, exported!.jobId, job => ({ ...job, savedFile: undefined }));
  daemon.workspaces.wake();
  await expect.poll(() => daemon.store.jobs.getJob(project.projectId, exported!.jobId, daemon.ownerPrincipal()).saveError).toContain("未覆盖");
  expect(await readFile(unrelated, "utf8")).toBe("保留这个用户文件");
}, 60000);

it("upgrades desktop projects without executing historical pending requests", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "ave-workspace-upgrade-")); roots.push(home);
  let daemon = await AveDaemon.create({ aveHome: home }); daemons.push(daemon);
  const project = daemon.store.projects.createProject({ requestId: "legacy", title: "原有项目", principal: daemon.ownerPrincipal() });
  const source = path.join(home, "source.mp4");
  await promisify(execFile)("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x96:r=25", "-t", "3", "-c:v", "libx264", source]);
  const address = await daemon.start();
  const client = new AveClient({ url: address.wsUrl, auth: { kind: "localOwner", token: address.ownerToken }, WebSocketImpl: WebSocket as never, reconnect: false }); await client.connect();
  const asset = await importMedia(client, project.projectId, source, "legacy");
  const current = await client.getProject(project.projectId);
  const old = await client.submitPlan({ requestId: "old-plan", runId: "old-run", toolCallId: "old-tool", draft: clipDraft(current, asset, { tag: "old", intent: "以前未执行的编辑" }) });
  client.close(); await daemon.stop(); daemons.pop();
  daemon = await AveDaemon.create({ aveHome: home, desktopWorkspaceMode: true }); daemons.push(daemon); await daemon.start();
  expect(daemon.store.projects.workspace(project.projectId)?.automaticExecution).toBe(true);
  expect(daemon.store.projects.automaticPlanAllowed(project.projectId, old.plan.planId)).toBe(false);
  const upgraded = daemon.store.projects.getProjectSnapshot(project.projectId, daemon.ownerPrincipal());
  expect(upgraded.planningRuns?.find(run => run.runId === "old-run")?.executionError).toContain("历史编辑未自动执行");
  const fresh = daemon.store.plans.createPlan({ requestId: "new-plan", runId: "new-run", toolCallId: "new-tool", principal: daemon.ownerPrincipal(), draft: clipDraft(upgraded, asset, { tag: "new", intent: "现在的新编辑" }) });
  expect(daemon.store.projects.automaticPlanAllowed(project.projectId, fresh.plan.planId)).toBe(true);
  await expect.poll(() => daemon.store.projects.getProjectSnapshot(project.projectId, daemon.ownerPrincipal()).jobs.some(job => job.kind === "export" && job.savedFile), { timeout: 30000 }).toBe(true);
  expect(daemon.store.plans.approval(old.approval.approvalId).status).toBe("pending");
  expect(daemon.store.projects.getProjectSnapshot(project.projectId, daemon.ownerPrincipal()).jobs.filter(job => job.kind !== "analysis").every(job => job.runId === "new-run")).toBe(true);
}, 60000);
