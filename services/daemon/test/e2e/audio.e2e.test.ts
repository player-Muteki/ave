import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  AveClient,
  downloadArtifactBytes,
  sha256HexBrowserSafe,
} from "@ave/client-sdk";
import type { EditPlanDraftV1, Rational } from "@ave/contracts";
import { AveDaemon } from "../../src/index.js";
import {
  generateGoldenMedia,
  waitForJobTerminal,
  probeJson,
  probeFrames,
  probeStreamCounts,
  decodeCheck,
  ffprobeJsonText,
  importMedia,
  clipDraft,
  deliver,
  createHarness,
} from "./harness.js";

const execFileAsync = promisify(execFile);

const harness = createHarness();

// Every test in this file owns its temp dirs and daemon; the harness reaps them here.
afterEach(async () => {
  await harness.cleanup();
});

describe("@ave/daemon R2 real FFmpeg E2E — audio", () => {
  it("mutes one sequence clip's audio while the other segment keeps its level", async () => {
    const mediaDir = await harness.makeTempDir("ave-mute-media-");
    const aveHome = await harness.makeTempDir("ave-mute-home-");
    await generateGoldenMedia(mediaDir);

    const daemon = await AveDaemon.create({ aveHome });
    harness.daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    const project = await client.createProject({ requestId: "mute-proj-1", title: "Clip mute" });
    const asset = await importMedia(client, project.projectId, path.join(mediaDir, "cfr_25fps_av.mp4"), "mute");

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
    const probed = await probeFrames(outPath);
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("85");
    expect(Number(probed.format.duration)).toBeCloseTo(3.4, 3);
    client.close();
  }, 60_000);

  it("applies the A1 strip once to the mixed program: a −12 dB fader and a mute", async () => {
    const { client, mediaDir } = await harness.openWorkbench("ave-atrack-", "mediaDir");
    await generateGoldenMedia(mediaDir);
    const project = await client.createProject({ requestId: "atrack-proj-1", title: "Track audio" });
    const asset = await importMedia(client, project.projectId, path.join(mediaDir, "cfr_25fps_av.mp4"), "atrack");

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
    const probed = await probeFrames(mutedPath);
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("85");
    expect(Number(probed.format.duration)).toBeCloseTo(3.4, 3);
    client.close();
  }, 120_000);

  it("delivers an audio-only file end to end, with a video proxy still reviewed", async () => {
    const { client, mediaDir } = await harness.openWorkbench("ave-audioonly-", "mediaDir");
    await generateGoldenMedia(mediaDir);
    const project = await client.createProject({ requestId: "ao-proj-1", title: "Audio only" });
    const asset = await importMedia(client, project.projectId, path.join(mediaDir, "cfr_25fps_av.mp4"), "ao");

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
    const previewKinds = JSON
      .parse(await ffprobeJsonText(previewPath, ["stream=codec_type"]))
      .streams.map((stream: { codec_type: string }) => stream.codec_type);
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
    const probed = await probeJson(outPath);
    // One AAC stream and no picture: the file is the mix, not the program.
    expect(probed.streams.map((s) => s.codec_type)).toEqual(["audio"]);
    expect(probed.streams[0]!.codec_name).toBe("aac");
    expect(probed.format.format_name).toContain("mp4");
    expect(Number(probed.format.duration)).toBeCloseTo(2, 2);
    client.close();
  }, 120_000);

  it("normalizes the delivery to the authored loudness and leaves the preview alone", async () => {
    const { client, mediaDir } = await harness.openWorkbench("ave-loudness-");
    await generateGoldenMedia(mediaDir);
    const project = await client.createProject({ requestId: "ln-proj", title: "Loudness" });
    const asset = await importMedia(client, project.projectId, path.join(mediaDir, "cfr_25fps_av.mp4"), "ln");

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
    const probed = await probeStreamCounts(finalPath);
    expect(probed.streams.find((stream) => stream.codec_type === "video")?.nb_read_frames).toBe("50");
    expect(probed.streams.find((stream) => stream.codec_type === "audio")?.codec_name).toBe("aac");
    expect(Number(probed.format.duration)).toBeCloseTo(2, 2);
    // The final job keeps its QA report, which now says what the pass measured and
    // did (FilmCraft's `LoudnessReport`) instead of only the rendered recipe.
    expect(finalDone.artifacts.some((artifact) => artifact.kind === "qa")).toBe(true);
    await decodeCheck(finalPath);
    client.close();
  }, 120_000);

  it("folds the delivered sound to the authored channel count", async () => {
    const { mediaDir, client } = await harness.openWorkbench("ave-fold-");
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
        await ffprobeJsonText(file, ["stream=channels,sample_rate"], "a:0"),
      ) as { streams?: Array<{ channels?: number; sample_rate?: string }> };
      const count = probed.streams?.[0]?.channels;
      const rate = Number(probed.streams?.[0]?.sample_rate);
      // Decode the uninterrupted stream, then measure the known tone in a one-second
      // interior window. AAC priming, seek preroll and end padding are outside it.
      const { stdout } = await execFileAsync("ffmpeg", [
        "-nostdin", "-v", "error", "-i", file, "-map", "0:a:0", "-af", "atrim=start=0.4:end=1.4",
        "-c:a", "pcm_f32le", "-f", "f32le", "pipe:1",
      ], { encoding: "buffer", maxBuffer: 1_000_000 });
      expect(count).toBeDefined();
      const channelCount = count!;
      const sampleBytes = Float32Array.BYTES_PER_ELEMENT;
      const frames = stdout.length / (sampleBytes * channelCount);
      expect(frames).toBe(rate);
      const levels = Array.from({ length: channelCount }, (_, channel) => {
        let sumSquares = 0;
        for (let frame = 0; frame < frames; frame++) {
          const sample = stdout.readFloatLE(sampleBytes * (frame * channelCount + channel));
          sumSquares += sample * sample;
        }
        // A pure sine has peak amplitude sqrt(2) times its RMS.
        return 20 * Math.log10(Math.sqrt(2 * sumSquares / frames));
      });
      return { file, channels: count, rate, levels };
    };

    // The plan that says nothing keeps the mix's own layout, which is what every
    // plan written before the knob did.
    const mix = await shape("fd-mix");
    const mono = await shape("fd-mono", "mono");
    expect(mix.channels).toBe(2);
    expect(mono.channels).toBe(1);
    expect(mix.rate).toBe(48000);
    expect(mono.rate).toBe(48000);
    expect(Math.abs(mix.levels[0]!)).toBeLessThan(1);
    // −6.02 dB in theory, ±0.5 dB for AAC's quantisation; a −3 dB power sum would
    // land outside this window, which is the whole point of the measurement.
    expect(mono.levels[0]!).toBeGreaterThan(-6.6);
    expect(mono.levels[0]!).toBeLessThan(-5.5);

    // Stereo authored on a mix that already is stereo is not a change: the file
    // still carries two channels, so the knob cannot silently reshape the sound
    // when it asks for what is already there.
    const stereo = await shape("fd-stereo", "stereo");
    expect(stereo.channels).toBe(2);
    expect(Math.abs(stereo.levels[0]!)).toBeLessThan(1);
    expect(mix.levels[1]!).toBeLessThan(-60);
    expect(stereo.levels[1]!).toBeLessThan(-60);
    // Also compare the actual coefficients against the unmodified stereo delivery.
    expect(mono.levels[0]! - mix.levels[0]!).toBeCloseTo(20 * Math.log10(0.5), 1);
    expect(stereo.levels[0]! - mix.levels[0]!).toBeCloseTo(0, 1);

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
      await ffprobeJsonText(folded, ["stream=channels"], "a:0"),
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
      await decodeCheck(rendered);
    }
    client.close();
  }, 240_000);

  it("delivers a file without a sound track when the plan asks for one", async () => {
    const { client, mediaDir } = await harness.openWorkbench("ave-noaudio-", "mediaDir");
    await generateGoldenMedia(mediaDir);
    const project = await client.createProject({ requestId: "na-proj-1", title: "No audio" });
    const asset = await importMedia(client, project.projectId, path.join(mediaDir, "cfr_25fps_av.mp4"), "na");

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
      const stdout = await ffprobeJsonText(file, [
        "stream=codec_type",
        "format=duration",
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

});
