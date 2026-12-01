import { describe, expect, it } from "vitest";
import { AcceptedEditPlanSchema, SourceAssetSchema } from "@ave/contracts";
import { buildSingleTrimDraft } from "../src/workbench-state.js";
import {
  describeEditPlan,
  jobProgress,
  canPreviewJob,
  jobAwaitsUser,
} from "../src/review-model.js";

const hash = "a".repeat(64);
const asset = SourceAssetSchema.parse({
  assetId: "asset",
  displayName: "example.mp4",
  original: { sha256: hash, bytes: "100", mediaType: "video/mp4" },
  streams: [
    {
      streamUid: "stream:0",
      streamIndex: 0,
      kind: "video",
      codec: "h264",
      timeBase: { num: "1", den: "25" },
      disposition: {},
    },
  ],
  presentationIndex: {
    sha256: hash,
    bytes: "10",
    mediaType: "application/json",
  },
  probe: { sha256: hash, bytes: "10", mediaType: "application/json" },
  sourceNeverWritable: true,
});

describe("human-readable plan review", () => {
  it("does not count an already-reviewed preview as a new user task", () => {
    const job = { jobId: "preview", kind: "preview", state: "awaiting_review" } as never;
    expect(jobAwaitsUser(job, [])).toBe(true);
    expect(jobAwaitsUser(job, [{ subjectId: "preview", purpose: "final", status: "pending" }] as never)).toBe(true);
    expect(jobAwaitsUser(job, [{ subjectId: "preview", purpose: "final", status: "approved" }] as never)).toBe(false);
    expect(jobAwaitsUser(job, [{ subjectId: "preview", purpose: "final", status: "rejected" }] as never)).toBe(false);
    expect(jobAwaitsUser(job, [{ subjectId: "another-preview", purpose: "final", status: "approved" }] as never)).toBe(true);
  });
  it("reads the actual plan range and audio operations without claiming execution", () => {
    const draft = buildSingleTrimDraft(
      {
        projectId: "project",
        revision: "2",
        baseAssetManifestHash: hash,
      } as never,
      asset,
      { start: { num: "5", den: "1" }, duration: { num: "10", den: "1" } },
      "用户要求",
    );
    const plan = AcceptedEditPlanSchema.parse({
      ...draft,
      deterministicBackendId: "ffmpeg",
      planId: "plan",
      revision: "2",
      runId: "run",
      idempotencyKey: "key",
      planHash: hash,
      status: "proposed",
    });
    const rows = describeEditPlan(plan, [asset]);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.detail).toContain("00:00:05:00 — 00:00:15:00");
    expect(rows[0]!.detail).toContain("example.mp4");
    expect(JSON.stringify(rows)).not.toContain("已完成");
  });
  it("shows progress only when a finite positive total was reported", () => {
    expect(
      jobProgress({ progress: { completedUnits: "3" } } as never),
    ).toBeNull();
    expect(
      jobProgress({
        progress: { completedUnits: "3", totalUnits: "0" },
      } as never),
    ).toBeNull();
    expect(
      jobProgress({
        progress: { completedUnits: "3", totalUnits: "8" },
      } as never),
    ).toBe(38);
    expect(
      jobProgress({
        progress: { completedUnits: "10", totalUnits: "8" },
      } as never),
    ).toBe(100);
  });
  it("does not offer unreadable final candidates as playable media", () => {
    const job = {
      kind: "final",
      state: "awaiting_delivery_approval",
      artifacts: [{ kind: "candidate" }],
    } as never;
    expect(canPreviewJob(job)).toBe(false);
    expect(
      canPreviewJob({
        kind: "preview",
        state: "awaiting_review",
        artifacts: [{ kind: "candidate" }],
      } as never),
    ).toBe(true);
    expect(
      canPreviewJob({
        kind: "export",
        state: "completed",
        artifacts: [{ kind: "export" }],
      } as never),
    ).toBe(true);
    expect(
      canPreviewJob({
        kind: "export",
        state: "validating",
        artifacts: [{ kind: "export" }],
      } as never),
    ).toBe(false);
  });
});
