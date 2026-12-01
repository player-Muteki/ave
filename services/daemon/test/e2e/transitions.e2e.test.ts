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
  probeFrames,
  meanLuma,
  meanLumaInCrop,
  lumaWindow,
  decodeCheck,
  importMedia,
  deliver,
  createHarness,
} from "./harness.js";

const execFileAsync = promisify(execFile);

const harness = createHarness();

// Every test in this file owns its temp dirs and daemon; the harness reaps them here.
afterEach(async () => {
  await harness.cleanup();
});

describe("@ave/daemon R2 real FFmpeg E2E — transitions", () => {
  it("renders a crossfade that ends on the cut and keeps the program duration exact", async () => {
    const mediaDir = await harness.makeTempDir("ave-fade-media-");
    const aveHome = await harness.makeTempDir("ave-fade-home-");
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
    const project = await client.createProject({ requestId: "fade-proj-1", title: "Crossfade" });
    const asset = await importMedia(client, project.projectId, path.join(mediaDir, "cfr_25fps_av.mp4"), "fade");

    const snap = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const segment = (
      index: number,
      sourceStart: string,
      duration: { num: string; den: string },
      recordStart: string,
    ) => ({
      opId: `trim-fade-${index}`,
      order: String(index),
      trackId: "v1" as const,
      clipId: `clip-fade-${index}`,
      source: {
        assetId: asset.assetId,
        assetContentHash: asset.original.sha256,
        streamUid: video.streamUid,
        probeRevision: "1",
      },
      sourceRange: { start: { num: sourceStart, den: "1" }, duration },
      recordRange: { start: { num: recordStart, den: "1" }, duration },
    });
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snap.revision,
      baseAssetManifestHash: snap.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "Two segments, 0.4 s crossfade",
      trimOperations: [
        segment(1, "0", { num: "2", den: "1" }, "0"),
        segment(2, "1", { num: "8", den: "5" }, "2"),
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [
        {
          opId: "tr-fade-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-fade-2",
          leftClipId: "clip-fade-1",
          rightClipId: "clip-fade-2",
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
      requestId: "fade-plan-1",
      runId: "fade-run-1",
      toolCallId: "fade-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "fade-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snap.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "fade-job-1",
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
    const outPath = path.join(mediaDir, "crossfade-preview.mp4");
    await writeFile(outPath, downloaded.bytes);
    const probed = await probeFrames(outPath);
    // 2.0 s + 1.6 s − 0.4 s = 3.2 s, i.e. 80 frames on the 25 fps grid.
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("80");
    expect(Number(probed.format.duration)).toBeCloseTo(3.2, 3);
    await decodeCheck(outPath);
    client.close();
  }, 60_000);

  it("mixes a dissolve at one cut with a hard cut at the next", async () => {
    const { client, mediaDir } = await harness.openWorkbench("ave-mixcut-", "mediaDir");
    await generateGoldenMedia(mediaDir);
    const project = await client.createProject({ requestId: "mix-proj-1", title: "Mixed cuts" });
    const asset = await importMedia(client, project.projectId, path.join(mediaDir, "cfr_25fps_av.mp4"), "mix");

    const snapshot = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const source = {
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid: video.streamUid,
      probeRevision: "1",
    };
    const one = { num: "1", den: "1" };
    // Three one-second shots tiled from zero; only the second cut dissolves.
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "一处转场一处硬切",
      trimOperations: [1, 2, 3].map((index) => ({
        opId: `trim-mix-${index}`,
        order: String(index),
        trackId: "v1" as const,
        clipId: `clip-mix-${index}`,
        source,
        sourceRange: { start: { num: String(index - 1), den: "1" }, duration: one },
        recordRange: { start: { num: String(index - 1), den: "1" }, duration: one },
      })),
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [
        {
          opId: "tr-mix-2",
          order: "2",
          trackId: "v1",
          clipId: "clip-mix-3",
          leftClipId: "clip-mix-2",
          rightClipId: "clip-mix-3",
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
      requestId: "mix-plan-1",
      runId: "mix-run-1",
      toolCallId: "mix-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "mix-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "mix-job-1",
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
    const outPath = path.join(mediaDir, "mixed-cuts.mp4");
    await writeFile(outPath, downloaded.bytes);

    // 1 + 1 + 1 − 0.4 = 2.6 s of program: one dissolve shortens the timeline,
    // the hard cut before it does not.
    const probed = await probeFrames(outPath);
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("65");
    expect(Number(probed.format.duration)).toBeCloseTo(2.6, 2);
    // The whole program still decodes: the hard cut concatenates while the
    // dissolve crossfades its own pair.
    await decodeCheck(outPath);
    client.close();
  }, 120_000);

  it("honours an authored transition length and refuses one that is not whole frames", async () => {
    const { client, mediaDir } = await harness.openWorkbench("ave-trdur-", "mediaDir");
    await generateGoldenMedia(mediaDir);
    const project = await client.createProject({ requestId: "trdur-proj-1", title: "Transition length" });
    const asset = await importMedia(client, project.projectId, path.join(mediaDir, "cfr_25fps_av.mp4"), "trdur");

    const snapshot = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const source = {
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid: video.streamUid,
      probeRevision: "1",
    };
    const segment = (index: number, start: Rational, duration: Rational) => ({
      opId: `trim-trdur-${index}`,
      order: String(index),
      trackId: "v1" as const,
      clipId: `clip-trdur-${index}`,
      source,
      sourceRange: { start: { num: "0", den: "1" }, duration },
      recordRange: { start, duration },
    });
    const withTransition = (duration: Rational): EditPlanDraftV1 => ({
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "自定转场时长",
      trimOperations: [
        segment(1, { num: "0", den: "1" }, { num: "2", den: "1" }),
        segment(2, { num: "2", den: "1" }, { num: "8", den: "5" }),
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [
        {
          opId: "tr-trdur-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-trdur-2",
          leftClipId: "clip-trdur-1",
          rightClipId: "clip-trdur-2",
          kind: "crossfade",
          duration,
        },
      ],
      subtitleOperations: [],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    });

    // 0.5 s is 12.5 frames at 25 fps: the renderer cannot place it on the grid.
    await expect(
      client.submitPlan({
        requestId: "trdur-plan-bad",
        runId: "trdur-run-bad",
        toolCallId: "trdur-tc-bad",
        draft: withTransition({ num: "1", den: "2" }),
      }),
    ).rejects.toThrow(/whole frames/);

    // 0.6 s is 15 frames: 2.0 s + 1.6 s − 0.6 s = 3.0 s of program, 75 frames.
    const { approval } = await client.submitPlan({
      requestId: "trdur-plan-1",
      runId: "trdur-run-1",
      toolCallId: "trdur-tc-1",
      draft: withTransition({ num: "3", den: "5" }),
    });
    const decided = await client.decideApproval({
      requestId: "trdur-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "trdur-job-1",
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
    const outPath = path.join(mediaDir, "trdur-preview.mp4");
    await writeFile(outPath, downloaded.bytes);
    const probed = await probeFrames(outPath);
    expect(probed.streams[0]!.avg_frame_rate).toBe("25/1");
    expect(probed.streams[0]!.nb_read_frames).toBe("75");
    expect(Number(probed.format.duration)).toBeCloseTo(3, 3);
    client.close();
  }, 120_000);

  it("holds the sound level through a crossfade when the curve is equal-power", async () => {
    const { mediaDir, client } = await harness.openWorkbench("ave-acurve-");
    // Two uncorrelated tones, so the curves have something to disagree about: a
    // linear crossfade sums two half-level sources (−3 dB) while an equal-power
    // one keeps the level of a single segment.
    const build = async (tag: string, color: string, frequency: number) => {
      const file = path.join(mediaDir, `${tag}.mp4`);
      await execFileAsync("ffmpeg", [
        "-v", "error", "-y",
        "-f", "lavfi", "-i", `color=c=${color}:s=320x180:r=25:d=1`,
        "-f", "lavfi", "-i", `sine=frequency=${frequency}:sample_rate=48000:d=1`,
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file,
      ]);
      return file;
    };
    const left = await build("ac-left", "red", 440);
    const right = await build("ac-right", "blue", 660);

    /** Overall RMS of one window of the delivered mix, in dBFS. */
    const rmsDb = async (file: string, from: number, to: number) => {
      const { stderr } = await execFileAsync("ffmpeg", [
        "-nostdin", "-ss", from.toFixed(3), "-t", (to - from).toFixed(3), "-i", file,
        "-af", "astats", "-f", "null", "-",
      ]);
      return Number(/RMS level dB: (-?[0-9.]+)/.exec(stderr)?.[1]);
    };

    const render = async (tag: string, curve?: "constantGain" | "constantPower") => {
      const project = await client.createProject({ requestId: `${tag}-proj`, title: tag });
      const leftAsset = await importMedia(client, project.projectId, left, `${tag}-l`);
      const rightAsset = await importMedia(client, project.projectId, right, `${tag}-r`);
      const snapshot = await client.getProject(project.projectId);
      const source = (asset: typeof leftAsset) => {
        const video = asset.streams.find((stream) => stream.kind === "video")!;
        return {
          assetId: asset.assetId,
          assetContentHash: asset.original.sha256,
          streamUid: video.streamUid,
          probeRevision: "1",
        };
      };
      const one = { num: "1", den: "1" };
      const draft: EditPlanDraftV1 = {
        schemaVersion: "video.edit-plan/v1",
        projectId: project.projectId,
        baseTimelineRevision: snapshot.revision,
        baseAssetManifestHash: snapshot.baseAssetManifestHash,
        preferredDeterministicBackendId: "ffmpeg",
        intent: `Crossfade with ${curve ?? "the default curve"}`,
        trimOperations: [
          {
            opId: "trim-ac-1",
            order: "1",
            trackId: "v1",
            clipId: "clip-ac-1",
            source: source(leftAsset),
            sourceRange: { start: { num: "0", den: "1" }, duration: one },
            recordRange: { start: { num: "0", den: "1" }, duration: one },
          },
          {
            opId: "trim-ac-2",
            order: "2",
            trackId: "v1",
            clipId: "clip-ac-2",
            source: source(rightAsset),
            sourceRange: { start: { num: "0", den: "1" }, duration: one },
            recordRange: { start: { num: "1", den: "1" }, duration: one },
          },
        ],
        transformOperations: [],
        audioOperations: [],
        transitionOperations: [
          {
            opId: "tr-ac-1",
            order: "1",
            trackId: "v1",
            clipId: "clip-ac-2",
            leftClipId: "clip-ac-1",
            rightClipId: "clip-ac-2",
            kind: "crossfade",
            duration: { num: "2", den: "5" },
            ...(curve ? { audioCurve: curve } : {}),
          },
        ],
        subtitleOperations: [],
        generationRequests: [],
        qaRequirements: [],
        externalDestinations: [],
        maxCostMicros: "0",
      };
      return deliver(client, draft, mediaDir, tag);
    };

    const powerFile = await render("ac-power", "constantPower");
    const gainFile = await render("ac-gain");
    // The overlap runs 0.6–1.0 s of the 1.6 s programme, so 0.2 s is a steady
    // single segment and 0.8 s is the exact middle of the crossfade.
    const reference = await rmsDb(powerFile, 0.2, 0.28);
    const powerMid = await rmsDb(powerFile, 0.76, 0.84);
    const gainMid = await rmsDb(gainFile, 0.76, 0.84);
    expect(Math.abs(powerMid - reference)).toBeLessThan(0.7);
    expect(gainMid).toBeLessThan(reference - 2);
    expect(powerMid - gainMid).toBeGreaterThan(2);
    for (const file of [powerFile, gainFile]) {
      await decodeCheck(file);
    }
    client.close();
  }, 240_000);

  it("sweeps a hard edge across the frame for kind=wipe and kind=slide", async () => {
    const { mediaDir, client } = await harness.openWorkbench("ave-wipe-");
    const build = async (tag: string, color: string, frequency: number) => {
      const file = path.join(mediaDir, `${tag}.mp4`);
      await execFileAsync("ffmpeg", [
        "-v", "error", "-y",
        "-f", "lavfi", "-i", `color=c=${color}:s=320x180:r=25:d=1`,
        "-f", "lavfi", "-i", `sine=frequency=${frequency}:sample_rate=48000:d=1`,
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file,
      ]);
      return file;
    };
    const red = await build("wp-red", "red", 440);
    const blue = await build("wp-blue", "blue", 660);

    /**
     * Mean luma of the outer thirds at the middle of the overlap. The review proxy
     * is 640x360, so the thirds are 200 wide at x=0 and x=440.
     */
    const thirds = async (file: string) => {
      const luma = async (crop: string) => {
        return meanLumaInCrop(file, `${crop}`, 0.79);
      };
      return { left: await luma("crop=200:360:0:0"), right: await luma("crop=200:360:440:0") };
    };

    const render = async (kind: "crossfade" | "wipe" | "slide") => {
      const project = await client.createProject({ requestId: `wp-${kind}`, title: kind });
      const leftAsset = await importMedia(client, project.projectId, red, `wp-${kind}-r`);
      const rightAsset = await importMedia(client, project.projectId, blue, `wp-${kind}-b`);
      const snapshot = await client.getProject(project.projectId);
      const source = (asset: typeof leftAsset) => {
        const video = asset.streams.find((stream) => stream.kind === "video")!;
        return {
          assetId: asset.assetId,
          assetContentHash: asset.original.sha256,
          streamUid: video.streamUid,
          probeRevision: "1",
        };
      };
      const one = { num: "1", den: "1" };
      const draft: EditPlanDraftV1 = {
        schemaVersion: "video.edit-plan/v1",
        projectId: project.projectId,
        baseTimelineRevision: snapshot.revision,
        baseAssetManifestHash: snapshot.baseAssetManifestHash,
        preferredDeterministicBackendId: "ffmpeg",
        intent: `Transition ${kind}`,
        trimOperations: [
          {
            opId: "trim-wp-1", order: "1", trackId: "v1", clipId: "clip-wp-1",
            source: source(leftAsset),
            sourceRange: { start: { num: "0", den: "1" }, duration: one },
            recordRange: { start: { num: "0", den: "1" }, duration: one },
          },
          {
            opId: "trim-wp-2", order: "2", trackId: "v1", clipId: "clip-wp-2",
            source: source(rightAsset),
            sourceRange: { start: { num: "0", den: "1" }, duration: one },
            recordRange: { start: { num: "1", den: "1" }, duration: one },
          },
        ],
        transformOperations: [],
        audioOperations: [],
        transitionOperations: [
          {
            opId: "tr-wp-1", order: "1", trackId: "v1", clipId: "clip-wp-2",
            leftClipId: "clip-wp-1", rightClipId: "clip-wp-2",
            kind, duration: { num: "2", den: "5" },
          },
        ],
        subtitleOperations: [],
        generationRequests: [],
        qaRequirements: [],
        externalDestinations: [],
        maxCostMicros: "0",
      };
      const { approval } = await client.submitPlan({
        requestId: `wp-plan-${kind}`, runId: `wp-run-${kind}`, toolCallId: `wp-tc-${kind}`, draft,
      });
      const decided = await client.decideApproval({
        requestId: `wp-dec-${kind}`,
        approvalId: approval.approvalId,
        expectedRevision: snapshot.revision,
        decision: "approve",
      });
      const job = await client.createJob({
        requestId: `wp-job-${kind}`,
        projectId: project.projectId,
        approvalId: approval.approvalId,
        grantId: decided.grant!.grantId,
        expectedRevision: snapshot.revision,
      });
      const done = await waitForJobTerminal(client, project.projectId, job.job.jobId, [
        "awaiting_review",
      ]);
      const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
      const bytes = await downloadArtifactBytes(
        client,
        { projectId: project.projectId, assetId: candidate.artifactId, revision: candidate.revision },
        sha256HexBrowserSafe,
      );
      const file = path.join(mediaDir, `wp-${kind}.mp4`);
      await writeFile(file, bytes.bytes);
      return file;
    };

    // At the middle of the overlap a blend shows one colour across the frame,
    // while a wipe or a slide shows the outgoing red on one side and the
    // incoming blue on the other.
    const blended = await thirds(await render("crossfade"));
    expect(Math.abs(blended.left - blended.right)).toBeLessThan(6);
    for (const kind of ["wipe", "slide"] as const) {
      const swept = await thirds(await render(kind));
      expect(swept.right - swept.left).toBeGreaterThan(25);
      expect(swept.right).toBeGreaterThan(70);
      expect(swept.left).toBeLessThan(50);
    }
    client.close();
  }, 240_000);

  it("dips through white for kind=fadeWhite and keeps black a separate look", async () => {
    const { mediaDir, client } = await harness.openWorkbench("ave-wdip-");
    const build = async (tag: string, color: string, frequency: number) => {
      const file = path.join(mediaDir, `${tag}.mp4`);
      await execFileAsync("ffmpeg", [
        "-v", "error", "-y",
        "-f", "lavfi", "-i", `color=c=${color}:s=320x180:r=25:d=1`,
        "-f", "lavfi", "-i", `sine=frequency=${frequency}:sample_rate=48000:d=1`,
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file,
      ]);
      return file;
    };
    const red = await build("wd-red", "red", 440);
    const blue = await build("wd-blue", "blue", 660);

    /** Mean luma of the whole frame at the middle of the overlap. */
    const midLuma = async (file: string) => {
      return meanLuma(file, 0.79);
    };

    const render = async (kind: "crossfade" | "fade" | "fadeWhite") => {
      const project = await client.createProject({ requestId: `wd-${kind}`, title: kind });
      const leftAsset = await importMedia(client, project.projectId, red, `wd-${kind}-r`);
      const rightAsset = await importMedia(client, project.projectId, blue, `wd-${kind}-b`);
      const snapshot = await client.getProject(project.projectId);
      const source = (asset: typeof leftAsset) => {
        const video = asset.streams.find((stream) => stream.kind === "video")!;
        return {
          assetId: asset.assetId,
          assetContentHash: asset.original.sha256,
          streamUid: video.streamUid,
          probeRevision: "1",
        };
      };
      const one = { num: "1", den: "1" };
      const draft: EditPlanDraftV1 = {
        schemaVersion: "video.edit-plan/v1",
        projectId: project.projectId,
        baseTimelineRevision: snapshot.revision,
        baseAssetManifestHash: snapshot.baseAssetManifestHash,
        preferredDeterministicBackendId: "ffmpeg",
        intent: `Transition ${kind}`,
        trimOperations: [
          {
            opId: "trim-wd-1", order: "1", trackId: "v1", clipId: "clip-wd-1",
            source: source(leftAsset),
            sourceRange: { start: { num: "0", den: "1" }, duration: one },
            recordRange: { start: { num: "0", den: "1" }, duration: one },
          },
          {
            opId: "trim-wd-2", order: "2", trackId: "v1", clipId: "clip-wd-2",
            source: source(rightAsset),
            sourceRange: { start: { num: "0", den: "1" }, duration: one },
            recordRange: { start: { num: "1", den: "1" }, duration: one },
          },
        ],
        transformOperations: [],
        audioOperations: [],
        transitionOperations: [
          {
            opId: "tr-wd-1", order: "1", trackId: "v1", clipId: "clip-wd-2",
            leftClipId: "clip-wd-1", rightClipId: "clip-wd-2",
            kind, duration: { num: "2", den: "5" },
          },
        ],
        subtitleOperations: [],
        generationRequests: [],
        qaRequirements: [],
        externalDestinations: [],
        maxCostMicros: "0",
      };
      const { approval } = await client.submitPlan({
        requestId: `wd-plan-${kind}`, runId: `wd-run-${kind}`, toolCallId: `wd-tc-${kind}`, draft,
      });
      const decided = await client.decideApproval({
        requestId: `wd-dec-${kind}`,
        approvalId: approval.approvalId,
        expectedRevision: snapshot.revision,
        decision: "approve",
      });
      const job = await client.createJob({
        requestId: `wd-job-${kind}`,
        projectId: project.projectId,
        approvalId: approval.approvalId,
        grantId: decided.grant!.grantId,
        expectedRevision: snapshot.revision,
      });
      const done = await waitForJobTerminal(client, project.projectId, job.job.jobId, [
        "awaiting_review",
      ]);
      const candidate = done.artifacts.find((artifact) => artifact.kind === "candidate")!;
      const bytes = await downloadArtifactBytes(
        client,
        { projectId: project.projectId, assetId: candidate.artifactId, revision: candidate.revision },
        sha256HexBrowserSafe,
      );
      const file = path.join(mediaDir, `wd-${kind}.mp4`);
      await writeFile(file, bytes.bytes);
      return file;
    };

    // Three looks, three different frames at the same moment: a white dip is
    // bright, a black dip is dark, and a crossfade is neither.
    const white = await midLuma(await render("fadeWhite"));
    const black = await midLuma(await render("fade"));
    const blend = await midLuma(await render("crossfade"));
    expect(white).toBeGreaterThan(150);
    expect(black).toBeLessThan(30);
    expect(blend).toBeGreaterThan(50);
    expect(blend).toBeLessThan(72);
    client.close();
  }, 240_000);

  it("renders a dip through black for kind=fade and a blend for kind=crossfade", async () => {
    const { client, mediaDir } = await harness.openWorkbench("ave-dip-", "mediaDir");
    await generateGoldenMedia(mediaDir);
    const project = await client.createProject({ requestId: "dip-proj-1", title: "Transitions" });
    const asset = await importMedia(client, project.projectId, path.join(mediaDir, "cfr_25fps_av.mp4"), "dip");

    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const source = {
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid: video.streamUid,
      probeRevision: "1",
    };
    const segment = (index: number, duration: Rational) => ({
      opId: `trim-dip-${index}`,
      order: String(index),
      trackId: "v1" as const,
      clipId: `clip-dip-${index}`,
      source,
      sourceRange: { start: { num: "0", den: "1" }, duration },
      recordRange: {
        start: { num: index === 1 ? "0" : "2", den: "1" },
        duration,
      },
    });

    const render = async (kind: "crossfade" | "fade") => {
      const snapshot = await client.getProject(project.projectId);
      const draft: EditPlanDraftV1 = {
        schemaVersion: "video.edit-plan/v1",
        projectId: project.projectId,
        baseTimelineRevision: snapshot.revision,
        baseAssetManifestHash: snapshot.baseAssetManifestHash,
        preferredDeterministicBackendId: "ffmpeg",
        intent: `Two clips joined by ${kind}`,
        trimOperations: [
          segment(1, { num: "2", den: "1" }),
          segment(2, { num: "8", den: "5" }),
        ],
        transformOperations: [],
        audioOperations: [],
        transitionOperations: [
          {
            opId: "tr-dip-1",
            order: "1",
            trackId: "v1",
            clipId: "clip-dip-2",
            leftClipId: "clip-dip-1",
            rightClipId: "clip-dip-2",
            kind,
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
        requestId: `dip-plan-${kind}`,
        runId: `dip-run-${kind}`,
        toolCallId: `dip-tc-${kind}`,
        draft,
      });
      const decided = await client.decideApproval({
        requestId: `dip-dec-${kind}`,
        approvalId: approval.approvalId,
        expectedRevision: snapshot.revision,
        decision: "approve",
      });
      const jobRes = await client.createJob({
        requestId: `dip-job-${kind}`,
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
      const outPath = path.join(mediaDir, `dip-${kind}.mp4`);
      await writeFile(outPath, downloaded.bytes);
      return outPath;
    };

    /** Decode one window and report the darkest and brightest frame mean luma. */
    const windowLuma = async (file: string, from: number, to: number) => {
      return lumaWindow(file, from, to);
    };

    const crossfadePath = await render("crossfade");
    const fadePath = await render("fade");

    // Program time: 2.0 s + 1.6 s − 0.4 s transition = 3.2 s, so the transition
    // occupies [1.6, 2.0) and t=1.2 is plain first-clip footage in both plans.
    const outside = { from: 1.0, to: 1.4 };
    const cut = { from: 1.6, to: 2.0 };
    const crossOutside = await windowLuma(crossfadePath, outside.from, outside.to);
    const fadeOutside = await windowLuma(fadePath, outside.from, outside.to);
    // Outside the transition the two plans are the same timeline …
    expect(Math.abs(crossOutside.max - fadeOutside.max)).toBeLessThan(1);

    // … but the kind decides what happens at the cut: fadeblack reaches black,
    // xfade=fade keeps both shots on screen.
    const crossCut = await windowLuma(crossfadePath, cut.from, cut.to);
    const fadeCut = await windowLuma(fadePath, cut.from, cut.to);
    expect(fadeCut.min).toBeLessThan(20);
    expect(crossCut.min).toBeGreaterThan(90);
    expect(crossCut.min).toBeGreaterThan(fadeCut.min * 5);
    client.close();
  }, 120_000);

});
