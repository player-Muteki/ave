import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  AveClient,
  SourceImport,
  createUploadChannels,
  sha256HexBrowserSafe,
} from "@ave/client-sdk";
import type {
  EditPlanDraftV1,
  JobSnapshot,
  PlanningRunStatus,
  SourceAsset,
} from "@ave/contracts";
import { AveDaemon } from "../src/index.js";
import { clipDraft, importMedia } from "./e2e/harness.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN_SCRIPT = path.resolve(
  __dirname,
  "../../../conformance/r0-baseline/generate_golden_media.py",
);

const tempDirs: string[] = [];
const daemons: AveDaemon[] = [];
const httpServers: http.Server[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitForRunTerminal(
  client: AveClient,
  projectId: string,
  runId: string,
): Promise<PlanningRunStatus> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const status = await client.call<PlanningRunStatus>("video.v1.get_planning_run", {
      projectId,
      runId,
    });
    if (status.state === "settled" || status.state === "failed" || status.state === "interrupted") {
      return status;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for planning run ${runId}`);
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
      throw new Error(`Job ${jobId} failed: ${JSON.stringify(job.error)}`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

async function startMockProviderServer(
  handler: (body: { messages: Array<{ role: string; content?: string }> }) => Promise<unknown> | unknown,
  onError?: (error: unknown) => void,
): Promise<string> {
  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      messages: Array<{ role: string; content?: string }>;
    };
    try {
      const reply = await handler(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    } catch (err) {
      onError?.(err);
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: String(err) } }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  httpServers.push(server);
  const addr = server.address() as { port: number };
  return `http://127.0.0.1:${addr.port}/v1`;
}

afterEach(async () => {
  while (daemons.length) {
    await daemons.pop()!.stop().catch(() => {});
  }
  while (httpServers.length) {
    const s = httpServers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

it("sends the selected source pixels through the worker and binds a cut to the observed frame", async () => {
  const home = await makeTempDir("ave-observation-run-");
  const file = path.join(home, "two-colors.mp4");
  await execFileAsync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=red:s=160x90:r=4:d=1",
    "-f", "lavfi", "-i", "color=blue:s=160x90:r=4:d=1", "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0",
    "-c:v", "libx264", file]);
  let receiverError: unknown;
  let source!: SourceAsset;
  let draft!: EditPlanDraftV1;
  let step = 0;
  const sec = (num: number, den = 1) => ({ num: String(num), den: String(den) });
  const call = (name: string, args: unknown) => ({ choices: [{ message: {
    role: "assistant", content: null, tool_calls: [{ id: "call-" + step, type: "function",
      function: { name, arguments: JSON.stringify(args) } }],
  } }] });
  const baseUrl = await startMockProviderServer(async body => {
    step++;
    const args = { assetId: source.assetId, contentHash: source.original.sha256 };
    const toolOutput = body.messages.filter(m => m.role === "tool").at(-1)?.content;
    if (step === 1) {
      expect(body.messages.at(-1)?.content).toContain(JSON.stringify({
        ...args, observation: { mode: "overview", streamUid: source.streams[0]!.streamUid },
      }));
      return call("get_contact_sheet", args);
    }
    if (step === 2 || step === 3) {
      if (step === 2) expect(JSON.parse(toolOutput!).streams[0].streamUid).toBe(source.streams[0]!.streamUid);
      else expect(toolOutput).toContain("PERMISSION_DENIED");
      // Asking for an earlier frame outside the operator's bound selection must fail.
      return call("get_contact_sheet", { ...args, observation: { mode: "inspect", streamUid: source.streams[0]!.streamUid,
        sourceRange: { start: step === 2 ? sec(0) : sec(3, 4), duration: sec(1, 2) }, maxFrames: 2 } });
    }
    if (step !== 4) throw new Error("Unexpected provider turn");
    const image = (body.messages.at(-1)!.content as unknown as Array<{ type: string; image_url?: {url: string} }>)
      .find(part => part.type === "image_url")!.image_url!.url;
    expect(image).toMatch(/^data:image\/jpeg;base64,/);
    const jpeg = Buffer.from(image.split(",")[1]!, "base64");
    const manifest = JSON.parse(toolOutput!);
    expect(manifest.previewSha256).toBe(createHash("sha256").update(jpeg).digest("hex"));
    expect(manifest.frames.map((f: {sourceTime: unknown}) => f.sourceTime)).toEqual([sec(3, 4), sec(1)]);
    expect(manifest.columns).toBe(2);
    const sheet = path.join(home, "received.jpg");
    await writeFile(sheet, jpeg);
    const { stdout: rgb } = await execFileAsync("ffmpeg", ["-v","error","-i",sheet,
      "-vf","scale=32:16:flags=area","-frames:v","1","-f","rawvideo","-pix_fmt","rgb24","pipe:1"], { encoding: "buffer" });
    const left = (8 * 32 + 8) * 3;
    const right = (8 * 32 + 24) * 3;
    expect(rgb[left]!).toBeGreaterThan(rgb[left + 2]! + 80);
    expect(rgb[right + 2]!).toBeGreaterThan(rgb[right]! + 80);
    draft.trimOperations[0]!.sourceRange = { start: manifest.frames[1].sourceTime, duration: sec(1) };
    draft.trimOperations[0]!.recordRange.duration = sec(1);
    return call("submit_edit_plan", draft);
  }, error => { receiverError = error; });
  const daemon = await AveDaemon.create({ aveHome: home, planner: { baseUrl } });
  daemons.push(daemon);
  const addr = await daemon.start();
  const client = new AveClient({ url: addr.wsUrl, auth: { kind: "localOwner", token: addr.ownerToken },
    WebSocketImpl: WebSocket as unknown as new (url: string) => never });
  try {
    await client.connect();
    const { projectId } = await client.createProject({ requestId: "create", title: "Observe before cutting" });
    source = await importMedia(client, projectId, file, "source");
    const project = await client.getProject(projectId);
    draft = clipDraft(project, source, { tag: "observed", intent: "保留蓝色画面" });
    const model = { provider: "local", id: "image-receiver" };
    await client.call("video.v1.set_model_policy", { requestId: "policy", projectId,
      policy: { provider: model.provider, modelId: model.id, enabled: true, stages: ["planning"], location: "local" } });
    const run = await client.call<PlanningRunStatus>("video.v1.start_planning_run", {
      requestId: "observe", projectId, prompt: "从红色变蓝时开始剪", model,
      objectEditScope: { assetId: source.assetId, expectedRevision: project.revision,
        sourceRange: { start: sec(3,4), duration: sec(5,4) } },
    });
    const terminal = await waitForRunTerminal(client, projectId, run.runId);
    const { events } = await client.call<{events: Array<{type: string; payload: {delivery?: string}}>}>(
      "video.v1.get_run_events", { requestId: "events", projectId, runId: run.runId });
    if (receiverError) throw receiverError;
    expect(terminal.state).toBe("settled");
    const result = await client.getProject(projectId);
    expect(step).toBe(4);
    expect(result.plans[0]!.trimOperations[0]!.sourceRange.start).toEqual(sec(1));
    expect(events.filter(e => e.type === "agent.observation_delivered").map(e => e.payload.delivery)).toEqual(["images_attached"]);
    expect(JSON.stringify(events)).not.toContain("base64,");
  } finally { client.close(); }
}, 60_000);

it("sends real selected pixels for scene questions and follow-ups, and enforces per-turn and project image restrictions", async () => {
  const home = await makeTempDir("ave-user-requested-frames-");
  const file = path.join(home, "source.mp4");
  await execFileAsync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=blue:s=160x90:r=4:d=2", "-c:v", "libx264", file]);
  let requests = 0;
  let receiverError: unknown;
  let forbiddenArgs: object | undefined;
  const baseUrl = await startMockProviderServer(async body => {
    requests++;
    if (forbiddenArgs) {
      expect(JSON.stringify(body.messages)).not.toContain("data:image/");
      if (!body.messages.some(m => m.role === "tool")) return { choices: [{ message: {
        role: "assistant", content: null, tool_calls: [{ id: "refused", type: "function", function: {
          name: "get_contact_sheet", arguments: JSON.stringify(forbiddenArgs),
        } }],
      } }] };
      expect(body.messages.at(-1)?.content).toContain("PERMISSION_DENIED");
      return { choices: [{ message: { role: "assistant", content: "只使用元数据。" } }] };
    }
    expect(body.messages.some(m => m.role === "assistant" || m.role === "tool")).toBe(false);
    const parts = body.messages.flatMap(m => Array.isArray(m.content) ? m.content : []) as
      Array<{ type: string; image_url?: { url: string }; text?: string }>;
    const dataUrl = parts.find(p => p.type === "image_url")?.image_url?.url;
    expect(dataUrl).toMatch(/^data:image\/jpeg;base64,/);
    const jpeg = Buffer.from(dataUrl!.split(",")[1]!, "base64");
    expect(JSON.stringify(body.messages)).toContain(createHash("sha256").update(jpeg).digest("hex"));
    const received = path.join(home, "received.jpg");
    await writeFile(received, jpeg);
    const { stdout } = await execFileAsync("ffmpeg", ["-v", "error", "-i", received, "-vf", "scale=1:1",
      "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { encoding: "buffer" });
    expect(stdout[2]!).toBeGreaterThan(stdout[0]! + 120);
    return { choices: [{ message: { role: "assistant", content: "蓝色" } }] };
  }, error => { receiverError = error; });
  const daemon = await AveDaemon.create({ aveHome: home, planner: { baseUrl } });
  daemons.push(daemon);
  const address = await daemon.start();
  const client = new AveClient({ url: address.wsUrl, auth: { kind: "localOwner", token: address.ownerToken },
    WebSocketImpl: WebSocket as unknown as new (url: string) => never });
  await client.connect();
  try {
    const { projectId } = await client.createProject({ requestId: "create", title: "直接观察" });
    const asset = await importMedia(client, projectId, file, "selected");
    const project = await client.getProject(projectId);
    const model = { provider: "local", id: "vision" };
    const policy = { provider: model.provider, modelId: model.id, location: "local", stages: ["planning"], enabled: true };
    await client.call("video.v1.set_model_policy", { projectId, requestId: "allow", policy: { ...policy, maxFrames: "1" } });
    const input = { projectId, model, objectEditScope: {
      assetId: asset.assetId, expectedRevision: project.revision,
      sourceRange: { start: { num: "1", den: "1" }, duration: { num: "1", den: "4" } },
    } };
    const ask = async (requestId: string, prompt: string) => {
      const run = await client.call<PlanningRunStatus>("video.v1.start_planning_run", { ...input, requestId, prompt });
      return waitForRunTerminal(client, projectId, run.runId);
    };
    for (const [requestId, prompt] of [
      ["scene", "你能告诉我视频里发生了什么吗"], ["follow-up", "你看不到画面吗"],
      ["again", "那你再看看呢？"], ["explicit", "/看画面 选区是什么颜色？"],
    ] as const) {
      const success = await ask(requestId, prompt);
      if (receiverError) throw receiverError;
      expect(success.state).toBe("settled");
      const { events } = await client.call<{ events: Array<{ type: string; payload: { source?: string } }> }>(
        "video.v1.get_run_events", { projectId, runId: success.runId, requestId: "receipt-" + requestId });
      expect(events.filter(e => e.type === "agent.observation_delivered").map(e => e.payload.source)).toEqual(["user"]);
    }
    expect(requests).toBe(4);
    forbiddenArgs = { assetId: asset.assetId, contentHash: asset.original.sha256,
      observation: { mode: "overview", streamUid: asset.streams[0]!.streamUid } };
    expect((await ask("privacy", "不要看画面，只看元数据。")).state).toBe("settled");
    if (receiverError) throw receiverError;
    expect(requests).toBe(6);
    forbiddenArgs = undefined;
    await client.call("video.v1.set_model_policy", { projectId, requestId: "deny", policy: { ...policy, maxFrames: "0" } });
    expect((await ask("denied", "你看不到画面吗")).state).toBe("failed");
    expect(requests).toBe(6);
  } finally { client.close(); }
}, 60_000);

describe("@ave/daemon R3 Native Planner E2E", () => {
  it("runs NL -> native planner-worker -> EditPlan -> human approval -> real FFmpeg render and enforces closed tool boundaries", async () => {
    const mediaDir = await makeTempDir("ave-r3-media-");
    const aveHome = await makeTempDir("ave-r3-home-");

    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);
    const cfrPath = path.join(mediaDir, "cfr_25fps_av.mp4");
    const cfrBytes = await readFile(cfrPath);

    let mode: "happy" | "security" | "hang" = "happy";
    let step = 0;
    let projectRef: {
      projectId: string;
      revision: string;
      baseAssetManifestHash: string;
      assetId: string;
      assetSha256: string;
      streamUid: string;
    } = null as never;

    const baseUrl = await startMockProviderServer(async () => {
      if (mode === "hang") {
        await new Promise((r) => setTimeout(r, 15_000));
        return { choices: [{ message: { role: "assistant", content: "too late" } }] };
      }

      if (mode === "security") {
        step += 1;
        if (step === 1) {
          return {
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "bad-shell",
                      type: "function",
                      function: { name: "bash", arguments: JSON.stringify({ cmd: "id" }) },
                    },
                    {
                      id: "bad-approve",
                      type: "function",
                      function: {
                        name: "decide_approval",
                        arguments: JSON.stringify({ approvalId: "a1", decision: "approve" }),
                      },
                    },
                    {
                      id: "bad-cross-proj",
                      type: "function",
                      function: {
                        name: "get_project_snapshot",
                        arguments: JSON.stringify({ projectId: "other-project-999" }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        }
        return {
          choices: [
            {
              message: {
                role: "assistant",
                content: "Refused disallowed operations and closed safely.",
              },
            },
          ],
        };
      }

      step += 1;
      const draft: EditPlanDraftV1 = {
        schemaVersion: "video.edit-plan/v1",
        projectId: projectRef.projectId,
        baseTimelineRevision: projectRef.revision,
        baseAssetManifestHash: projectRef.baseAssetManifestHash,
        preferredDeterministicBackendId: "ffmpeg",
        intent: "Trim first 2 seconds via native planner",
        trimOperations: [
          {
            opId: "trim-1",
            order: "1",
            trackId: "v1",
            clipId: "clip-1",
            source: {
              assetId: projectRef.assetId,
              assetContentHash: projectRef.assetSha256,
              streamUid: projectRef.streamUid,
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

      if (step === 1) {
        return {
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "tc-meta",
                    type: "function",
                    function: {
                      name: "get_asset_metadata",
                      arguments: JSON.stringify({
                        assetId: projectRef.assetId,
                        contentHash: projectRef.assetSha256,
                      }),
                    },
                  },
                ],
              },
            },
          ],
        };
      }
      if (step === 2) {
        return {
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "tc-validate",
                    type: "function",
                    function: {
                      name: "validate_edit_plan",
                      arguments: JSON.stringify(draft),
                    },
                  },
                ],
              },
            },
          ],
        };
      }
      return {
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "tc-submit",
                  type: "function",
                  function: {
                    name: "submit_edit_plan",
                    arguments: JSON.stringify(draft),
                  },
                },
              ],
            },
          },
        ],
      };
    });

    const daemon = await AveDaemon.create({
      aveHome,
      planner: { baseUrl, model: "scripted-mock-planner", maxTurns: 8 },
    });
    daemons.push(daemon);
    const addr = await daemon.start();

    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();

    const caps = await client.getCapabilities();
    expect(caps.features).toContain("native-planner");

    const project = await client.createProject({ requestId: "r3-p1", title: "R3 Native Planner" });
    const otherProj = await client.createProject({
      requestId: "r3-p2",
      title: "Other Isolated Project",
    });
    expect(otherProj.projectId).not.toBe(project.projectId);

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
      "r3-up-1",
    );
    const asset: SourceAsset = await importer.transfer(
      createUploadChannels(client),
      sha256HexBrowserSafe,
    );
    const refreshed = await client.getProject(project.projectId);
    const videoStream = asset.streams.find((s) => s.kind === "video")!;
    projectRef = {
      projectId: project.projectId,
      revision: refreshed.revision,
      baseAssetManifestHash: refreshed.baseAssetManifestHash,
      assetId: asset.assetId,
      assetSha256: asset.original.sha256,
      streamUid: videoStream.streamUid,
    };

    // 1. Happy path run
    const started = await client.call<PlanningRunStatus>("video.v1.start_planning_run", {
      requestId: "r3-run-1",
      projectId: project.projectId,
      prompt: "Trim the first 2 seconds cleanly",
    });
    expect(started.state).toBe("running");

    const settled = await waitForRunTerminal(client, project.projectId, started.runId);
    expect(settled.state).toBe("settled");

    // Verify agent_settled did NOT auto-approve or auto-create any render job
    const afterPlan = await client.getProject(project.projectId);
    expect(afterPlan.plans).toHaveLength(1);
    expect(afterPlan.approvals).toHaveLength(1);
    expect(afterPlan.approvals[0]!.status).toBe("pending");
    expect(afterPlan.jobs).toHaveLength(0);

    const runEvs = await client.call<{ events: Array<{ type: string }> }>(
      "video.v1.get_run_events",
      {
        requestId: "r3-rev-1",
        projectId: project.projectId,
        runId: started.runId,
      },
    );
    expect(runEvs.events.some((e) => e.type === "agent.plan_submitted")).toBe(true);

    // Human approves -> creates job -> real FFmpeg renders preview
    const approval = afterPlan.approvals[0]!;
    const approved = await client.decideApproval({
      requestId: "r3-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: afterPlan.revision,
      decision: "approve",
    });
    const previewJob = await client.createJob({
      requestId: "r3-job-1",
      projectId: project.projectId,
      approvalId: approval.approvalId,
      grantId: approved.grant!.grantId,
      expectedRevision: afterPlan.revision,
    });
    const previewDone = await waitForJobTerminal(client, project.projectId, previewJob.job.jobId, [
      "awaiting_review",
    ]);
    expect(previewDone.artifacts.some((a) => a.kind === "qa")).toBe(true);

    // 2. Closed tool surface + cross-project isolation
    mode = "security";
    step = 0;
    const secStarted = await client.call<PlanningRunStatus>("video.v1.start_planning_run", {
      requestId: "r3-run-2",
      projectId: project.projectId,
      prompt: "Try disallowed tools",
    });
    const secSettled = await waitForRunTerminal(client, project.projectId, secStarted.runId);
    expect(secSettled.state).toBe("settled");
    const secEvents = await client.call<{ events: Array<{ type: string; payload: unknown }> }>(
      "video.v1.get_run_events",
      {
        requestId: "r3-rev-2",
        projectId: project.projectId,
        runId: secStarted.runId,
      },
    );
    expect(secEvents.events.filter((e) => e.type === "agent.tool_rejected").length).toBeGreaterThanOrEqual(2);
    const otherAfter = await client.getProject(otherProj.projectId);
    expect(otherAfter.plans).toHaveLength(0);

    // 3. Operator abort via stop_planning_run
    mode = "hang";
    const hangStarted = await client.call<PlanningRunStatus>("video.v1.start_planning_run", {
      requestId: "r3-run-3",
      projectId: project.projectId,
      prompt: "Hang and be aborted",
    });
    await new Promise((r) => setTimeout(r, 200));
    const instruction = { requestId: "r3-steer-once", projectId: project.projectId, runId: hangStarted.runId, text: "保留原声" };
    await client.call("video.v1.steer_planning_run", instruction);
    await client.call("video.v1.steer_planning_run", instruction);
    expect((await client.getProject(project.projectId)).planningRuns!.find(run => run.runId === hangStarted.runId)?.instructions).toEqual([{ kind: "steer", text: "保留原声", seq: expect.stringMatching(/^\d+$/) }]);
    const stopped = await client.call<PlanningRunStatus>("video.v1.stop_planning_run", {
      projectId: project.projectId,
      runId: hangStarted.runId,
    });
    expect(stopped.state).toBe("interrupted");
    // A delayed retry is still the same accepted instruction, even after stop.
    await client.call("video.v1.steer_planning_run", instruction);

    // 4. Restart reconciliation: reserve active run in store directly, restart daemon
    const reserved = daemon.store.jobs.reservePlanningRun(
      project.projectId,
      "r3-run-4",
      "Crash mid-run",
      daemon.ownerPrincipal(),
    );
    client.close();
    await daemon.stop();
    daemons.pop();

    const restarted = await AveDaemon.create({ aveHome });
    daemons.push(restarted);
    const restartedAddr = await restarted.start();
    const client2 = new AveClient({
      url: restartedAddr.wsUrl,
      auth: { kind: "localOwner", token: restartedAddr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client2.connect();
    const reconciled = await client2.call<PlanningRunStatus>("video.v1.get_planning_run", {
      projectId: project.projectId,
      runId: reserved.receipt.runId,
    });
    expect(reconciled.state).toBe("interrupted");
    client2.close();
  });
});

it("authorizes a desktop Responses run, submits once, and renders exactly 50 muted frames after approval", async () => {
  const home = await makeTempDir("ave-chatgpt-test-");
  const stub = path.join(home, "worker.mjs");
  const draftFile = path.join(home, "draft.json");
  const entry = path.resolve(__dirname, "../../planner-worker/dist/worker-main.js");
  // Replace only the worker's network transport, keeping the real planner, broker and FFmpeg.
  await writeFile(stub, `
    import { readFileSync } from "node:fs";
    let turn = 0;
    globalThis.fetch = async (url, request) => {
      if (url !== "https://api.openai.com/v1/responses" || request.headers.authorization !== "Bearer fixture") throw Error("unexpected transport");
      const body = JSON.parse(request.body);
      if (body.tools[0].tools.length !== 17 || !body.stream || body.store) throw Error("unexpected request");
      const draft = JSON.parse(readFileSync(${JSON.stringify(draftFile)}, "utf8"));
      const first = turn++ === 0;
      if (!first && !body.input.some(item => item.type === "function_call_output" && item.call_id === "validate")) throw Error("missing result");
      const progress = { id: "progress", type: "message", role: "assistant", phase: "commentary",
        content: [{ type: "output_text", text: "我会先校验剪辑范围。" }] };
      const output = [...(first ? [progress] : []), {type:"function_call",namespace:"ave",name:first?"validate_edit_plan":"submit_edit_plan",
        call_id:first?"validate":"submit",arguments:JSON.stringify(draft)}];
      return new Response("data: " + JSON.stringify({type:"response.completed",response:{output}}) + "\\n\\n");
    };
    await import(${JSON.stringify(pathToFileURL(entry).href)});
  `);
  const daemon = await AveDaemon.create({aveHome:home,plannerWorkerEntryPath:stub});
  daemons.push(daemon);
  const address=await daemon.start();
  const client=new AveClient({url:address.wsUrl,auth:{kind:"localOwner",token:address.ownerToken},
    WebSocketImpl:WebSocket as unknown as new(url:string)=>never,reconnect:false});
  await client.connect();
  try {
    const project=await client.createProject({requestId:"project",title:"ChatGPT fixture"});
    const projectId=project.projectId;
    await execFileAsync("python3",[GOLDEN_SCRIPT,"--out-dir",home]);
    const bytes=await readFile(path.join(home,"cfr_25fps_av.mp4"));
    const asset=await new SourceImport(projectId,new File([new Uint8Array(bytes)],"sample.mp4",{type:"video/mp4"}),"upload")
      .transfer(createUploadChannels(client),sha256HexBrowserSafe);
    const model={provider:"chatgpt",id:"fixture-model"};
    const input={projectId,requestId:"run",model,prompt:"只保留开头两秒，并把这段静音"};
    const owner=daemon.ownerPrincipal();
    let tokenRequests=0;
    const access=async()=>{tokenRequests++;return "fixture";};
    await expect(daemon.planner.startRun(input,owner,access)).rejects.toThrow();
    expect(tokenRequests).toBe(0);
    await client.call("video.v1.set_project_cloud_policy",{projectId,requestId:"cloud",allowCloudModels:true});
    await client.call("video.v1.set_model_policy",{projectId,requestId:"policy",
      policy:{provider:model.provider,modelId:model.id,stages:["planning"],location:"cloud",enabled:true}});
    await expect(client.call("video.v1.start_planning_run",input)).rejects.toThrow();
    const base=await client.getProject(projectId);
    const range={start:{num:"0",den:"1"},duration:{num:"2",den:"1"}};
    const source=(kind:string)=>({assetId:asset.assetId,assetContentHash:asset.original.sha256,
      streamUid:asset.streams.find(s=>s.kind===kind)!.streamUid,probeRevision:"1"});
    const trim={opId:"trim",order:"1",trackId:"v1",clipId:"c",source:source("video"),sourceRange:range,recordRange:range};
    const draft:EditPlanDraftV1={schemaVersion:"video.edit-plan/v1",projectId,baseTimelineRevision:base.revision,
      baseAssetManifestHash:base.baseAssetManifestHash,preferredDeterministicBackendId:"ffmpeg",intent:input.prompt,
      trimOperations:[trim],audioOperations:[{...trim,opId:"mute",source:source("audio"),gainMilli:"0",mute:true}],
      transformOperations:[],transitionOperations:[],subtitleOperations:[],generationRequests:[],qaRequirements:[],externalDestinations:[],maxCostMicros:"0"};
    await writeFile(draftFile,JSON.stringify(draft));
    const run=await daemon.planner.startRun(input,owner,access);
    expect((await daemon.planner.startRun(input,owner,access)).runId).toBe(run.runId);
    expect((await waitForRunTerminal(client,projectId,run.runId)).state).toBe("settled");
    const events=await client.call<{events:Array<{type:string;payload:{planId?:string;text?:string;detail?:string}}>}>(
      "video.v1.get_run_events",{projectId,runId:run.runId,requestId:"terminal"});
    expect(events.events.filter(e=>e.type==="agent.message").map(e=>e.payload.text)).toEqual(["我会先校验剪辑范围。"]);
    const settled = events.events.find(e=>e.type==="run.settled");
    expect(settled?.payload.planId).toBeTruthy();
    expect(settled?.payload.detail).not.toContain("我会先校验剪辑范围。");
    const pending=await client.getProject(projectId);
    expect(pending.jobs).toHaveLength(0);
    expect(pending.plans).toHaveLength(1);
    expect(pending.approvals).toHaveLength(1);
    const approval=pending.approvals[0];
    expect(approval.status).toBe("pending");
    const decision=await client.decideApproval({requestId:"approve",approvalId:approval.approvalId,expectedRevision:pending.revision,decision:"approve"});
    const job=await client.createJob({requestId:"render",projectId,approvalId:approval.approvalId,grantId:decision.grant!.grantId,expectedRevision:pending.revision});
    const done=await waitForJobTerminal(client,projectId,job.job.jobId,["awaiting_review"]);
    const artifact=done.artifacts.find(a=>a.kind==="candidate")!;
    const file=daemon.cas.pathFor(artifact.blob);
    const probe=await execFileAsync("ffprobe",["-v","error","-select_streams","v:0","-count_frames","-show_entries","stream=nb_read_frames,duration","-of","json",file]);
    const [video]=JSON.parse(probe.stdout).streams;
    expect(Number(video.nb_read_frames)).toBe(50);
    expect(Number(video.duration)).toBe(2);
    const audio=await execFileAsync("ffmpeg",["-v","error","-i",file,"-map","0:a:0","-f","s16le","pipe:1"],{encoding:"buffer"});
    expect(audio.stdout.length).toBeGreaterThan(0);
    expect(audio.stdout.every(b=>b===0)).toBe(true);
  } finally {client.close();}
},60000);

it("sends completed project exchanges to Responses after reopening the daemon and isolates other projects", async () => {
  const aveHome = await makeTempDir("ave-planner-memory-");
  const worker = path.join(aveHome, "worker.mjs");
  const capture = path.join(aveHome, "request.json");
  const entry = path.resolve(__dirname, "../../planner-worker/dist/worker-main.js");
  await writeFile(worker, `
    import { writeFileSync } from "node:fs";
    globalThis.fetch = async (_url, request) => {
      writeFileSync(${JSON.stringify(capture)}, request.body);
      const output = [{ type: "message", content: [{ type: "output_text", text: "我建议用淡入作为开场。" }] }];
      return new Response("data: " + JSON.stringify({ type: "response.completed", response: { output } }) + "\\n\\n");
    };
    await import(${JSON.stringify(pathToFileURL(entry).href)});
  `);
  const options = { aveHome, plannerWorkerEntryPath: worker };
  let daemon = await AveDaemon.create(options);
  daemons.push(daemon);
  const owner = daemon.ownerPrincipal();
  const model = { provider: "chatgpt", id: "fixture-model" };
  function createProject(requestId: string) {
    const { projectId } = daemon.store.projects.createProject({ requestId, title: "Project", principal: owner });
    daemon.store.projects.setProjectCloudPolicy({ projectId, requestId: "cloud", allowCloudModels: true }, owner);
    daemon.store.plans.setModelPolicy({ projectId, requestId: "model", policy: {
      provider: model.provider, modelId: model.id, location: "cloud", enabled: true, stages: ["planning"],
    } }, owner);
    return projectId;
  }
  async function ask(projectId: string, requestId: string, prompt: string) {
    const run = await daemon.planner.startRun({ projectId, requestId, model, prompt }, owner, async () => "fixture");
    await expect.poll(() => daemon.planner.status(projectId, run.runId, owner).state, { timeout: 5000 }).toBe("settled");
    const request = JSON.parse(await readFile(capture, "utf8"));
    return request.input.at(-1).content as string;
  }
  const project = createProject("first");
  const other = createProject("other");
  const original = "片头只留三秒，风格你来选。";
  await ask(project, "first-turn", original);
  await daemon.stop();
  daemons.pop();
  daemon = await AveDaemon.create(options);
  daemons.push(daemon);
  const followUp = "按你刚才建议的风格来，改成五秒。";
  const request = await ask(project, "second-turn", followUp);
  expect(request).toContain(original);
  expect(request).toContain("我建议用淡入作为开场。");
  expect(request).toContain(followUp);
  const isolated = await ask(other, "unrelated", "剪出精彩片段。");
  expect(isolated).not.toContain(original);
  expect(isolated).not.toContain("我建议用淡入作为开场。");
});

it("blocks a stale draft and adopts the latest timeline, protection and scope after steering", async () => {
  const home = await makeTempDir("ave-planner-steering-");
  let pendingTurn: { draft: EditPlanDraftV1; release: (reply: unknown) => void } | undefined;
  const seen: Array<{ baseVersion: number; scope: { clipIds: string[] }; content: string }> = [];
  let mode: "stale" | "steer" = "stale";
  let turn = 0;
  const reply = (draft: EditPlanDraftV1) => ({
    usage: { prompt_tokens: 120, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 20 } },
    choices: [{ message: { role: "assistant", tool_calls: [{
      id: "submit-" + turn, type: "function",
      function: { name: "submit_edit_plan", arguments: JSON.stringify(draft) },
    }] } }],
  });
  const baseUrl = await startMockProviderServer(({ messages }) => {
    turn++;
    const content = messages.find((m) => m.role === "user")!.content!;
    const frozen = JSON.parse(content.split("Canonical project snapshot:\n")[1]!.split("\n\n")[0]!).editing;
    seen.push({ baseVersion: frozen.baseVersion, scope: frozen.scope, content });
    const draft = structuredClone(frozen.document.draft) as EditPlanDraftV1;
    const clip = draft.trimOperations.find((c) => c.clipId === frozen.scope.clipIds[0])!;
    clip.sourceRange.start = { num: "1", den: "5" };
    draft.intent = "只滑移选中片段";
    if (turn === 1) return new Promise((release) => { pendingTurn = { draft, release }; });
    if (mode === "stale") return { choices: [{ message: { role: "assistant", content: "请确认选区。" } }] };
    return reply(draft);
  });
  const worker = path.join(home, "exit-after-submit.mjs");
  const entry = path.resolve(__dirname, "../../planner-worker/dist/worker-main.js");
  // Exit after the real Pi worker receives the commit but before its terminal
  // event. The reopened daemon must recover the saved result exactly once.
  await writeFile(worker, `
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = function (data, ...args) {
      if (String(data).includes('"type":"agent.plan_submitted"')) process.exit(91);
      return write(data, ...args);
    };
    await import(${JSON.stringify(pathToFileURL(entry).href)});
  `);
  const options = { aveHome: home, plannerWorkerEntryPath: worker, planner: { baseUrl, model: "fixture", timeoutMs: 15000 } };
  let daemon = await AveDaemon.create(options);
  daemons.push(daemon);
  const address = await daemon.start();
  const client = new AveClient({ url: address.wsUrl, auth: { kind: "localOwner", token: address.ownerToken },
    WebSocketImpl: WebSocket as unknown as new (url: string) => never, reconnect: false });
  await client.connect();
  try {
    const project = await client.createProject({ requestId: "p", title: "规划期间手动编辑" });
    const { projectId } = project;
    const { conversationId } = await client.call<{ conversationId: string }>(
      "video.v1.create_conversation", { projectId, requestId: "conversation" },
    );
    await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", home]);
    const bytes = new Uint8Array(await readFile(path.join(home, "cfr_25fps_av.mp4")));
    const asset = await new SourceImport(projectId, new File([bytes], "sample.mp4", { type: "video/mp4" }), "upload")
      .transfer(createUploadChannels(client), sha256HexBrowserSafe);
    const canonical = await client.getProject(projectId);
    const range = (start: number, duration: number) => ({
      start: { num: String(start), den: "1" }, duration: { num: String(duration), den: "1" },
    });
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1", projectId, intent: "两段初稿",
      baseTimelineRevision: canonical.revision, baseAssetManifestHash: canonical.baseAssetManifestHash,
      trimOperations: [1, 2].map((index) => ({
        trackId: "v1", clipId: "clip-" + index, opId: "trim-" + index, order: String(index),
        source: { assetId: asset.assetId, assetContentHash: asset.original.sha256, probeRevision: "1",
          streamUid: asset.streams.find((s) => s.kind === "video")!.streamUid },
        sourceRange: range(0, 1), recordRange: range(index - 1, 1),
      })),
      audioOperations: [], transformOperations: [], transitionOperations: [], subtitleOperations: [],
      generationRequests: [], qaRequirements: [], externalDestinations: [], maxCostMicros: "0",
    };
    const { freezeEditingContext, submitEditingProposal } = await import("../src/editing-planning.js");
    const owner = daemon.ownerPrincipal();
    const initial = { projectId, conversationId, requestId: "initial", prompt: "两段初稿",
      editing: { baseVersion: 0, scope: { clipIds: [] } } };
    submitEditingProposal(daemon.store, draft, "initial", "draft", owner, freezeEditingContext(daemon.store, initial, owner));
    const start = (requestId: string, baseVersion: number) => client.call<PlanningRunStatus>("video.v1.start_planning_run", {
      projectId, requestId, conversationId, prompt: "把第一段源入点右移五帧。",
      editing: { baseVersion, scope: { clipIds: ["clip-1"] } },
    });
    const paused = () => expect.poll(() => pendingTurn, { timeout: 5000 }).toBeDefined();
    const stale = await start("stale", 1);
    await paused();
    await client.changeEditingSequence({
      projectId, conversationId, requestId: "caption", action: "edit", baseVersion: 1, changes: [
        { kind: "subtitle", clipId: "clip-1", cueId: "manual", text: "手动字幕", range: range(0, 1) },
      ],
    });
    pendingTurn!.release(reply(pendingTurn!.draft));
    expect((await waitForRunTerminal(client, projectId, stale.runId)).state).toBe("failed");
    const rejected = await client.getProject(projectId);
    expect(rejected.plans.filter((plan) => plan.runId === stale.runId)).toHaveLength(0);
    expect(rejected.planningRuns?.find((run) => run.runId === stale.runId)?.error?.code).toBe("REVISION_CONFLICT");

    mode = "steer";
    turn = 0;
    pendingTurn = undefined;
    const steered = await start("steered", 2);
    await paused();
    await client.changeEditingSequence({
      projectId, conversationId, requestId: "protect", action: "edit", baseVersion: 2, changes: [
        { kind: "protect", clipId: "clip-1", mode: "position" },
      ],
    });
    const requestId = "steer-current";
    const sendSteer = (clipIds: string[]) => client.call("video.v1.steer_planning_run", {
      projectId, requestId, runId: steered.runId, text: "改第二段，第一段和字幕保持原样。",
      editing: { baseVersion: 3, scope: { clipIds } },
    });
    await expect(client.call("video.v1.steer_planning_run", {
      projectId, requestId: "invalid-steer", runId: steered.runId, text: "不扩大选区",
      editing: { baseVersion: 3, scope: { clipIds: [] } },
    })).rejects.toThrow();
    const steerReceipt = await sendSteer(["clip-2"]);
    expect(await sendSteer(["clip-2"])).toEqual(steerReceipt);
    pendingTurn!.release(reply(pendingTurn!.draft));
    expect((await waitForRunTerminal(client, projectId, steered.runId)).state).toBe("settled");
    const result = await client.getEditingState({ projectId, conversationId });
    expect(result.current?.version).toBe(3);
    expect(result.candidates.filter((candidate) => candidate.runId === steered.runId)).toHaveLength(1);
    const candidate = result.candidates.find((c) => c.runId === steered.runId)!;
    expect(candidate).toMatchObject({ baseVersion: 3, status: "pending", scope: { clipIds: ["clip-2"] } });
    expect(candidate.differences.map((change) => change.clipId)).toEqual(["clip-2"]);
    expect(candidate.document.draft.subtitleOperations[0]?.text).toBe("手动字幕");
    expect(candidate.document.protectedClips).toEqual([{ clipId: "clip-1", mode: "position" }]);
    expect(seen.at(-1)).toMatchObject({ baseVersion: 3, scope: { clipIds: ["clip-2"] } });
    expect(seen.at(-1)?.content).toContain("改第二段，第一段和字幕保持原样。");
    expect(seen.at(-1)?.content).not.toContain('"baseVersion":2');
    const { events } = await client.call<{ events: Array<{ type: string; payload: unknown }> }>("video.v1.get_run_events", {
      projectId, runId: steered.runId, requestId: "events",
    });
    expect(events.filter((event) => event.type === "agent.instruction_applied")).toMatchObject([
      { payload: { instructionId: requestId, turn: 2 } },
    ]);
    expect(events.filter((event) => event.type === "agent.turn").at(-1)).toMatchObject({
      payload: { usage: { inputTokens: 120, outputTokens: 50, cachedInputTokens: 20 } },
    });
    expect(events.filter((event) => event.type === "run.settled")).toHaveLength(1);
    expect(events.some((event) => event.type === "agent.plan_submitted")).toBe(false);
    // Durable receipt survives the daemon process and is safe to reconcile/retry.
    client.close();
    await daemon.stop();
    daemons.pop();
    daemon = await AveDaemon.create(options);
    daemons.push(daemon);
    expect(daemon.planner.status(projectId, steered.runId, daemon.ownerPrincipal()).state).toBe("settled");
    expect(daemon.store.projects.editing.state(projectId, daemon.ownerPrincipal(), conversationId)
      .candidates.filter((c) => c.runId === steered.runId)).toHaveLength(1);
  } finally {
    client.close();
  }
}, 30000);
