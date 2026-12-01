import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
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
import { AveDaemon } from "../../src/index.js";
import {
  generateGoldenMedia,
  waitForJobTerminal,
  probeFrames,
  meanLuma,
  frameDifference,
  decodeCheck,
  importMedia,
  createHarness,
} from "./harness.js";

const execFileAsync = promisify(execFile);

const harness = createHarness();

// Every test in this file owns its temp dirs and daemon; the harness reaps them here.
afterEach(async () => {
  await harness.cleanup();
});

describe("@ave/daemon R2 real FFmpeg E2E — sequence", () => {
  it("renders a two-segment sequence on the first segment's frame grid across mixed rates", async () => {
    const mediaDir = await harness.makeTempDir("ave-seq-media-");
    const aveHome = await harness.makeTempDir("ave-seq-home-");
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
    const probed = await probeFrames(previewPath, "avg_frame_rate,nb_read_frames,time_base");
    // 85 frames on the 25 fps grid: the 30 fps segment was conformed, not appended raw.
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("85");
    expect(Number(probed.format.duration)).toBeCloseTo(3.4, 3);
    await decodeCheck(previewPath);
    client.close();
  }, 60_000);

  it("leads with a still on a 30 fps grid and dissolves out of it", async () => {
    const mediaDir = await harness.makeTempDir("ave-still-lead-");
    await generateGoldenMedia(mediaDir);
    // The still is read by an image demuxer, whose own time base is 1/25. The
    // sequence runs at the 30 fps its footage brings, so the picture has to be
    // looped on the grid's time base or the dissolve meets two time bases.
    const cardPath = path.join(mediaDir, "lead.png");
    await execFileAsync("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "color=c=teal:s=320x180:d=1",
      "-frames:v", "1", "-y", cardPath,
    ]);

    const { client } = await harness.startWorkbench(mediaDir);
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
      return meanLuma(file, seconds);
    };

    // Program = 2 s + 1 s − 0.4 s of dissolve = 2.6 s of 30 fps program.
    const probed = await probeFrames(outPath);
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
    const mediaDir = await harness.makeTempDir("ave-speed-");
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

    const { client } = await harness.startWorkbench(mediaDir);
    const project = await client.createProject({ requestId: "speed-proj-1", title: "Speed" });
    const asset = await importMedia(client, project.projectId, stripes, "speed");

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
      return meanLuma(outPath, seconds);
    };

    // The slot is 1.4 s and the media is re-timed into it: red at the head, lime
    // mid-way, blue at the tail — 0.2 s → source 0.4 s, 0.7 s → 1.4 s,
    // 1.3 s → 2.6 s.
    expect(await luma(0.2)).toBeLessThan(110);
    const middle = await luma(0.7);
    expect(middle).toBeGreaterThan(110);
    expect(middle).toBeLessThan(190);
    expect(await luma(1.3)).toBeLessThan(70);

    const probed = await probeFrames(outPath);
    // 1.4 s of program at 25 fps, and the sound was re-timed with it.
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("35");
    expect(Number(probed.format.duration)).toBeCloseTo(1.4, 2);
    client.close();
  }, 120_000);

  it("freezes a segment on the frame the plan holds, while its sound plays on", async () => {
    const mediaDir = await harness.makeTempDir("ave-hold-");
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

    const { client } = await harness.startWorkbench(mediaDir);
    const project = await client.createProject({ requestId: "hold-proj-1", title: "Frame hold" });
    const asset = await importMedia(client, project.projectId, stripes, "hold");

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
      return meanLuma(file, seconds);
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
    const probed = await probeFrames(redHold);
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
    const mediaDir = await harness.makeTempDir("ave-reverse-");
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
    const project = await client.createProject({ requestId: "rev-proj-1", title: "Reverse" });
    const asset = await importMedia(client, project.projectId, stripes, "reverse");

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
      return meanLuma(outPath, seconds);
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

    const probed = await probeFrames(outPath);
    // Reversing changes the order of the frames, not their number or the program.
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("70");
    expect(Number(probed.format.duration)).toBeCloseTo(2.8, 2);
    client.close();
  }, 120_000);

  it("encodes on an authored sequence rate instead of the footage's", async () => {
    const { client, mediaDir } = await harness.openWorkbench("ave-rate-", "mediaDir");
    await generateGoldenMedia(mediaDir);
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

    const probed = await probeFrames(outPath, "avg_frame_rate,nb_read_frames,r_frame_rate");
    // 2.0 s on a 30 fps grid is 60 frames — the 25 fps footage was re-timed, not
    // stretched, so the program still lasts two seconds.
    expect(probed.streams[0]!.avg_frame_rate).toBe("30/1");
    expect(probed.streams[0]!.r_frame_rate).toBe("30/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("60");
    expect(Number(probed.format.duration)).toBeCloseTo(2, 3);
    client.close();
  }, 120_000);

  it("holds an imported still picture for its whole segment on the sequence grid", async () => {
    const mediaDir = await harness.makeTempDir("ave-still-");
    await generateGoldenMedia(mediaDir);
    // One orange frame. A still has no duration of its own, so the only thing
    // that can give it one is the length of the clip that placed it.
    const cardPath = path.join(mediaDir, "card.png");
    await execFileAsync("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "color=c=orange:s=320x180:d=1",
      "-frames:v", "1", "-y", cardPath,
    ]);

    const { client } = await harness.startWorkbench(mediaDir);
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
      return meanLuma(file, seconds);
    };

    // The program is 1 s + 2 s at the grid rate, not one frame of still.
    const probed = await probeFrames(outPath, "width,height,avg_frame_rate,nb_read_frames");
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
    const mediaDir = await harness.makeTempDir("ave-inpoint-");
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

    const { client } = await harness.startWorkbench(mediaDir);
    const project = await client.createProject({ requestId: "in-proj-1", title: "In points" });
    const asset = await importMedia(client, project.projectId, stripes, "in");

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
    // The candidate is the 640x360 preview, the reference is the 320x180 source,
    // so both sides are conformed before the difference.
    const frameDiff = (left: string, leftSec: number, right: string, rightSec: number) =>
      frameDifference(mediaDir, left, leftSec, right, rightSec, {
        scale: { width: 320, height: 180 },
      });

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
    const probed = await probeFrames(outPath);
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("60");
    expect(Number(probed.format.duration)).toBeCloseTo(2.4, 3);
    client.close();
  }, 120_000);

});
