import { execFile } from "node:child_process";
import { writeFile, stat } from "node:fs/promises";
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
  decodeCheck,
  subtitleSrt,
  ffprobeJsonText,
  importMedia,
  createHarness,
} from "./harness.js";

const execFileAsync = promisify(execFile);

const harness = createHarness();

// Every test in this file owns its temp dirs and daemon; the harness reaps them here.
afterEach(async () => {
  await harness.cleanup();
});

describe("@ave/daemon R2 real FFmpeg E2E — caption", () => {
  it("carries per-clip captions as a mov_text sidecar timed in program order", async () => {
    const mediaDir = await harness.makeTempDir("ave-caption-media-");
    const aveHome = await harness.makeTempDir("ave-caption-home-");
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
    const project = await client.createProject({ requestId: "cap-proj-1", title: "Captions" });
    const asset = await importMedia(client, project.projectId, path.join(mediaDir, "cfr_25fps_av.mp4"), "cap");

    const snap = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const source = {
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid: video.streamUid,
      probeRevision: "1",
    };
    const clip = (index: number, duration: { num: string; den: string }, start: string) => ({
      opId: `trim-cap-${index}`,
      order: String(index),
      trackId: "v1" as const,
      clipId: `clip-cap-${index}`,
      source,
      sourceRange: { start: { num: "0", den: "1" }, duration },
      recordRange: { start: { num: start, den: "1" }, duration },
    });
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snap.revision,
      baseAssetManifestHash: snap.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "Two captioned segments with a 0.4 s dissolve",
      trimOperations: [
        clip(1, { num: "2", den: "1" }, "0"),
        clip(2, { num: "8", den: "5" }, "2"),
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [
        {
          opId: "tr-cap-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-cap-2",
          leftClipId: "clip-cap-1",
          rightClipId: "clip-cap-2",
          kind: "crossfade",
          duration: { num: "2", den: "5" },
        },
      ],
      // Program time: the second cue starts where the dissolve ends (1.6 s), not at 2 s.
      subtitleOperations: [
        {
          opId: "caption-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-cap-1",
          cueId: "cue-1",
          range: { start: { num: "0", den: "1" }, duration: { num: "8", den: "5" } },
          text: "开场白",
          mode: "metadata",
        },
        {
          opId: "caption-2",
          order: "2",
          trackId: "v1",
          clipId: "clip-cap-2",
          cueId: "cue-2",
          range: { start: { num: "8", den: "5" }, duration: { num: "8", den: "5" } },
          text: "第二句",
          mode: "metadata",
        },
      ],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };

    // A cue that overruns the dissolved program is refused before approval.
    await expect(
      client.submitPlan({
        requestId: "cap-plan-bad",
        runId: "cap-run-bad",
        toolCallId: "cap-tc-bad",
        draft: {
          ...draft,
          subtitleOperations: [
            draft.subtitleOperations[0]!,
            {
              ...draft.subtitleOperations[1]!,
              range: { start: { num: "8", den: "5" }, duration: { num: "2", den: "1" } },
            },
          ],
        },
      }),
    ).rejects.toThrow(/past the output duration/);

    const { approval } = await client.submitPlan({
      requestId: "cap-plan-1",
      runId: "cap-run-1",
      toolCallId: "cap-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "cap-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snap.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "cap-job-1",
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
    const outPath = path.join(mediaDir, "captioned-preview.mp4");
    await writeFile(outPath, downloaded.bytes);

    const probed = await ffprobeJsonText(outPath, ["stream=codec_type,codec_name"]);
    const streams = (JSON.parse(probed) as { streams: Array<{ codec_type: string; codec_name: string }> }).streams;
    expect(streams.find((stream) => stream.codec_type === "video")?.codec_name).toBe("h264");
    expect(streams.find((stream) => stream.codec_type === "audio")?.codec_name).toBe("aac");
    expect(streams.find((stream) => stream.codec_type === "subtitle")?.codec_name).toBe("mov_text");

    // The sidecar carries both cues on the rendered program clock.
    const srt = await subtitleSrt(outPath);
    expect(srt).toContain("开场白");
    expect(srt).toContain("第二句");
    expect(srt).toContain("00:00:00,000 --> 00:00:01,600");
    expect(srt).toContain("00:00:01,600 --> 00:00:03,200");
    await decodeCheck(outPath);
    client.close();
  }, 60_000);

  it("carries several cues per shot and a cue that runs across the cut", async () => {
    const mediaDir = await harness.makeTempDir("ave-cue-list-media-");
    const aveHome = await harness.makeTempDir("ave-cue-list-home-");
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
    const project = await client.createProject({ requestId: "cue-list-proj", title: "Cue list" });
    const asset = await importMedia(client, project.projectId, path.join(mediaDir, "cfr_25fps_av.mp4"), "cue-list");

    const snap = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const source = {
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid: video.streamUid,
      probeRevision: "1",
    };
    const clip = (index: number, duration: { num: string; den: string }, start: string) => ({
      opId: `trim-cue-${index}`,
      order: String(index),
      trackId: "v1" as const,
      clipId: `clip-cue-${index}`,
      source,
      sourceRange: { start: { num: "0", den: "1" }, duration },
      recordRange: { start: { num: start, den: "1" }, duration },
    });
    // FilmCraft's caption track is a cue list, not one cue per clip: two lines
    // share the first shot, and the third line starts inside the second shot but
    // keeps drawing past the cut — so its span straddles two clips.
    const cues = [
      { cueId: "cue-a", clipId: "clip-cue-1", start: "0", duration: "4", text: "第一次开口" },
      { cueId: "cue-b", clipId: "clip-cue-1", start: "4", duration: "3", text: "同一镜头第二句" },
      { cueId: "cue-c", clipId: "clip-cue-2", start: "7", duration: "6", text: "跨过剪辑点" },
    ];
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snap.revision,
      baseAssetManifestHash: snap.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "Two cues in one shot and one cue across the cut",
      trimOperations: [
        clip(1, { num: "2", den: "1" }, "0"),
        clip(2, { num: "8", den: "5" }, "2"),
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: cues.map((cue, index) => ({
        opId: `caption-cue-${index + 1}`,
        order: String(index + 1),
        trackId: "v1" as const,
        clipId: cue.clipId,
        cueId: cue.cueId,
        range: {
          start: { num: String(cue.start), den: "5" },
          duration: { num: String(cue.duration), den: "5" },
        },
        text: cue.text,
        mode: "metadata" as const,
      })),
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };

    const { approval } = await client.submitPlan({
      requestId: "cue-list-plan",
      runId: "cue-list-run",
      toolCallId: "cue-list-tc",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "cue-list-dec",
      approvalId: approval.approvalId,
      expectedRevision: snap.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "cue-list-job",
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
    const outPath = path.join(mediaDir, "cue-list-preview.mp4");
    await writeFile(outPath, downloaded.bytes);

    // The sidecar keeps all three cues on the program clock: 0.8 s and 0.6 s of
    // the first shot, then a line that starts at 1.4 s and runs to 2.6 s, i.e.
    // 0.6 s of the second shot after the cut at 2.0 s.
    const srt = await subtitleSrt(outPath);
    expect(srt).toContain("00:00:00,000 --> 00:00:00,800");
    expect(srt).toContain("00:00:00,800 --> 00:00:01,400");
    expect(srt).toContain("00:00:01,400 --> 00:00:02,600");
    expect(srt.indexOf("第一次开口")).toBeLessThan(srt.indexOf("同一镜头第二句"));
    expect(srt.indexOf("同一镜头第二句")).toBeLessThan(srt.indexOf("跨过剪辑点"));
    // Still a normal deliverable: full decode, both segments on the record clock.
    const probed = await ffprobeJsonText(outPath, ["format=duration"]);
    expect(Number((JSON.parse(probed) as { format: { duration: string } }).format.duration)).toBeCloseTo(
      3.6,
      1,
    );
    await decodeCheck(outPath);
    client.close();
  }, 60_000);

  it("burns each cue into its own band and size, proven by pixels", async (ctx) => {
    const { client, mediaDir } = await harness.openWorkbench("ave-burn-", "mediaDir");
    await generateGoldenMedia(mediaDir);
    // Burn-in needs libass plus fontconfig fonts; the plan says so on hosts that
    // have neither, and the placement claim is only checkable where it can draw.
    const capabilities = await client.getCapabilities();
    if (!capabilities.features.includes("burn-in-subtitles")) {
      client.close();
      ctx.skip();
      return;
    }

    const project = await client.createProject({ requestId: "burn-proj-1", title: "Burn-in" });
    const asset = await importMedia(client, project.projectId, path.join(mediaDir, "cfr_25fps_av.mp4"), "burn");

    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const source = {
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid: video.streamUid,
      probeRevision: "1",
    };
    const segment = (index: number, start: Rational, duration: Rational) => ({
      opId: `trim-burn-${index}`,
      order: String(index),
      trackId: "v1" as const,
      clipId: `clip-burn-${index}`,
      source,
      sourceRange: { start: { num: "0", den: "1" }, duration },
      recordRange: { start, duration },
    });
    const cue = (
      index: number,
      start: Rational,
      duration: Rational,
      text: string,
      style?: { anchor: "bottom" | "top"; size: "small" | "medium" | "large" },
    ) => ({
      opId: `caption-burn-${index}`,
      order: String(index),
      trackId: "v1" as const,
      clipId: `clip-burn-${index}`,
      cueId: `cue-burn-${index}`,
      range: { start, duration },
      text,
      mode: "burn-in" as const,
      ...(style ? { style } : {}),
    });
    // 2.0 s + 1.6 s, no transition: cue 1 owns the bottom band of the first clip,
    // cue 2 the top band of the second one at the large tier.
    const plan = (subtitleOperations: EditPlanDraftV1["subtitleOperations"], tag: string) => {
      const draft: EditPlanDraftV1 = {
        schemaVersion: "video.edit-plan/v1",
        projectId: project.projectId,
        baseTimelineRevision: "1",
        baseAssetManifestHash: "0".repeat(64),
        preferredDeterministicBackendId: "ffmpeg",
        intent: `Burn-in ${tag}`,
        trimOperations: [
          segment(1, { num: "0", den: "1" }, { num: "2", den: "1" }),
          segment(2, { num: "2", den: "1" }, { num: "8", den: "5" }),
        ],
        transformOperations: [],
        audioOperations: [],
        transitionOperations: [],
        subtitleOperations,
        generationRequests: [],
        qaRequirements: [],
        externalDestinations: [],
        maxCostMicros: "0",
      };
      return draft;
    };

    const render = async (draft: EditPlanDraftV1, tag: string) => {
      const snapshot = await client.getProject(project.projectId);
      const { approval } = await client.submitPlan({
        requestId: `burn-plan-${tag}`,
        runId: `burn-run-${tag}`,
        toolCallId: `burn-tc-${tag}`,
        draft: {
          ...draft,
          baseTimelineRevision: snapshot.revision,
          baseAssetManifestHash: snapshot.baseAssetManifestHash,
        },
      });
      const decided = await client.decideApproval({
        requestId: `burn-dec-${tag}`,
        approvalId: approval.approvalId,
        expectedRevision: snapshot.revision,
        decision: "approve",
      });
      const jobRes = await client.createJob({
        requestId: `burn-job-${tag}`,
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
      const outPath = path.join(mediaDir, `${tag}.mp4`);
      await writeFile(outPath, downloaded.bytes);
      return outPath;
    };

    const plainPath = await render(plan([], "burn-plain"), "plain");
    const styledPath = await render(
      plan(
        [
          cue(1, { num: "0", den: "1" }, { num: "2", den: "1" }, "BOTTOM", {
            anchor: "bottom",
            size: "small",
          }),
          cue(2, { num: "2", den: "1" }, { num: "8", den: "5" }, "TOP", {
            anchor: "top",
            size: "large",
          }),
        ],
        "styled",
      ),
      "styled",
    );

    // Burned text is pixels, not a stream: the candidate carries exactly the
    // video and audio the plan's segments produce.
    const probed = await ffprobeJsonText(styledPath, ["stream=codec_type"]);
    const kinds = (JSON.parse(probed) as { streams: Array<{ codec_type: string }> }).streams.map(
      (stream) => stream.codec_type,
    );
    expect(kinds).not.toContain("subtitle");
    expect(kinds.filter((kind) => kind === "video")).toHaveLength(1);

    /** Pixel difference of two renders, restricted to one crop band. */
    const bandDiff = async (crop: string, seconds: number) => {
      const frames: string[] = [];
      for (const [tag, sourcePath] of [
        ["styled", styledPath],
        ["plain", plainPath],
      ] as const) {
        const framePath = path.join(mediaDir, `${tag}-${seconds}.png`);
        await execFileAsync("ffmpeg", [
          "-v",
          "error",
          "-y",
          "-ss",
          String(seconds),
          "-i",
          sourcePath,
          "-frames:v",
          "1",
          framePath,
        ]);
        frames.push(framePath);
      }
      const { stdout } = await execFileAsync("ffmpeg", [
        "-v",
        "info",
        "-nostdin",
        "-y",
        "-i",
        frames[0]!,
        "-i",
        frames[1]!,
        "-filter_complex",
        `[0:v][1:v]blend=all_mode=difference,format=gray,${crop},signalstats,metadata=mode=print:file=-`,
        "-frames:v",
        "1",
        "-f",
        "null",
        "-",
      ]);
      const stat = (key: string) => Number(new RegExp(`lavfi\\.signalstats\\.${key}=([0-9.]+)`).exec(stdout)?.[1]);
      return { max: stat("YMAX"), avg: stat("YAVG") };
    };

    // Two independent encodes of the same frames differ by rounding noise, so the
    // oracle is relative: the band that carries the cue must stand an order of
    // magnitude above the band that carries nothing.
    const expectDrawnIn = (drawn: { max: number; avg: number }, clean: { max: number; avg: number }) => {
      expect(drawn.max).toBeGreaterThan(100);
      expect(drawn.max).toBeGreaterThan(clean.max * 8);
      expect(drawn.avg).toBeGreaterThan(clean.avg * 4);
    };

    // Cue 1 is a small bottom-centre caption over the first clip.
    const bottomFirstClip = await bandDiff("crop=iw:ih/3:0:ih*2/3", 1);
    const topFirstClip = await bandDiff("crop=iw:ih/3:0:0", 1);
    expectDrawnIn(bottomFirstClip, topFirstClip);

    // Cue 2 moved to the top band at the large tier, and the bottom band is clean
    // again — the first cue ended where the clips meet.
    const topSecondClip = await bandDiff("crop=iw:ih/3:0:0", 2.6);
    const bottomSecondClip = await bandDiff("crop=iw:ih/3:0:ih*2/3", 2.6);
    expectDrawnIn(topSecondClip, bottomSecondClip);
    client.close();
  }, 120_000);

  it("draws the authored caption colour and outline width, proven by the glyph luma", async () => {
    const mediaDir = await harness.makeTempDir("ave-caption-style-");
    const lime = path.join(mediaDir, "lime.mp4");
    await execFileAsync("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "color=c=lime:s=320x180:r=25:d=4",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:d=4",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", lime,
    ]);

    const { client } = await harness.startWorkbench(mediaDir);
    const project = await client.createProject({ requestId: "cstyle-proj-1", title: "Caption style" });
    const asset = await importMedia(client, project.projectId, lime, "cstyle");

    const snapshot = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const source = {
      assetId: asset.assetId,
      assetContentHash: asset.original.sha256,
      streamUid: video.streamUid,
      probeRevision: "1",
    };
    // Three cues over one lime card, changing one knob at a time: white + thick
    // edge, white + no edge, black + thick edge. White glyphs lift YMAX far above
    // lime, a black edge drops YMIN far below it, and a cue with neither stays at
    // the card's own luma — one render, three readings.
    const cue = (
      index: number,
      style: {
        color?: "white" | "black";
        outline?: "none" | "thick";
        background?: "box";
      },
      text: string,
    ) => ({
      opId: `caption-cstyle-${index}`,
      order: String(index),
      trackId: "v1",
      clipId: "clip-cstyle-1",
      cueId: `cue-cstyle-${index}`,
      range: {
        start: { num: String(index - 1), den: "1" },
        duration: { num: "1", den: "1" },
      },
      text,
      mode: "burn-in" as const,
      style: { anchor: "bottom" as const, size: "medium" as const, ...style },
    });
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "字幕颜色与描边",
      trimOperations: [
        {
          opId: "trim-cstyle-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-cstyle-1",
          source,
          sourceRange: { start: { num: "0", den: "1" }, duration: { num: "4", den: "1" } },
          recordRange: { start: { num: "0", den: "1" }, duration: { num: "4", den: "1" } },
        },
      ],
      transformOperations: [],
      audioOperations: [],
      transitionOperations: [],
      subtitleOperations: [
        cue(1, { color: "white", outline: "thick" }, "白字粗边"),
        cue(2, { color: "white", outline: "none" }, "白字无描边"),
        cue(3, { color: "black", outline: "thick" }, "黑字粗边"),
        cue(4, { background: "box" }, "白字黑底"),
      ],
      generationRequests: [],
      qaRequirements: [],
      externalDestinations: [],
      maxCostMicros: "0",
    };
    const { approval } = await client.submitPlan({
      requestId: "cstyle-plan-1",
      runId: "cstyle-run-1",
      toolCallId: "cstyle-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "cstyle-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "cstyle-job-1",
      projectId: project.projectId,
      approvalId: approval.approvalId,
      grantId: decided.grant!.grantId,
      expectedRevision: snapshot.revision,
    });
    const capabilities = await client.getCapabilities();
    if (!capabilities.features.includes("burn-in-subtitles")) {
      const failed = await waitForJobTerminal(client, project.projectId, jobRes.job.jobId, ["failed"]);
      expect(failed.error?.code).toBe("CAPABILITY_UNAVAILABLE");
      expect(failed.error?.sanitizedDetail).toContain("ass filter");
      client.close();
      return;
    }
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
    const outPath = path.join(mediaDir, "cstyle-preview.mp4");
    await writeFile(outPath, downloaded.bytes);

    /** Lowest and highest luma across the bottom third at one program second. */
    const band = async (seconds: number) => {
      const { stdout } = await execFileAsync("ffmpeg", [
        "-v", "info", "-nostdin", "-y", "-ss", String(seconds), "-i", outPath,
        "-vf", "crop=iw:ih/3:0:ih*2,signalstats,metadata=mode=print:file=-",
        "-frames:v", "1", "-an", "-f", "null", "-",
      ]);
      const read = (key: string) =>
        Number(new RegExp(`lavfi\\.signalstats\\.${key}=([0-9.]+)`).exec(stdout)?.[1]);
      return { min: read("YMIN"), max: read("YMAX") };
    };

    // White glyphs on lime: something in the band is far brighter than the card.
    const whiteThick = await band(0.5);
    expect(whiteThick.max).toBeGreaterThan(210);
    // …and the thick black edge puts genuinely dark pixels next to them.
    expect(whiteThick.min).toBeLessThan(70);
    // The same white text with no edge never gets dark: the darkest pixel is the
    // lime card itself, not an outline.
    const whiteNone = await band(1.5);
    expect(whiteNone.max).toBeGreaterThan(210);
    expect(whiteNone.min).toBeGreaterThan(110);
    // Black glyphs never get bright: nothing in the band rises above the card.
    const blackThick = await band(2.5);
    expect(blackThick.max).toBeLessThan(180);
    expect(blackThick.min).toBeLessThan(70);
    // A box fills a 75 % black bar behind the line, so the band turns dark again
    // although this cue draws no edge around its glyphs at all.
    const boxed = await band(3.5);
    expect(boxed.max).toBeGreaterThan(210);
    expect(boxed.min).toBeLessThan(70);

    // The programme is untouched by the styling: four seconds, 100 frames.
    const probe = await probeFrames(outPath);
    expect(probe.streams[0]!.nb_read_frames).toBe("100");
    expect(Number(probe.format.duration)).toBeCloseTo(4, 2);
    // Burned-in cues leave no subtitle stream behind.
    await expect(
      execFileAsync("ffmpeg", ["-v", "error", "-i", outPath, "-map", "0:s:0", "-f", "null", "-"]),
    ).rejects.toThrow();
    client.close();
  }, 120_000);

});
