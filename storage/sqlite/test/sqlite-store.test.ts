import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ContentAddressedStore, sha256Bytes } from "@ave/cas";
import type { EditPlanDraftV1, EditorPrincipal, ObjectCandidate, SourceAsset } from "@ave/contracts";
import { AveStore, resolveAveHome } from "../src/index.js";

const OWNER: EditorPrincipal = { principalId: "owner", role: "owner", projectIds: null };
const tempDirs: string[] = [];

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
