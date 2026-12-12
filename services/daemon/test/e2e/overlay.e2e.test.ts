import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  SourceImport,
  createUploadChannels,
  downloadArtifactBytes,
  sha256HexBrowserSafe,
} from "@ave/client-sdk";
import type { EditPlanDraftV1, JobSnapshot } from "@ave/contracts";
import {
  generateGoldenMedia,
  waitForJobTerminal,
  probeFrames,
  meanLuma,
  meanLumaInCrop,
  importMedia,
  clipDraft,
  deliver,
  probeJson,
  createHarness,
} from "./harness.js";

const execFileAsync = promisify(execFile);

const harness = createHarness();

// Every test in this file owns its temp dirs and daemon; the harness reaps them here.
afterEach(async () => {
  await harness.cleanup();
});

describe("@ave/daemon R2 real FFmpeg E2E — overlay", () => {
  it("imports PNG and JPEG stills and positions a transparent image over the original picture and sound", async () => {
    const { client, mediaDir } = await harness.openWorkbench("ave-still-overlay-");
    const base = path.join(mediaDir, "base.mp4");
    await execFileAsync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=blue:s=128x72:r=20:d=2",
      "-f", "lavfi", "-i", "sine=f=550:sample_rate=48000:duration=2", "-c:v", "libx264", "-c:a", "aac", base]);
    const { projectId } = await client.createProject({ requestId: "project", title: "Image overlays" });
    const footage = await importMedia(client, projectId, base, "footage");
    const uploadImage = async (name: string, type: string, filter: string) => {
      const file = path.join(mediaDir, name);
      await execFileAsync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", filter, "-frames:v", "1", file]);
      const image = new File([new Uint8Array(await readFile(file))], name, { type });
      const asset = await new SourceImport(projectId, image, name).transfer(createUploadChannels(client), sha256HexBrowserSafe);
      expect(asset.streams).toMatchObject([{ kind: "video", still: true, width: 64, height: 32 }]);
      const [daemon] = harness.daemons;
      const metadata = await daemon!.store.projects.plannerAssetMetadata(projectId, asset.assetId, asset.original.sha256,
        daemon!.ownerPrincipal());
      expect(metadata.streams).toMatchObject([{ kind: "video", still: true }]);
      return asset;
    };
    const png = await uploadImage("cutout.png", "image/png",
      "nullsrc=s=64x32,format=gbrap,geq=r=255:g=255:b=255:a='if(lt(X,W/2),255,0)',format=rgba");
    await uploadImage("reference.jpg", "image/jpeg", "color=white:s=64x32");
    const project = await client.getProject(projectId);
    const draft = clipDraft(project, footage, { tag: "base", intent: "Add the cutout during the middle second" });
    const layer = clipDraft(project, png, { tag: "layer", intent: "Overlay" }).trimOperations[0]!;
    layer.trackId = "v2";
    layer.sourceRange.duration = { num: "1", den: "1" };
    layer.recordRange = { start: { num: "1", den: "2" }, duration: layer.sourceRange.duration };
    draft.trimOperations.push({ ...layer, overlayX: "32", overlayY: "24" });
    draft.transformOperations.push({ ...layer, opId: "size", crop: { x: "0", y: "0", width: "64", height: "32" },
      scale: { width: "32", height: "16" }, rotationDegrees: "0" });
    const result = await deliver(client, draft, mediaDir, "composite");
    const { streams, format } = await probeJson(result);
    expect(streams).toMatchObject([{ codec_type: "video", width: 128, height: 72 }, { codec_type: "audio" }]);
    expect(Number(format.duration)).toBeCloseTo(2, 2);
    const baseLuma = await meanLumaInCrop(base, "crop=8:8:36:28", 1);
    expect(await meanLumaInCrop(result, "crop=8:8:36:28", 1)).toBeGreaterThan(baseLuma + 120);
    for (const [at, x] of [[0.25, 36], [1.75, 36], [1, 52], [1, 16]] as const) {
      expect(Math.abs(await meanLumaInCrop(result, `crop=8:8:${x}:28`, at) - baseLuma)).toBeLessThan(5);
    }
    const { stdout: pcm } = await execFileAsync("ffmpeg", ["-v", "error", "-ss", "0.75", "-i", result,
      "-map", "0:a:0", "-t", "0.5", "-ar", "48000", "-ac", "1", "-f", "s16le", "-"], { encoding: "buffer" });
    let upwardCrossings = 0;
    for (let i = 2; i < pcm.length; i += 2) {
      if (pcm.readInt16LE(i - 2) <= 0 && pcm.readInt16LE(i) > 0) upwardCrossings++;
    }
    expect(Math.abs(upwardCrossings - 275)).toBeLessThan(3);
    client.close();
  }, 120_000);

  it("fades one clip's picture and sound in and out on the approved lengths", async () => {
    const { client, mediaDir } = await harness.openWorkbench("ave-fade-", "mediaDir");
    await generateGoldenMedia(mediaDir);
    const project = await client.createProject({ requestId: "fade-proj-1", title: "Fades" });
    const asset = await importMedia(client, project.projectId, path.join(mediaDir, "cfr_25fps_av.mp4"), "fade");

    const snapshot = await client.getProject(project.projectId);
    const video = asset.streams.find((stream) => stream.kind === "video")!;
    const audio = asset.streams.find((stream) => stream.kind === "audio")!;
    const range = (start: string, duration: string) => ({
      start: { num: start, den: "1" },
      duration: { num: duration, den: "1" },
    });
    // 2.0 s shot, faded in for 1.0 s and out for 0.5 s — the same pair on the
    // picture (trim) and on the sound (audio operation).
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "淡入淡出",
      trimOperations: [
        {
          opId: "trim-fade-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-fade-1",
          source: {
            assetId: asset.assetId,
            assetContentHash: asset.original.sha256,
            streamUid: video.streamUid,
            probeRevision: "1",
          },
          sourceRange: range("0", "2"),
          recordRange: range("0", "2"),
          fadeIn: { num: "1", den: "1" },
          fadeOut: { num: "1", den: "2" },
        },
      ],
      transformOperations: [],
      audioOperations: [
        {
          opId: "audio-fade-1",
          order: "1",
          trackId: "v1",
          clipId: "clip-fade-1",
          source: {
            assetId: asset.assetId,
            assetContentHash: asset.original.sha256,
            streamUid: audio.streamUid,
            probeRevision: "1",
          },
          sourceRange: range("0", "2"),
          recordRange: range("0", "2"),
          gainMilli: "0",
          mute: false,
          fadeIn: { num: "1", den: "1" },
          fadeOut: { num: "1", den: "2" },
        },
      ],
      transitionOperations: [],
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
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "fade-job-1",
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
    const outPath = path.join(mediaDir, "fade-preview.mp4");
    await writeFile(outPath, downloaded.bytes);

    /** Mean luma of the whole preview frame at one timestamp. */
    const lumaAt = async (seconds: number) => {
      return meanLuma(outPath, seconds);
    };
    /** Mean audio level of a window, in dBFS. */
    const meanDb = async (seconds: number, duration: number) => {
      const { stderr } = await execFileAsync("ffmpeg", [
        "-v", "info", "-nostdin", "-y",
        "-ss", String(seconds), "-t", String(duration), "-i", outPath,
        "-af", "volumedetect", "-vn", "-f", "null", "-",
      ]);
      return Number(/mean_volume:\s*(-?[0-9.]+) dB/.exec(stderr)?.[1]);
    };

    // Picture: the first frame is almost black, the middle is the full sample.
    const head = await lumaAt(0.04);
    const middle = await lumaAt(1.2);
    expect(head).toBeLessThan(middle - 30);
    // … and the tail ramps back down: 1.9 s is inside the 0.5 s fade-out.
    const tail = await lumaAt(1.9);
    expect(tail).toBeLessThan(middle - 10);
    // Sound: the first 0.2 s is far quieter than the middle, by the same ramp.
    const headDb = await meanDb(0, 0.2);
    const middleDb = await meanDb(1.2, 0.5);
    expect(middleDb - headDb).toBeGreaterThan(6);

    // A fade is pixels and samples only: the approved timeline is untouched.
    const probed = await probeFrames(outPath);
    expect(probed.streams[0]!.nb_read_frames).toBe("50");
    expect(Number(probed.format.duration)).toBeCloseTo(2, 3);
    client.close();
  }, 120_000);

  it("composites a v2 overlay at its corner offsets and ramps its alpha at the edges", async () => {
    const mediaDir = await harness.makeTempDir("ave-overlay-");
    await generateGoldenMedia(mediaDir);
    // A flat white card: any pixel of it reads far above the golden sample's
    // ~96 luma, so "is the overlay here" is a brightness question, not a guess.
    await execFileAsync("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "color=c=white:s=160x90:r=25",
      "-t", "1.5", "-c:v", "libx264", "-pix_fmt", "yuv420p",
      path.join(mediaDir, "white.mp4"),
    ]);

    const { client } = await harness.startWorkbench(mediaDir);
    const project = await client.createProject({ requestId: "ov-proj-1", title: "Overlay" });

    const importAsset = async (file: string, requestId: string) => {
      const bytes = await readFile(path.join(mediaDir, file));
      const asset = await new SourceImport(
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
      ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
      const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
        requestId: `${requestId}-an`,
        projectId: project.projectId,
        assetId: asset.assetId,
      });
      await waitForJobTerminal(client, project.projectId, analyzed.job.jobId, ["completed"]);
      const video = asset.streams.find((stream) => stream.kind === "video")!;
      return {
        asset,
        source: {
          assetId: asset.assetId,
          assetContentHash: asset.original.sha256,
          streamUid: video.streamUid,
          probeRevision: "1",
        },
      };
    };

    const base = await importAsset("cfr_25fps_av.mp4", "ov-up-base");
    const card = await importAsset("white.mp4", "ov-up-card");
    const snapshot = await client.getProject(project.projectId);

    // v1: 2.0 s of the sample. v2: the white card scaled to 160x90 and pinned to
    // the bottom-right corner (160,90) — that is the quadrant the overlay must
    // cover and nothing else — appearing at 0.6 s for one second.
    const range = (start: string, duration: string) => ({
      start: { num: start, den: "1" },
      duration: { num: duration, den: "1" },
    });
    const draft: EditPlanDraftV1 = {
      schemaVersion: "video.edit-plan/v1",
      projectId: project.projectId,
      baseTimelineRevision: snapshot.revision,
      baseAssetManifestHash: snapshot.baseAssetManifestHash,
      preferredDeterministicBackendId: "ffmpeg",
      intent: "画中画",
      trimOperations: [
        {
          opId: "trim-base",
          order: "1",
          trackId: "v1",
          clipId: "clip-base",
          source: base.source,
          sourceRange: range("0", "2"),
          recordRange: range("0", "2"),
        },
        {
          opId: "trim-overlay-1",
          order: "1",
          trackId: "v2",
          clipId: "clip-overlay-1",
          source: card.source,
          sourceRange: range("0", "1"),
          recordRange: { start: { num: "3", den: "5" }, duration: range("0", "1").duration },
          overlayX: "160",
          overlayY: "90",
          // FilmCraft's opacity effect on an overlay clip: the card ramps its alpha
          // in (0.4 s) and out (0.2 s) instead of popping on and off.
          fadeIn: { num: "2", den: "5" },
          fadeOut: { num: "1", den: "5" },
        },
      ],
      transformOperations: [
        {
          opId: "transform-overlay-1",
          order: "1",
          trackId: "v2",
          clipId: "clip-overlay-1",
          source: card.source,
          sourceRange: range("0", "1"),
          recordRange: { start: { num: "3", den: "5" }, duration: range("0", "1").duration },
          crop: { x: "0", y: "0", width: "0", height: "0" },
          scale: { width: "160", height: "90" },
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
      requestId: "ov-plan-1",
      runId: "ov-run-1",
      toolCallId: "ov-tc-1",
      draft,
    });
    const decided = await client.decideApproval({
      requestId: "ov-dec-1",
      approvalId: approval.approvalId,
      expectedRevision: snapshot.revision,
      decision: "approve",
    });
    const jobRes = await client.createJob({
      requestId: "ov-job-1",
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
    const outPath = path.join(mediaDir, "overlay-preview.mp4");
    await writeFile(outPath, downloaded.bytes);

    /** Mean luma inside one quadrant of the 640x360 preview at one timestamp. */
    const quadrantAvg = async (seconds: number, x: "left" | "right", y: "top" | "bottom") => {
      const crop = `crop=iw/2:ih/2:${x === "left" ? "0" : "iw/2"}:${y === "top" ? "0" : "ih/2"}`;
      return meanLumaInCrop(outPath, `${crop}`, seconds);
    };

    // 0.2 s is before the overlay starts: the quadrant is still base picture.
    const before = await quadrantAvg(0.2, "right", "bottom");
    expect(before).toBeLessThan(160);
    // The card runs 0.6–1.6 s with a 0.4 s alpha ramp in and a 0.2 s ramp out, so
    // the quadrant climbs: barely started, half way, then fully white.
    const rampingIn = await quadrantAvg(0.7, "right", "bottom");
    const nearlyIn = await quadrantAvg(0.9, "right", "bottom");
    const overlayOn = await quadrantAvg(1.2, "right", "bottom");
    expect(rampingIn).toBeGreaterThan(before);
    expect(nearlyIn).toBeGreaterThan(rampingIn + 20);
    expect(nearlyIn).toBeGreaterThan(180);
    expect(overlayOn).toBeGreaterThan(200);
    // While the card is fully on, the other three quadrants are untouched base.
    expect(await quadrantAvg(1.2, "left", "top")).toBeLessThan(160);
    expect(await quadrantAvg(1.2, "right", "top")).toBeLessThan(160);
    expect(await quadrantAvg(1.2, "left", "bottom")).toBeLessThan(160);
    // Half way through the out-ramp the card is translucent again — an alpha fade
    // dims the *card*, it does not throw a black rectangle over the picture.
    const rampingOut = await quadrantAvg(1.5, "right", "bottom");
    expect(rampingOut).toBeLessThan(overlayOn - 20);
    expect(rampingOut).toBeGreaterThan(before);
    // 1.8 s is past the overlay's end: the same quadrant is base again, and the
    // main track was never cut short by the overlay.
    const overlayOff = await quadrantAvg(1.8, "right", "bottom");
    expect(overlayOff).toBeLessThan(160);
    expect(overlayOn - overlayOff).toBeGreaterThan(60);

    const probed = await probeFrames(outPath, "width,height,avg_frame_rate,nb_read_frames");
    expect(probed.streams[0]!.width).toBe(640);
    expect(probed.streams[0]!.height).toBe(360);
    expect(probed.streams[0]!.nb_read_frames).toBe("50");
    expect(Number(probed.format.duration)).toBeCloseTo(2, 3);
    client.close();
  }, 120_000);

});
