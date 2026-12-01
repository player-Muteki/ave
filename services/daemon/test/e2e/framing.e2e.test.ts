import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  downloadArtifactBytes,
  sha256HexBrowserSafe,
} from "@ave/client-sdk";
import type { EditPlanDraftV1, Rational } from "@ave/contracts";
import {
  generateGoldenMedia,
  waitForJobTerminal,
  probeFrames,
  lumaStat,
  importMedia,
  createHarness,
} from "./harness.js";

const harness = createHarness();

// Every test in this file owns its temp dirs and daemon; the harness reaps them here.
afterEach(async () => {
  await harness.cleanup();
});

describe("@ave/daemon R2 real FFmpeg E2E — framing", () => {
  it("crops one sequence clip to a portrait frame and pillarboxes only that clip", async () => {
    const { client, mediaDir } = await harness.openWorkbench("ave-frame-", "mediaDir");
    await generateGoldenMedia(mediaDir);
    const project = await client.createProject({ requestId: "frame-proj-1", title: "Framing" });
    const asset = await importMedia(client, project.projectId, path.join(mediaDir, "cfr_25fps_av.mp4"), "frame");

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
      return lumaStat(outPath, "YMAX", seconds, `crop=iw/3:ih:${x}:0`);
    };

    // First clip: untouched 16:9 footage reaches the left edge.
    expect(await thirdMax(1, "left")).toBeGreaterThan(100);
    // Second clip: the portrait crop leaves black bars on both sides and keeps
    // the picture in the middle third.
    expect(await thirdMax(2.6, "left")).toBeLessThan(30);
    expect(await thirdMax(2.6, "center")).toBeGreaterThan(100);
    expect(await thirdMax(2.6, "right")).toBeLessThan(30);

    // The transform is pixels only: the timeline is still 3.4 s of 25 fps video.
    const probed = await probeFrames(outPath, "width,height,avg_frame_rate,nb_read_frames");
    expect(probed.streams[0]!.width).toBe(640);
    expect(probed.streams[0]!.height).toBe(360);
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("85");
    expect(Number(probed.format.duration)).toBeCloseTo(3.4, 3);
    client.close();
  }, 120_000);

});
