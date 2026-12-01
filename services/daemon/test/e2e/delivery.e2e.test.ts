import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  downloadArtifactBytes,
  sha256HexBrowserSafe,
} from "@ave/client-sdk";
import type { EditPlanDraftV1 } from "@ave/contracts";
import {
  generateGoldenMedia,
  waitForJobTerminal,
  probeJson,
  probeFrames,
  meanLuma,
  lumaStat,
  decodeCheck,
  keyFrameTimes,
  keyFrameFlags,
  videoBitrateKbps,
  h264Level,
  pixelAspect,
  subtitleSrt,
  ffprobeJsonText,
  importMedia,
  importGolden,
  clipDraft,
  deliver,
  runToExport,
  createHarness,
} from "./harness.js";

const execFileAsync = promisify(execFile);

const harness = createHarness();

// Every test in this file owns its temp dirs and daemon; the harness reaps them here.
afterEach(async () => {
  await harness.cleanup();
});

describe("@ave/daemon R2 real FFmpeg E2E — delivery", () => {
  it("encodes the final render at the authored quality tier", async () => {
    const { client, mediaDir } = await harness.openWorkbench("ave-quality-", "mediaDir");
    await generateGoldenMedia(mediaDir);
    const project = await client.createProject({ requestId: "q-proj-1", title: "Quality" });
    const asset = await importMedia(client, project.projectId, path.join(mediaDir, "cfr_25fps_av.mp4"), "q");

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

  it("delivers the final render at the authored output frame", async () => {
    const { client, mediaDir } = await harness.openWorkbench("ave-outframe-", "mediaDir");
    await generateGoldenMedia(mediaDir);
    const project = await client.createProject({ requestId: "of-proj-1", title: "Output frame" });
    const asset = await importMedia(client, project.projectId, path.join(mediaDir, "cfr_25fps_av.mp4"), "of");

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

        const exportDone = await runToExport(client, project.projectId, draft, "of");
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
    const probed = await probeFrames(outPath, "width,height,avg_frame_rate,nb_read_frames");
    expect(probed.streams[0]!.width).toBe(640);
    expect(probed.streams[0]!.height).toBe(360);
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("50");
    expect(Number(probed.format.duration)).toBeCloseTo(2, 3);
    client.close();
  }, 120_000);

  it("fills the delivery frame when the plan asks for scaleToFill instead of letterboxing", async () => {
    const mediaDir = await harness.makeTempDir("ave-scaling-");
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

    const { client } = await harness.startWorkbench(mediaDir);
    const project = await client.createProject({ requestId: "sc-proj-1", title: "Output scaling" });
    const asset = await importMedia(client, project.projectId, portrait, "sc");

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
      return lumaStat(file, "YMAX", 0.4, "crop=iw/3:ih:0:0");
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

  it("delivers the cue list as its own caption file, timed on the delivered slice", async () => {
    const { client, mediaDir } = await harness.openWorkbench("ave-sidecar-");
    await generateGoldenMedia(mediaDir);
    const project = await client.createProject({ requestId: "sc-proj", title: "Sidecar" });
    const asset = await importMedia(client, project.projectId, path.join(mediaDir, "cfr_25fps_av.mp4"), "sc");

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

        const exportDone = await runToExport(client, project.projectId, draft, "sc");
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
    const probed = await probeJson(outPath);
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
        const audioDone = await runToExport(client, project.projectId, audioDraft, "sc-audio");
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
    const audioProbe = await probeJson(audioPath);
    // One AAC stream: the transcript is the file next to it, not a track inside it.
    expect(audioProbe.streams.map((stream) => stream.codec_type)).toEqual(["audio"]);
    client.close();
  }, 120_000);

  it("spaces the key frames of the delivery at the authored interval", async () => {
    const { client, mediaDir } = await harness.openWorkbench("ave-keyint-");
    await generateGoldenMedia(mediaDir);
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
    await decodeCheck(file);
    client.close();
  }, 180_000);

  it("leaves the encoder's own key frame spacing when no interval is asked for", async () => {
    const { client, mediaDir } = await harness.openWorkbench("ave-keyint-auto-");
    await generateGoldenMedia(mediaDir);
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
    const { mediaDir, client } = await harness.openWorkbench("ave-intra-");
    await generateGoldenMedia(mediaDir);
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
    const flags = await keyFrameFlags(file);
    expect(flags.split("\n").filter((line) => line.trim()).every((line) => line.trim().startsWith("1"))).toBe(
      true,
    );
    await decodeCheck(file);
    client.close();
  }, 180_000);

  it("declares the authored H.264 level and raises one the picture outgrows", async () => {
    const { mediaDir, client } = await harness.openWorkbench("ave-level-");
    await generateGoldenMedia(mediaDir);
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
      return { level: await h264Level(file), file };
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
      await decodeCheck(file);
    }
    client.close();
  }, 240_000);

  it("signals the authored pixel aspect without touching a pixel of the frame", async () => {
    const { client, mediaDir } = await harness.openWorkbench("ave-par-");
    await generateGoldenMedia(mediaDir);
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
      await ffprobeJsonText(
        file,
        ["stream=width,height,sample_aspect_ratio,display_aspect_ratio"],
        "v:0",
      ),
    ) as {
      streams: Array<{
        width: number;
        height: number;
        sample_aspect_ratio: string;
        display_aspect_ratio: string;
      }>;
    };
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
    const squareProbe = await pixelAspect(squareFile);
    expect(squareProbe.trim().replace(/,$/, "")).toBe("1:1");
    for (const rendered of [file, squareFile]) {
      await decodeCheck(rendered);
    }
    client.close();
  }, 240_000);

  it("caps the delivered picture at the authored bitrate", async () => {
    const { mediaDir, client } = await harness.openWorkbench("ave-bitrate-");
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
    const probed = await probeFrames(cappedFile, "nb_read_frames");
    expect(probed.streams[0]!.nb_read_frames).toBe("50");
    await decodeCheck(cappedFile);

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
    const mediaDir = await harness.makeTempDir("ave-deliverate-");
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

    const { client } = await harness.startWorkbench(mediaDir);
    const project = await client.createProject({ requestId: "dr-proj-1", title: "Delivery rate" });
    const asset = await importMedia(client, project.projectId, stripes, "dr");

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

    const probed = await probeFrames(outPath);
    // 2 s at 30 fps: 60 frames, and the program is still 2 s long.
    expect(probed.streams[0]!.avg_frame_rate).toBe("30/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("60");
    expect(Number(probed.format.duration)).toBeCloseTo(2, 2);

    /** Average luma of one frame: red ≈ 76, lime ≈ 150, blue ≈ 29. */
    const luma = async (seconds: number) => {
      return meanLuma(outPath, seconds);
    };
    // The cut is still at 1.0 s: re-timing the file must not slide the program.
    expect(await luma(0.9)).toBeLessThan(110);
    const afterCut = await luma(1.1);
    expect(afterCut).toBeGreaterThan(110);
    expect(afterCut).toBeLessThan(190);
    client.close();
  }, 120_000);

  it("delivers only the authored slice of the program, moving the captions with it", async () => {
    const mediaDir = await harness.makeTempDir("ave-range-");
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

    const { client } = await harness.startWorkbench(mediaDir);
    const project = await client.createProject({ requestId: "range-proj-1", title: "Range" });
    const asset = await importMedia(client, project.projectId, stripes, "range");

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
      return meanLuma(outPath, seconds);
    };
    // Lime at both ends: the red second was dropped in front of the slice and the
    // blue one after it, so this can only be the authored second.
    const head = await luma(0.1);
    expect(head).toBeGreaterThan(110);
    expect(head).toBeLessThan(190);
    const tail = await luma(0.9);
    expect(tail).toBeGreaterThan(110);
    expect(tail).toBeLessThan(190);

    const probe = await probeFrames(outPath);
    expect(probe.streams[0]!.nb_read_frames).toBe("25");
    expect(Number(probe.format.duration)).toBeCloseTo(1, 2);

    // The sidecar cue moved with the slice: program 1.2–1.8 s → file 0.2–0.8 s.
    const srt = await subtitleSrt(outPath);
    expect(srt).toContain("区间字幕");
    expect(srt).toContain("00:00:00,200 --> 00:00:00,800");
    await decodeCheck(outPath);
    client.close();
  }, 120_000);

});
