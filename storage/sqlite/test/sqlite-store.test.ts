import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ContentAddressedStore, sha256Bytes } from "@ave/cas";
import type { EditPlanDraftV1, EditorPrincipal, ObjectCandidate, SourceAsset } from "@ave/contracts";
import { AveStore, resolveAveHome } from "../src/index.js";

const OWNER: EditorPrincipal = { principalId: "owner", role: "owner", projectIds: null };
const tempDirs: string[] = [];

it("rejects stale model policy updates racing a frame-preview revocation", async () => {
  const { store } = await createTempEnv();
  try {
    const { projectId } = store.projects.createProject({ requestId: "p", title: "画面授权", principal: OWNER });
    const policy = store.plans.setModelPolicy({ projectId, requestId: "allow", policy: {
      provider: "custom", modelId: "vision", enabled: true, location: "cloud", stages: ["planning", "qa"],
      note: "保留", maxFrames: "8", framePreviewDestination: "https://model.example",
    } }, OWNER);
    const { framePreviewDestination: _, ...revoked } = policy;
    store.plans.setModelPolicy({ projectId, requestId: "revoke", expectedPolicy: policy, policy: revoked }, OWNER);
    expect(() => store.plans.setModelPolicy({
      projectId, requestId: "stale", expectedPolicy: policy, policy: { ...policy, maxFrames: "4" },
    }, OWNER)).toThrow(/授权已变化/);
    expect(store.plans.listModelPolicies(projectId, OWNER)).toEqual([revoked]);
  } finally { store.close(); }
});

it("restores request context and answers, and links equal-hash plans through their actual approvals", async () => {
  const { root, store } = await createTempEnv();
  const project = store.projects.createProject({ requestId: "request-history", title: "请求隔离", principal: OWNER });
  const asset = makeAsset("request-video", Buffer.from("request-fixture"));
  store.projects.addAsset(project.projectId, asset, "asset", OWNER);
  const snapshot = store.projects.getProjectSnapshot(project.projectId, OWNER);
  const model = { provider: "local", id: "fixture" };
  store.plans.setModelPolicy({ projectId: project.projectId, requestId: "model", policy: { provider: model.provider, modelId: model.id, location: "local", enabled: true, stages: ["planning"] } }, OWNER);
  const scope = { assetId: asset.assetId, expectedRevision: snapshot.revision, sourceRange: { start: { num: "0", den: "1" }, duration: { num: "2", den: "1" } } };
  const first = store.jobs.reservePlanningRun(project.projectId, "first-request", "保留前两秒", OWNER, model, scope).receipt;
  const second = store.jobs.reservePlanningRun(project.projectId, "second-request", "再次提出相同方案", OWNER, model, scope).receipt;
  const draft = makeDraft(project.projectId, snapshot.revision, snapshot.baseAssetManifestHash, asset);
  const submit = (runId: string, requestId: string) => store.plans.createPlan({ requestId, runId, toolCallId: requestId, draft, principal: OWNER });
  const plan1 = submit(first.runId, "plan1");
  const plan2 = submit(second.runId, "plan2");
  expect(plan1.plan.planHash).toBe(plan2.plan.planHash);
  expect(plan1.approval.approvalId).not.toBe(plan2.approval.approvalId);
  expect(submit(second.runId, "plan2").approval.approvalId).toBe(plan2.approval.approvalId);
  const grant2 = store.plans.decideApproval({ requestId: "approve2", approvalId: plan2.approval.approvalId, expectedRevision: snapshot.revision, decision: "approve" }, OWNER).grant!;
  const job = store.jobs.createJob({ requestId: "render2", projectId: project.projectId, approvalId: plan2.approval.approvalId, expectedRevision: snapshot.revision, grantId: grant2.grantId, principal: OWNER }).job;
  expect(job.runId).toBe(second.runId);
  expect(job.planId).toBe(plan2.plan.planId);
  const grant1 = store.plans.decideApproval({ requestId: "approve1", approvalId: plan1.approval.approvalId, expectedRevision: snapshot.revision, decision: "approve" }, OWNER).grant!;
  const shared = store.jobs.createJob({ requestId: "render1", projectId: project.projectId, approvalId: plan1.approval.approvalId, expectedRevision: snapshot.revision, grantId: grant1.grantId, principal: OWNER });
  expect(shared.deduplicated).toBe(true);
  expect(shared.job.requestRunIds).toEqual([second.runId, first.runId]);
  store.jobs.recordExternalEvent(project.projectId, "agent.message", { runId: first.runId, text: "我先查看素材。" }, OWNER);
  store.jobs.recordExternalEvent(project.projectId, "run.instruction", { runId: first.runId, kind: "steer", text: "保持原声" }, OWNER);
  store.jobs.recordExternalEvent(project.projectId, "agent.message", { runId: first.runId, text: "我会保留这段音轨。" }, OWNER);
  store.jobs.recordSettledPlanningTurn(project.projectId, OWNER, "fixture", "保留前两秒", { ...first, sessionId: first.sessionId, detail: "已收到请求，请检查方案。" });
  store.jobs.recordExternalEvent(project.projectId, "agent.message", { runId: "legacy-run", text: "旧版已保存的进展" }, OWNER);
  store.jobs.recordExternalEvent(project.projectId, "run.settled", { runId: "legacy-run", detail: "这是旧版保存的答复" }, OWNER);
  store.close();
  const reopened = await AveStore.create(root);
  try {
    const restored = reopened.projects.getProjectSnapshot(project.projectId, OWNER);
    const request = restored.planningRuns!.find(run => run.runId === first.runId)!;
    expect(request.prompt).toBe("保留前两秒");
    expect(request.scope).toEqual(scope);
    expect(request.model).toEqual(model);
    expect(request.detail).toBe("已收到请求，请检查方案。");
    expect(request.state).toBe("settled");
    expect(request.instructions).toEqual([{ kind: "steer", text: "保持原声", seq: expect.stringMatching(/^\d+$/) }]);
    expect(request.commentary?.map(message => message.text)).toEqual(["我先查看素材。", "我会保留这段音轨。"]);
    const [before, after] = request.commentary!;
    const instructionSeq = BigInt(request.instructions![0]!.seq!);
    expect(BigInt(before!.seq)).toBeLessThan(instructionSeq);
    expect(BigInt(after!.seq)).toBeGreaterThan(instructionSeq);
    expect(restored.planningRuns!.find(run => run.runId === second.runId)?.commentary).toBeUndefined();
    expect(restored.planningRuns!.find(run => run.runId === "legacy-run")?.prompt).toBeUndefined();
    expect(restored.planningRuns!.find(run => run.runId === "legacy-run")?.commentary?.[0]?.text).toBe("旧版已保存的进展");
    expect(reopened.projects.getProjectSnapshot(reopened.projects.createProject({ requestId: "other-request", title: "其他项目", principal: OWNER }).projectId, OWNER).planningRuns).toEqual([]);
  } finally { reopened.close(); }
});

async function createTempEnv() {
  const root = await mkdtemp(path.join(os.tmpdir(), "ave-sqlite-test-"));
  tempDirs.push(root);
  const store = await AveStore.create(root);
  const cas = new ContentAddressedStore(path.join(root, "cas"));
  await cas.initialize();
  store.bindCas(cas);
  return { root, store, cas };
}

function makeAsset(assetId: string, bytes: Buffer): SourceAsset {
  const hash = sha256Bytes(bytes);
  const metaHash = sha256Bytes(Buffer.from(assetId));
  return {
    assetId,
    original: { sha256: hash, bytes: String(bytes.length), mediaType: "video/mp4" },
    displayName: `${assetId}.mp4`,
    streams: [
      {
        streamUid: "stream:0",
        streamIndex: 0,
        kind: "video",
        codec: "h264",
        timeBase: { num: "1", den: "25" },
        averageRate: { num: "25", den: "1" },
        width: 320,
        height: 180,
        disposition: {},
      },
    ],
    presentationIndex: { sha256: metaHash, bytes: "64", mediaType: "application/json" },
    probe: { sha256: metaHash, bytes: "64", mediaType: "application/json" },
    sourceNeverWritable: true,
  };
}

function makeDraft(projectId: string, revision: string, assetManifestHash: string, asset: SourceAsset): EditPlanDraftV1 {
  return {
    schemaVersion: "video.edit-plan/v1",
    projectId,
    baseTimelineRevision: revision,
    baseAssetManifestHash: assetManifestHash,
    preferredDeterministicBackendId: "ffmpeg",
    intent: "Trim 2 seconds",
    trimOperations: [
      {
        opId: "op-1",
        order: "1",
        trackId: "v1",
        clipId: "clip-1",
        source: {
          assetId: asset.assetId,
          assetContentHash: asset.original.sha256,
          streamUid: "stream:0",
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
}

afterEach(async () => {
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("@ave/sqlite 5-repository coordinator", () => {
  it("enforces AVE_HOME isolation from legacy Paseo directories", () => {
    expect(() => resolveAveHome("/home/user/.paseo/video-editor")).toThrow(/isolated/i);
    expect(() => resolveAveHome("/tmp/ave-home-ok")).not.toThrow();
  });

  it("handles idempotency, conflict, get_mutation_result, approval grants, jobs, events & outbox", async () => {
    const { store, cas } = await createTempEnv();
    try {
      const p1 = store.projects.createProject({ requestId: "req-proj-1", title: "Demo", principal: OWNER });
      const p1Replay = store.projects.createProject({ requestId: "req-proj-1", title: "Demo", principal: OWNER });
      expect(p1Replay.projectId).toBe(p1.projectId);
      expect(() =>
        store.projects.createProject({ requestId: "req-proj-1", title: "Other", principal: OWNER }),
      ).toThrow(/different content/i);

      // Chunked upload -> CAS commit -> finishUpload -> asset added & revision incremented
      const mediaBytes = Buffer.from("synthetic-mp4-bytes");
      const mediaHash = sha256Bytes(mediaBytes);
      const up = store.projects.createUpload({
        projectId: p1.projectId,
        displayName: "clip.mp4",
        expectedSize: String(mediaBytes.length),
        expectedSha256: mediaHash,
        mediaType: "video/mp4",
        principal: OWNER,
        requestId: "req-up-1",
      });
      await cas.writeUploadChunk(up.uploadId, 0n, mediaBytes);
      store.projects.confirmChunk({
        uploadId: up.uploadId,
        offset: "0",
        nextOffset: String(mediaBytes.length),
        digest: mediaHash,
      });
      await cas.commitUpload(up.uploadId, mediaHash, String(mediaBytes.length), "video/mp4");
      const asset = makeAsset("asset-1", mediaBytes);
      store.projects.finishUpload(up.uploadId, asset, "req-commit-1", OWNER);

      const snap = store.projects.getProjectSnapshot(p1.projectId, OWNER);
      expect(snap.revision).toBe("1");
      expect(snap.assets).toHaveLength(1);

      // Reconcile mutation result
      const mut = store.plans.getMutationResult(p1.projectId, "req-commit-1", OWNER);
      expect(mut).not.toBeNull();
      expect((mut!.response as SourceAsset).assetId).toBe("asset-1");

      // Create plan -> approve -> create job -> verify single-use grant consumption
      const draft = makeDraft(p1.projectId, snap.revision, snap.baseAssetManifestHash, asset);
      const { plan, approval } = store.plans.createPlan({
        requestId: "req-plan-1",
        runId: "run-1",
        toolCallId: "tc-1",
        draft,
        principal: OWNER,
      });
      expect(plan.planHash).toHaveLength(64);
      expect(approval.status).toBe("pending");

      // Stale expectedRevision fails with REVISION_CONFLICT
      expect(() =>
        store.plans.decideApproval(
          { requestId: "req-dec-bad", approvalId: approval.approvalId, expectedRevision: "0", decision: "approve" },
          OWNER,
        ),
      ).toThrow(/older timeline revision/i);

      const decided = store.plans.decideApproval(
        { requestId: "req-dec-1", approvalId: approval.approvalId, expectedRevision: "1", decision: "approve" },
        OWNER,
      );
      expect(decided.grant).toBeDefined();

      const jobRes = store.jobs.createJob({
        requestId: "req-job-1",
        projectId: p1.projectId,
        approvalId: approval.approvalId,
        grantId: decided.grant!.grantId,
        expectedRevision: "1",
        principal: OWNER,
      });
      expect(jobRes.deduplicated).toBe(false);
      expect(jobRes.job.state).toBe("rendering_preview");

      // Second createJob with same consumed grant (different requestId) is rejected
      expect(() =>
        store.jobs.createJob({
          requestId: "req-job-2",
          projectId: p1.projectId,
          approvalId: approval.approvalId,
          grantId: decided.grant!.grantId,
          expectedRevision: "1",
          principal: OWNER,
        }),
      ).toThrow(/already been consumed/i);

      // Events + Outbox sync & ack
      const ev = store.jobs.getEvents(p1.projectId, "0", OWNER);
      expect(ev.events.length).toBeGreaterThanOrEqual(4);
      const outbox = store.jobs.getOutboxPending(p1.projectId);
      expect(outbox.length).toBe(ev.events.length);
      expect(store.jobs.ackOutbox(outbox.map((e) => e.eventId))).toBe(outbox.length);
      expect(store.jobs.getOutboxPending(p1.projectId)).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it("recovers active jobs and planning runs on store reopen and invalidates revoked approvals", async () => {
    const { root, store } = await createTempEnv();
    const p = store.projects.createProject({ requestId: "p-rec", title: "Recover", principal: OWNER });
    const bytes = Buffer.from("video-a");
    const asset = makeAsset("a1", bytes);
    store.projects.addAsset(p.projectId, asset, "add-a1", OWNER);
    const snap = store.projects.getProjectSnapshot(p.projectId, OWNER);

    const { approval } = store.plans.createPlan({
      requestId: "pl-rec",
      runId: "run-rec",
      toolCallId: "tc-rec",
      draft: makeDraft(p.projectId, snap.revision, snap.baseAssetManifestHash, asset),
      principal: OWNER,
    });
    const { grant } = store.plans.decideApproval(
      { requestId: "dec-rec", approvalId: approval.approvalId, expectedRevision: "1", decision: "approve" },
      OWNER,
    );
    const { job } = store.jobs.createJob({
      requestId: "job-rec",
      projectId: p.projectId,
      approvalId: approval.approvalId,
      grantId: grant!.grantId,
      expectedRevision: "1",
      principal: OWNER,
    });
    const { receipt } = store.jobs.reservePlanningRun(p.projectId, "run-req", "trim clip", OWNER);

    // Also create & revoke a second approval to verify revoke blocks createJob
    const { approval: app2 } = store.plans.createPlan({
      requestId: "pl-rec-2",
      runId: "run-rec",
      toolCallId: "tc-rec-2",
      draft: makeDraft(p.projectId, snap.revision, snap.baseAssetManifestHash, asset),
      principal: OWNER,
    });
    const dec2 = store.plans.decideApproval(
      { requestId: "dec-rec-2", approvalId: app2.approvalId, expectedRevision: "1", decision: "approve" },
      OWNER,
    );
    store.plans.revokeApproval({ requestId: "rev-2", projectId: p.projectId, approvalId: app2.approvalId }, OWNER);
    expect(() =>
      store.jobs.createJob({
        requestId: "job-rev",
        projectId: p.projectId,
        approvalId: app2.approvalId,
        grantId: dec2.grant!.grantId,
        expectedRevision: "1",
        principal: OWNER,
      }),
    ).toThrow(/revoked/i);

    const queued = store.jobs.createAnalysisJob({
      projectId: p.projectId, requestId: "queued-analysis", assetId: asset.assetId, principal: OWNER,
    }).job;
    expect(store.jobs.claimJob(job)).toBe(true);
    expect(store.jobs.claimJob(job)).toBe(false);
    store.close();

    // Simulate daemon restart by reopening AveStore on same root
    const reopened = await AveStore.create(root);
    try {
      const recoveredJob = reopened.jobs.getJob(p.projectId, job.jobId, OWNER);
      expect(recoveredJob.state).toBe("failed");
      expect(recoveredJob.error?.code).toBe("NEEDS_RECONCILIATION");

      expect(reopened.jobs.queuedJobs().map(job => job.jobId)).toEqual([queued.jobId]);
      expect(reopened.jobs.claimJob(queued)).toBe(true);

      const interrupted = reopened.jobs.reconcileInterruptedPlanningRuns(OWNER);
      expect(interrupted).toContain(receipt.runId);
      expect(reopened.jobs.planningRunStatus(p.projectId, receipt.runId, OWNER).state).toBe("interrupted");
    } finally {
      reopened.close();
    }
  });

  it("enforces ObjectEdit 6-state FSM, invalidation on asset change, and SQLite device grants", async () => {
    const { root, store, cas } = await createTempEnv();
    const p = store.projects.createProject({ requestId: "oe-proj", title: "Obj", principal: OWNER });
    const a1 = makeAsset("a1", Buffer.from("clip-1"));
    store.projects.addAsset(p.projectId, a1, "oe-add-1", OWNER);
    const snap = store.projects.getProjectSnapshot(p.projectId, OWNER);

    // SQLite device invitation -> redeem -> authenticate -> persist across reopen -> revoke
    const inv = store.devices.createInvitation({ role: "operator", projectIds: [p.projectId] });
    const redeemed = store.devices.redeemInvitation(inv.invitationId, inv.token);
    expect(redeemed.principal.role).toBe("operator");
    const authed = store.devices.authenticate(redeemed.deviceId, redeemed.credential);
    expect(authed.principalId).toBe(redeemed.deviceId);
    // One-time invitation cannot be redeemed twice
    expect(() => store.devices.redeemInvitation(inv.invitationId, inv.token)).toThrow();

    const candidate: ObjectCandidate = {
      objectId: "obj-1",
      trackId: "track-1",
      role: "protagonist",
      confidence: 0.95,
      evidenceFrames: ["0", "5"],
      box: { x: 0.1, y: 0.1, width: 0.4, height: 0.5 },
      risk: { areaRatio: 0.2, occlusion: 0.05, motion: 0.1, overlapProtected: false },
    };

    // Happy path: analyzing -> awaiting_target_selection -> awaiting_mask_review -> awaiting_generation_review -> completed
    let wf = store.objectEdits.openObjectEdit({
      requestId: "oe-1",
      projectId: p.projectId,
      assetId: "a1",
      expectedRevision: snap.revision,
      sourceRange: { start: { num: "0", den: "1" }, duration: { num: "1", den: "1" } },
      actor: authed,
    });
    expect(wf.state).toBe("analyzing");

    wf = store.objectEdits.recordObjectCandidates({
      requestId: "oe-2",
      projectId: p.projectId,
      workflowId: wf.workflowId,
      expectedWorkflowRevision: wf.workflowRevision,
      candidates: [candidate],
      actor: OWNER,
    });
    expect(wf.state).toBe("awaiting_target_selection");

    wf = store.objectEdits.decideObjectTarget({
      requestId: "oe-3",
      projectId: p.projectId,
      workflowId: wf.workflowId,
      expectedWorkflowRevision: wf.workflowRevision,
      decisions: [{ objectId: "obj-1", decision: "remove" }],
      actor: authed,
    });
    expect(wf.state).toBe("awaiting_mask_review");

    // Generation guard blocks before mask review approval
    expect(() => store.objectEdits.objectEditGenerationGuard(p.projectId, wf.workflowId)).toThrow();

    // Only an anchor committed by this workflow's worker can advance the state.
    expect(() => store.objectEdits.reviewObjectMask({ requestId: "oe-forged", projectId: p.projectId,
      workflowId: wf.workflowId, expectedWorkflowRevision: wf.workflowRevision, maskRevisionId: "invented", approved: true, actor: authed }))
      .toThrow(/matching generated mask/);
    const width = a1.streams[0]!.width!, height = a1.streams[0]!.height!;
    const raster = new Uint8Array(width * height);
    raster[0] = 255;
    const label = await cas.writeBytes(raster, "application/octet-stream");
    const image = await cas.writeBytes(Uint8Array.of(0xff, 0xd8, 0xff), "image/jpeg");
    for (const approved of [false, true]) {
      const job = store.jobs.getJob(p.projectId, wf.workerJobId!, OWNER);
      const anchor = { projectId: p.projectId, assetId: a1.assetId, streamUid: a1.streams[0]!.streamUid,
        sourcePresentationIndexHash: a1.presentationIndex.sha256, frame: 0, points: [{ x: 0, y: 0, foreground: true }] };
      store.objectEdits.finishWorker(job, OWNER, {
        request: { anchor, requestId: "save-" + job.jobId, expectedRevision: snap.revision,
          expectedLabelSha256: label.sha256, expectedPreviewSha256: image.sha256 },
        sourceFrames: { streamUid: anchor.streamUid, firstFrame: 0, frameCount: 9 },
        header: { ...anchor, sourceSha256: a1.original.sha256, pts: "0", timeBase: a1.streams[0]!.timeBase,
          frameCount: 9, width, height, previewWidth: width, previewHeight: height,
          previewSha256: image.sha256, mask: { engine: "sam2.1-tiny", weightsSha256: "7".repeat(64), labelSha256: label.sha256, foregroundPixels: 1 } },
        label, image,
      });
      wf = store.objectEdits.getObjectEdit(p.projectId, wf.workflowId, authed);
      wf = store.objectEdits.reviewObjectMask({ requestId: "review-" + job.jobId, projectId: p.projectId,
        workflowId: wf.workflowId, expectedWorkflowRevision: wf.workflowRevision, maskRevisionId: wf.maskRevisionId!, approved, actor: authed });
      if (!approved) expect(wf.state).toBe("awaiting_mask_review");
    }
    expect(wf.state).toBe("awaiting_generation_review");
    expect(store.objectEdits.objectEditGenerationGuard(p.projectId, wf.workflowId).workflowId).toBe(wf.workflowId);

    wf = store.objectEdits.recordObjectQa({
      requestId: "oe-5",
      projectId: p.projectId,
      workflowId: wf.workflowId,
      expectedWorkflowRevision: wf.workflowRevision,
      qa: { frames: "9", residualRatio: 0.01, completeRatio: 0.99, flickerRatio: 0.01 },
      actor: OWNER,
    });
    expect(wf.state).toBe("completed");

    // Second workflow: timeline/asset revision advance invalidates pending target decision
    let wf2 = store.objectEdits.openObjectEdit({
      requestId: "oe-stale-1",
      projectId: p.projectId,
      assetId: "a1",
      expectedRevision: snap.revision,
      sourceRange: { start: { num: "0", den: "1" }, duration: { num: "1", den: "1" } },
      actor: authed,
    });
    wf2 = store.objectEdits.recordObjectCandidates({
      requestId: "oe-stale-2",
      projectId: p.projectId,
      workflowId: wf2.workflowId,
      expectedWorkflowRevision: wf2.workflowRevision,
      candidates: [candidate],
      actor: OWNER,
    });
    // Add another asset (advances project revision)
    store.projects.addAsset(p.projectId, makeAsset("a2", Buffer.from("clip-2")), "oe-add-2", OWNER);
    expect(() =>
      store.objectEdits.decideObjectTarget({
        requestId: "oe-stale-3",
        projectId: p.projectId,
        workflowId: wf2.workflowId,
        expectedWorkflowRevision: wf2.workflowRevision,
        decisions: [{ objectId: "obj-1", decision: "remove" }],
        actor: authed,
      }),
    ).toThrow(/stale/i);

    store.close();

    // Device stays valid after reopen until revoked
    const reopened = await AveStore.create(root);
    try {
      expect(reopened.devices.authenticate(redeemed.deviceId, redeemed.credential).role).toBe("operator");
      reopened.devices.revokeDevice(redeemed.deviceId);
      expect(() => reopened.devices.authenticate(redeemed.deviceId, redeemed.credential)).toThrow(/revoked/i);
    } finally {
      reopened.close();
    }
  });
});

describe("shared editing versions", () => {
  it("reconciles a lost receipt, isolates competing chats, and restores the active undo path after restart", async () => {
    const {root, store, cas} = await createTempEnv();
    const {projectId} = store.projects.createProject({requestId:"project", title:"剪辑", principal:OWNER});
    const chat = store.projects.createConversation({requestId:"a", projectId,title:"A"}, OWNER).conversationId;
    const other = store.projects.createConversation({requestId:"b", projectId,title:"B"}, OWNER).conversationId;
    const bytes = Buffer.from("test source");
    const blob = await cas.putBytes(bytes, "video/mp4");
    const media = makeAsset("asset", bytes);
    media.probe = await cas.writeJson({format:{start_time:"0.000000",duration:"8.0"},streams:[{index:0, codec_type:"video",time_base:"1/25", start_pts:0,duration_ts:200}]});
    media.presentationIndex = await cas.writeJson({frames:[]});
    store.projects.recordConstantRateStream(media.presentationIndex.sha256, media.streams[0]!.streamUid);
    store.projects.addAsset(projectId, media, "import", OWNER);
    const snapshot = store.projects.getProjectSnapshot(projectId, OWNER);
    const draft = makeDraft(projectId, snapshot.revision, snapshot.baseAssetManifestHash, media);
    const firstClip = draft.trimOperations[0]!;
    draft.trimOperations.push({...structuredClone(firstClip), clipId:"clip-2", opId:"op-2", order:"2",
      recordRange:{start:{num:"2",den:"1"}, duration:firstClip.recordRange.duration}});
    const submit = (runId:string, baseVersion:number, conversationId:string, proposed:EditPlanDraftV1) => {
      const plan = store.plans.createPlan({requestId:"plan-"+runId, runId, toolCallId:"submit", draft:proposed, principal:OWNER}).plan;
      return store.projects.editing.acceptPlan({projectId, planId:plan.planId, runId, requestId:"accept-"+runId,
        conversationId, scope:{clipIds:[]}, baseVersion}, OWNER);
    };
    const editing = store.projects.editing;
    const first = submit("initial",0,chat,draft);
    expect(first.current).toMatchObject({version:1, parentVersion:0, source:{runId:"initial", conversationId:chat}});
    const save = {action:"edit" as const, projectId, requestId:"save", baseVersion:1,
      changes:[{kind:"protect" as const, clipId:"clip-1", mode:"position" as const}]};
    expect(editing.change(save, OWNER).current?.version).toBe(2);
    expect(editing.change(save, OWNER).current?.version).toBe(2);
    expect(()=>editing.change({...save,requestId:"old-save"}, OWNER)).toThrow(/v2/);
    expect(()=>editing.change({...save,baseVersion:2}, OWNER)).toThrow(/different content/);
    expect(()=>editing.change({...save,requestId:"viewer-save"}, {principalId:"reader",role:"viewer",projectIds:[projectId]})).toThrow(/operator/);
    expect(store.plans.getMutationResult(projectId,"save",OWNER)?.response).toMatchObject({current:{version:2}});
    expect(submit("late-first",0,other,draft).candidates[0]).toMatchObject({baseVersion:0, status:"stale"});
    const bad = structuredClone(draft);
    bad.trimOperations[0]!.sourceRange.start = {num:"1", den:"1"};
    expect(()=>submit("protected",2,chat,bad)).toThrow();
    const outside = {kind:"trim" as const,clipId:"clip-2",sourceRange:{start:{num:"40",den:"1"},duration:{num:"2",den:"1"}}};
    expect(()=>editing.change({...save,baseVersion:2,requestId:"past-end",changes:[outside]},OWNER)).toThrow(/源区间/);
    const adjusted = structuredClone(draft);
    adjusted.trimOperations[1]!.sourceRange.start = {num:"1",den:"1"};
    const a = submit("a-adjust",2,chat,adjusted).candidates[0]!;
    const b = submit("b-adjust",2,other,adjusted).candidates[0]!;
    expect(a.candidateId).not.toBe(b.candidateId);
    expect(editing.state(projectId, OWNER, other, b.candidateId).candidates.map(item=>item.runId)).toEqual(["late-first"]);
    expect(editing.state(projectId, OWNER, other, a.candidateId).candidates).toEqual([]);
    expect(editing.state(projectId, OWNER,chat).candidates.map(c=>c.candidateId)).toEqual([a.candidateId]);
    expect(editing.state(projectId, OWNER).current!.document.draft.trimOperations[1]!.sourceRange.start.num).toBe("0");
    const apply = {action:"apply" as const, projectId, conversationId:chat, baseVersion:2, candidateId:a.candidateId, requestId:"apply"};
    expect(()=>editing.change({...apply,requestId:"wrong",conversationId:other},OWNER)).toThrow(/聊天/);
    expect(editing.change(apply,OWNER).current!.version).toBe(3);
    expect(editing.change(apply,OWNER).current!.version).toBe(3);
    expect(editing.candidate(projectId,b.candidateId,OWNER).status).toBe("stale");
    expect(()=>editing.change({...apply, requestId:"race",baseVersion:3,candidateId:b.candidateId, conversationId:other},OWNER)).toThrow(/旧版本/);
    const undone = editing.change({action:"undo",projectId,requestId:"undo",baseVersion:3},OWNER);
    expect(undone).toMatchObject({canRedo:true,current:{version:4,kind:"undo",document:{
      protectedClips:[{clipId:"clip-1",mode:"position"}]}}});
    expect(undone.current!.document.draft.trimOperations[1]!.sourceRange.start.num).toBe("0");
    store.close();

    const reopened = await AveStore.create(root);
    reopened.bindCas(cas);
    try {
      const saved = reopened.projects.editing;
      expect(saved.state(projectId,OWNER)).toMatchObject({canRedo:true, current:{version:4}});
      expect(reopened.plans.getMutationResult(projectId,"apply",OWNER)?.response).toMatchObject({current:{version:3}});
      const redo = saved.change({action:"redo",projectId,baseVersion:4,requestId:"redo"},OWNER);
      expect(redo.current!.document.draft.trimOperations[1]!.sourceRange.start.num).toBe("1");
      saved.change({action:"undo",projectId,baseVersion:5,requestId:"undo-2"},OWNER);
      const restored = saved.change({action:"restore",projectId,baseVersion:6,version:1,requestId:"restore"},OWNER);
      expect(restored).toMatchObject({canRedo:false, current:{version:7, parentVersion:6, kind:"restore",source:{restoredVersion:1}}});
      const history = saved.history(projectId, OWNER, undefined, 2);
      expect(history.versions.map(v=>v.version)).toEqual([7,6]);
      expect(saved.history(projectId, OWNER, history.nextBeforeVersion,2).versions.map(v=>v.version)).toEqual([5,4]);
      expect(saved.candidate(projectId,a.candidateId,OWNER).status).toBe("applied");
      expect(saved.change({action:"discard",candidateId:b.candidateId,conversationId:other,
        projectId,baseVersion:2,requestId:"discard"},OWNER).current?.version).toBe(7);
      expect(saved.candidate(projectId,b.candidateId,OWNER).status).toBe("discarded");

      const peer = await AveStore.create(root);
      try {
        peer.bindCas(cas);
        peer.projects.editing.change({...save,requestId:"peer-save",baseVersion:7},OWNER);
        expect(()=>saved.change({action:"restore",projectId,version:1,baseVersion:7,requestId:"restore-race"},OWNER)).toThrow(/v8/);
        expect(saved.state(projectId,OWNER).current).toMatchObject({version:8,kind:"manual",document:{protectedClips:[{clipId:"clip-1",mode:"position"}]}});
      } finally {peer.close();}
      await rm(cas.pathFor(blob));
      expect(()=>saved.change({action:"restore",projectId,baseVersion:8,version:2,requestId:"missing"},OWNER)).toThrow(/素材/);
      expect(saved.state(projectId,OWNER).current?.version).toBe(8);
      expect(reopened.plans.getMutationResult(projectId,"missing",OWNER)).toBeNull();
      expect(reopened.projects.getProjectSnapshot(projectId,OWNER).revision).toBe(snapshot.revision);
    } finally {reopened.close();}
  });
});

it("keeps explicit plan and manual provenance even when two chats reuse a run label", async () => {
  const {store,cas} = await createTempEnv();
  try {
    const open = async (tag: string) => {
      const {projectId} = store.projects.createProject({requestId:tag,title:tag,principal:OWNER});
      const a = store.projects.createConversation({projectId,requestId:"a",title:"A"},OWNER).conversationId;
      const b = store.projects.createConversation({projectId,requestId:"b",title:"B"},OWNER).conversationId;
      const bytes = Buffer.from(tag);
      const asset = makeAsset(tag,bytes);
      await cas.putBytes(bytes,"video/mp4");
      asset.probe = await cas.writeJson({format:{start_time:"0.000000",duration:"4.0"},streams:[{index:0,codec_type:"video",time_base:"1/25",start_pts:0,duration_ts:100}]});
      asset.presentationIndex = await cas.writeJson({frames:[]});
      store.projects.addAsset(projectId,asset,"asset",OWNER);
      const snapshot = store.projects.getProjectSnapshot(projectId,OWNER);
      return {projectId,a,b,draft:makeDraft(projectId,snapshot.revision,snapshot.baseAssetManifestHash,asset)};
    };
    const {projectId,a,b,draft} = await open("provenance");
    const legacy = store.plans.createPlan({draft,principal:OWNER,runId:"reused",toolCallId:"old",requestId:"old"}).plan;
    const source = (chat:string,request:string) => ({draft,principal:OWNER,runId:"reused",toolCallId:request,requestId:request,conversationId:chat});
    store.plans.createPlan(source(a,"first"));
    const precise = store.plans.createPlan(source(b,"second")).plan;
    expect(()=>store.plans.createPlan(source(a,"second"))).toThrow(/其他聊天/);
    for (const conversationId of [a,b]) store.jobs.recordExternalEvent(projectId,"run.settled",{runId:"reused",conversationId,kind:"manual"},OWNER);
    const init = {action:"initialize" as const,projectId,requestId:"recover",baseVersion:0};
    expect(()=>store.projects.editing.change({...init,planId:legacy.planId},OWNER)).toThrow(/无法确认/);
    expect(()=>store.projects.editing.change({...init,planId:precise.planId,conversationId:a},OWNER)).toThrow(/其他聊天/);
    const initial = store.projects.editing.change({...init,planId:precise.planId,conversationId:b},OWNER);
    expect(initial.current?.source).toEqual({planId:precise.planId,runId:"reused",conversationId:b});
    const manual = await open("hand");
    const result = store.projects.editing.change({...init,projectId:manual.projectId,document:{
      schemaVersion:"ave.editing/v1",sequenceId:"manual",draft:manual.draft,manualClipIds:[],lockedTrackIds:[],protectedClips:[],splitSources:[],
    }},OWNER);
    expect(result.current?.document.manualClipIds).toEqual(["clip-1"]);
    const proposed = structuredClone(manual.draft);
    proposed.trimOperations[0]!.sourceRange.start={num:"1",den:"1"};
    const nextPlan = store.plans.createPlan({draft:proposed,principal:OWNER,runId:"next",toolCallId:"next",requestId:"next",conversationId:manual.a}).plan;
    const candidate = store.projects.editing.acceptPlan({projectId:manual.projectId,requestId:"candidate",baseVersion:1,planId:nextPlan.planId,runId:"next",conversationId:manual.a,scope:{clipIds:[]}},OWNER).candidates[0]!;
    expect(candidate.differences[0]?.manual).toBe(true);
  } finally { store.close(); }
});

it("rolls back nested transaction writes via SAVEPOINT, flags snapshotRequired past 500 events, and preserves analysis error details", async () => {
  const { store } = await createTempEnv();
  try {
    const p = store.projects.createProject({ requestId: "sp-proj", title: "Savepoint Test", principal: OWNER });

    // 1) Nested transaction SAVEPOINT rollback isolation
    store.coordinator.runInTransaction(() => {
      store.coordinator.emit(p.projectId, "outer.before", { ok: true });
      expect(() =>
        store.coordinator.runInTransaction(() => {
          store.coordinator.emit(p.projectId, "inner.rolled_back", { ok: false });
          throw new Error("inner boom");
        }),
      ).toThrow("inner boom");
      store.coordinator.emit(p.projectId, "outer.after", { ok: true });
    });
    const afterNested = store.jobs.getEvents(p.projectId, "0", OWNER);
    const types = afterNested.events.map((e) => e.type);
    expect(types).toContain("outer.before");
    expect(types).toContain("outer.after");
    expect(types).not.toContain("inner.rolled_back");

    // 2) analysisSummary preserves stored ErrorDetail instead of collapsing to INTERNAL
    const asset = makeAsset("a-err", Buffer.from("video-err"));
    store.projects.addAsset(p.projectId, asset, "add-a-err", OWNER);
    const { job } = store.jobs.createAnalysisJob({
      projectId: p.projectId,
      requestId: "an-err-1",
      assetId: asset.assetId,
      principal: OWNER,
    });
    store.jobs.updateJob(p.projectId, job.jobId, (current) => ({
      ...current,
      state: "failed",
      error: { code: "QA_FAILED", retryable: false, sanitizedDetail: "Probe stream corrupt" },
    }));
    const summary = store.jobs.analysisSummary(p.projectId, asset.assetId, OWNER);
    expect(summary.error).toEqual({
      code: "QA_FAILED",
      retryable: false,
      sanitizedDetail: "Probe stream corrupt",
    });

    // 3) getEvents sets snapshotRequired=true when >500 events exist after afterSeq
    store.coordinator.runInTransaction(() => {
      for (let i = 0; i < 505; i += 1) {
        store.coordinator.emit(p.projectId, "bulk.tick", { i });
      }
    });
    const page1 = store.jobs.getEvents(p.projectId, "0", OWNER);
    expect(page1.events).toHaveLength(500);
    expect(page1.snapshotRequired).toBe(true);
    const page2 = store.jobs.getEvents(p.projectId, page1.events[page1.events.length - 1]!.seq, OWNER);
    expect(page2.events.length).toBeGreaterThan(0);
    expect(page2.snapshotRequired).toBe(false);
  } finally {
    store.close();
  }
});

it("uses composite SQLite indexes on hot query paths and reuses cached prepared statements", async () => {
  const { store } = await createTempEnv();
  try {
    const s1 = store.coordinator.prepareCached("SELECT value FROM metadata WHERE key = ?");
    const s2 = store.coordinator.prepareCached("SELECT value FROM metadata WHERE key = ?");
    expect(s1).toBe(s2);

    const explain = (sql: string) =>
      (store.coordinator.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail?: string }>)
        .map((r) => r.detail ?? JSON.stringify(r))
        .join(" | ");

    expect(
      explain("SELECT MAX(CAST(seq AS INTEGER)) FROM events WHERE project_id = 'p1'"),
    ).toMatch(/idx_events_project_seq_int/);
    expect(
      explain(
        "SELECT document FROM events WHERE project_id = 'p1' AND CAST(seq AS INTEGER) > 0 ORDER BY CAST(seq AS INTEGER) ASC LIMIT 500",
      ),
    ).toMatch(/idx_events_project_seq_int/);
    expect(explain("SELECT document FROM assets WHERE project_id = 'p1'")).toMatch(/idx_assets_project/);
    expect(explain("SELECT document FROM plans WHERE project_id = 'p1' AND plan_hash = 'h1'")).toMatch(
      /idx_plans_project_hash/,
    );
    expect(explain("SELECT request FROM approvals WHERE project_id = 'p1'")).toMatch(
      /idx_approvals_project_hash/,
    );
    expect(explain("SELECT document FROM jobs WHERE project_id = 'p1'")).toMatch(/idx_jobs_project/);
    expect(explain("SELECT document FROM artifacts WHERE job_id = 'j1'")).toMatch(/idx_artifacts_job/);
  } finally {
    store.close();
  }
});
