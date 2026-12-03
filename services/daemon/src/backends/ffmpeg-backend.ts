import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { sha256File, type ContentAddressedStore } from "@ave/cas";
import {
  BlobRefSchema,
  EditorError,
  SourceAssetSchema,
  STILL_ONLY_SEQUENCE_RATE,
  StreamDescriptorSchema,
  editorFailure,
  type AcceptedEditPlan,
  type ArtifactRef,
  type BlobRef,
  type JobSnapshot,
  type Rational,
  type SourceAsset,
  type StreamDescriptor,
} from "@ave/contracts";
import {
  assertRenderablePreview,
  minimumH264Level,
  rationalAdd,
  rationalCompare,
  rationalSub,
  sha256Json,
} from "@ave/domain";
import { captionAssScript } from "./caption-ass.js";
import { captionFileText, deliveredCue as sharedDeliveredCue, rationalSeconds } from "../caption-text.js";
import { ffmpegOutputTimingArgs, isStillDemuxer } from "../media-flags.js";
import type {
  AnalysisArtifactsResult,
  ContactSheetData,
  DeterministicBackend,
  GeneratedShot,
  GenerateShot,
  ProbeAndIndexResult,
  RenderPlanResult,
} from "./deterministic-backend.js";

const execFileAsync = promisify(execFile);
const FRAME_TICK_FIELDS = new Set(["pts", "best_effort_timestamp", "duration", "pkt_duration"]);

export interface ProbeDocument {
  format: { duration?: string; start_time?: string; format_name?: string };
  streams: Array<{
    index: number;
    codec_type: string;
    codec_name?: string;
    profile?: string;
    time_base?: string;
    duration_ts?: number;
    start_pts?: number;
    avg_frame_rate?: string;
    width?: number;
    height?: number;
    sample_rate?: string;
    channels?: number;
    channel_layout?: string;
    color_space?: string;
    color_transfer?: string;
    color_primaries?: string;
    sample_aspect_ratio?: string;
    disposition?: Record<string, number>;
    tags?: Record<string, string>;
    side_data_list?: Array<{ side_data_type?: string; rotation?: number | string }>;
  }>;
  chapters?: unknown[];
}

interface SceneCutDocument {
  schemaVersion: "video.scene-cuts/v1";
  reportId: string;
  assetId: string;
  sourceSha256: string;
  indexSha256: string;
  ffmpegBuildHash: string;
  streamUid: string;
  rate: Rational | null;
  threshold: string;
  minGapSeconds: string;
  frameCount: number;
  truncated: boolean;
  cuts: Array<{ frameIndex: number; ptsTime: string; score: string; aligned: Rational }>;
  stats: { maxScore: string; meanScore: string };
}

interface WaveformDocument {
  schemaVersion: "video.waveform/v1";
  reportId: string;
  assetId: string;
  sourceSha256: string;
  indexSha256: string;
  streamUid: string;
  sampleRate: number;
  bucketMs: number;
  durationAnalyzedMs: string;
  truncated: boolean;
  buckets: string[];
}

export interface FfmpegTools {
  ffmpeg: string;
  ffprobe: string;
}

function deliveredCues(plan: AcceptedEditPlan) {
  const start = plan.outputRange?.start ?? { num: "0", den: "1" };
  return plan.subtitleOperations.map(cue => sharedDeliveredCue(cue, start, plan.outputRange?.duration))
    .filter(cue => cue !== null);
}

export class FfmpegBackend implements DeterministicBackend {
  readonly id = "ffmpeg" as const;
  private subtitleSupport?: Promise<boolean>;

  constructor(
    private readonly tools: FfmpegTools = {
      ffmpeg: process.env.AVE_FFMPEG ?? "ffmpeg",
      ffprobe: process.env.AVE_FFPROBE ?? "ffprobe",
    },
  ) {}

  async isAvailable(): Promise<boolean> {
    try {
      await this.run(this.tools.ffmpeg, ["-version"]);
      await this.run(this.tools.ffprobe, ["-version"]);
      return true;
    } catch {
      return false;
    }
  }

  async ffmpegVersion(): Promise<string | undefined> {
    try {
      const { stdout } = await this.run(this.tools.ffmpeg, ["-version"]);
      return stdout.split("\n")[0]?.trim();
    } catch {
      return undefined;
    }
  }

  burnInSubtitlesAvailable(): Promise<boolean> {
    this.subtitleSupport ??= Promise.all([
      this.run("fc-list", ["--version"]),
      this.run(this.tools.ffmpeg, ["-hide_banner", "-filters"]),
    ])
      .then(([, filters]) => /^\s*\S+\s+ass\s+V->V\s/m.test(filters.stdout))
      .catch(() => false);
    return this.subtitleSupport;
  }

  async probeAndIndex(input: {
    assetId: string;
    displayName: string;
    originalBlob: BlobRef;
    cas: ContentAddressedStore;
  }): Promise<ProbeAndIndexResult> {
    const source = input.cas.pathFor(input.originalBlob);
    const probed = await this.probe(source);
    const presentationIndex = await this.presentationIndex(input.originalBlob, source);
    const probeRef = await input.cas.writeJson(probed.document);
    const indexRef = await input.cas.writeJson({
      schemaVersion: "video.presentation-index/v2",
      sourceSha256: input.originalBlob.sha256,
      streams: probed.streams.map(({ streamIndex, streamUid, timeBase }) => ({
        streamIndex,
        streamUid,
        timeBase,
      })),
      frames: presentationIndex,
    });

    const constantRateStreamUids: string[] = [];
    for (const stream of probed.streams) {
      if (stream.kind !== "video" || !stream.averageRate) continue;
      const frames = (presentationIndex as Array<{ stream_index: number; pts?: string }>).filter(
        (f) => f.stream_index === stream.streamIndex,
      );
      const scale = BigInt(stream.timeBase.num) * BigInt(stream.averageRate.num);
      const step = BigInt(stream.timeBase.den) * BigInt(stream.averageRate.den);
      if (
        frames.length > 1 &&
        frames.every(
          (f, i) =>
            f.pts !== undefined &&
            (i === 0 || (BigInt(f.pts) - BigInt(frames[i - 1]!.pts!)) * scale === step),
        )
      ) {
        constantRateStreamUids.push(stream.streamUid);
      }
    }

    const proxy = await this.createProxy(source, input.cas);
    const asset = SourceAssetSchema.parse({
      assetId: input.assetId,
      original: input.originalBlob,
      displayName: input.displayName,
      streams: probed.streams,
      presentationIndex: indexRef,
      probe: probeRef,
      proxy,
      sourceNeverWritable: true,
    });
    return { asset, constantRateStreamUids };
  }

  async renderPlan(input: {
    job: JobSnapshot;
    plan: AcceptedEditPlan;
    generateShot?: GenerateShot;
    reviewedQa?: ArtifactRef;
    constantRate?: Rational;
    assets: Map<string, SourceAsset>;
    cas: ContentAddressedStore;
    signal: AbortSignal;
  }): Promise<RenderPlanResult> {
    const { job, plan, assets, cas, signal } = input;
    if (job.kind !== "preview" && job.kind !== "final") {
      editorFailure("CAPABILITY_UNAVAILABLE", "Not a render job");
    }
    const audioOnly = job.kind === "final" && plan.outputMedia === "audio";
    const withAudio = plan.includeAudio !== false;
    for (const op of [...plan.trimOperations, ...plan.audioOperations]) {
      const asset = assets.get(op.source.assetId);
      if (!asset || (await sha256File(cas.pathFor(asset.original))) !== asset.original.sha256) {
        editorFailure("ARTIFACT_HASH_MISMATCH", "A source changed before render");
      }
    }
    const firstAsset = assets.get(plan.trimOperations[0]!.source.assetId)!;

    const directory = await mkdtemp(path.join(tmpdir(), "ave-render-"));
    let outputBlob: BlobRef;
    let recipeSha256: string;
    let shot: GeneratedShot | undefined;
    let loudness: LoudnessReport | undefined;
    let h264Level: { authored: number; signalled: number } | undefined;
    let repair: { blob: BlobRef; width: number; height: number; patch: NonNullable<GeneratedShot["patch"]> } | undefined;
    const rate = plan.generationRequests[0]?.sampleFps ?? input.constantRate;
    try {
      const output = path.join(directory, "candidate.mp4");
      const generation = plan.generationRequests[0];
      if (generation) {
        assertRenderablePreview(plan);
        if (generation.patchRange && job.kind === "final") {
          if (!input.reviewedQa) editorFailure("QA_FAILED", "The reviewed repair is missing");
          const report = JSON.parse((await cas.readBytes(input.reviewedQa.blob)).toString("utf8")) as {
            planHash: string; repair?: NonNullable<typeof repair>; generation?: GeneratedShot["trace"];
          };
          const trace = report.generation;
          if (report.planHash !== plan.planHash || !report.repair?.patch || !trace ||
              trace.modelRevision !== generation.modelId || trace.seed !== Number(generation.seed) ||
              trace.maskHash !== generation.referenceManifestHash ||
              trace.promptHash !== sha256Json([generation.prompt, generation.negativePrompt])) {
            editorFailure("QA_FAILED", "The stored repair differs from the approved plan");
          }
          const blob = BlobRefSchema.parse(report.repair.blob);
          if (blob.sha256 !== trace.compositeHash || !await cas.verifyBlob(blob)) {
            editorFailure("ARTIFACT_HASH_MISMATCH", "The reviewed repair bytes have changed");
          }
          repair = { ...report.repair, blob };
          shot = { path: cas.pathFor(blob), width: repair.width, height: repair.height,
            patch: repair.patch, rate: generation.sampleFps, trace };
        } else {
          if (!input.generateShot) editorFailure("CAPABILITY_UNAVAILABLE", "This backend requires a VACE worker");
          shot = await input.generateShot(plan, directory, signal);
          if (shot.patch) {
            const blob = await cas.importFile(shot.path, "application/octet-stream");
            if (blob.sha256 !== shot.trace.compositeHash) editorFailure("ARTIFACT_HASH_MISMATCH", "Repair bytes have changed");
            repair = { blob, width: shot.width, height: shot.height, patch: shot.patch };
            shot.path = cas.pathFor(blob);
          }
        }
      }
      const rendered = await this.renderToFile(assets, firstAsset, plan, job.kind, output, cas, signal, rate, shot);
      recipeSha256 = rendered.recipeSha256;
      h264Level = rendered.h264Level;
      if (shot) {
        const control = path.join(directory, "trim-control.mp4");
        await this.renderToFile(assets, firstAsset, plan, job.kind, control, cas, signal, rate);
        const digest = async (file: string) => (await this.run(this.tools.ffmpeg, ["-v", "error", "-nostdin", "-i", file,
          "-map", "0:v:0", "-pix_fmt", "rgb24", "-f", "hash", "-hash", "sha256", "-"])).stdout.trim();
        if (await digest(output) === await digest(control)) editorFailure("QA_FAILED", "Encoded candidate matches the plain trim");
        const frames = JSON.parse((await this.run(this.tools.ffprobe, ["-v", "error", "-select_streams", "v:0",
          "-show_frames", "-show_streams", "-show_entries", "frame=best_effort_timestamp:stream=time_base", "-of", "json", output])).stdout);
        const [n, d] = String(frames.streams[0]?.time_base).split("/").map(BigInt);
        if (frames.frames.length !== (shot.patch?.sourceFrameCount ?? 9) || frames.frames.some((f: { best_effort_timestamp: number }, i: number) =>
          BigInt(f.best_effort_timestamp) * n! * BigInt(shot!.rate.num) !== BigInt(i) * d! * BigInt(shot!.rate.den))) {
          editorFailure("QA_FAILED", `Encoded candidate clock ${frames.streams[0]?.time_base} / PTS ${frames.frames.slice(0, 12).map((f: {best_effort_timestamp: number}) => f.best_effort_timestamp)} differs from the approved ${shot.rate.num}/${shot.rate.den} fps timeline`);
        }
      }
      this.throwIfCancelled(signal);
      // The delivery's sound is finished here, once: the mix is folded to the
      // authored channel count and then brought to the authored loudness, so the
      // number the QA reports is the number of the folded file. The preview is the
      // mix the operator is judging, so neither pass touches it.
      let delivered = output;
      if (job.kind === "final" && withAudio && (plan.outputLufs || plan.outputAudioChannels)) {
        const pass = await this.finishDeliveryAudio(
          output,
          path.join(directory, "delivery-audio.mp4"),
          { targetLufs: plan.outputLufs, channels: plan.outputAudioChannels },
          signal,
        );
        delivered = pass.path;
        loudness = pass.report;
      }
      outputBlob = await cas.importFile(delivered, audioOnly ? "audio/mp4" : "video/mp4");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }

    const probe = await this.probe(cas.pathFor(outputBlob));
    await this.verifyCandidateDecode(cas.pathFor(outputBlob), signal);

    let audioLoudness: { meanVolumeDb: string; maxVolumeDb: string } | null = null;
    if (probe.document.streams.some((s) => s.codec_type === "audio")) {
      const det = await this.run(this.tools.ffmpeg, [
        "-nostdin",
        "-v",
        "info",
        "-i",
        cas.pathFor(outputBlob),
        "-map",
        "0:a:0",
        "-af",
        "volumedetect",
        "-f",
        "null",
        "-",
      ]);
      const mean = /mean_volume:\s*(-?[0-9.]+) dB/.exec(det.stderr)?.[1];
      const max = /max_volume:\s*(-?[0-9.]+) dB/.exec(det.stderr)?.[1];
      if (mean && max) audioLoudness = { meanVolumeDb: mean, maxVolumeDb: max };
    }

    const audioProfile = withAudio
      ? [...assets.values()].flatMap((a) => a.streams).find((s) => s.kind === "audio")
      : undefined;
    // FilmCraft's `AudioSettings.channels`: an authored fold is what the delivered
    // stream must have, so it is checked instead of the source asset's own count —
    // a stereo source delivered as mono is a delivery, not a mismatch.
    const deliveredChannels = withAudio ? channelsOf(plan.outputAudioChannels, job.kind) : undefined;
    // A delivery without sound is checked against the one stream it should have.
    checkCandidate(
      probe.document,
      firstAsset,
      plan,
      job.kind,
      audioProfile,
      audioOnly,
      true,
      deliveredChannels,
    );

    // A file with no picture has nothing to show: the proxy is cut from the video
    // stream, so an audio-only delivery reviews through its QA (duration, loudness).
    const reviewProxy =
      job.kind === "final" && !audioOnly
        ? await this.createFinalReviewProxy(
            outputBlob,
            probe.document,
            cas,
            signal,
            plan.outputRate ?? rate,
          )
        : undefined;
    if (reviewProxy) {
      checkCandidate(
        (await this.probe(cas.pathFor(reviewProxy))).document,
        firstAsset,
        plan,
        "preview",
        audioProfile,
        false,
        false,
        // The proxy copies the candidate's sound, so a folded delivery reviews as
        // folded: checking it against the source's stereo would fail the proxy of
        // every mono delivery.
        deliveredChannels,
      );
      await this.verifyCandidateDecode(cas.pathFor(reviewProxy), signal);
    }

    const build = await this.run(this.tools.ffmpeg, ["-version"]);
    const qaBlob = await cas.writeJson({
      ffmpegBuildHash: createHash("sha256").update(build.stdout).digest("hex"),
      renderRecipeHash: recipeSha256,
      ...(shot ? { generation: shot.trace } : {}),
      ...(repair ? { repair } : {}),
      ...(loudness ? { loudness } : {}),
      ...(h264Level ? { h264Level } : {}),
      ...(deliveredChannels === undefined
        ? {}
        : {
            audioChannels: {
              authored: deliveredChannels,
              delivered:
                probe.document.streams.find((stream) => stream.codec_type === "audio")?.channels ?? null,
            },
          }),
      planHash: plan.planHash,
      reportId: job.jobId,
      subjectHash: outputBlob.sha256,
      reviewProxyHash: reviewProxy?.sha256,
      revision: job.candidateRevision,
      thresholdsVersion: "deterministic-v1",
      audioLoudness,
      gates: [
        {
          gate: "G4",
          status: "passed",
          checks: [
            { name: "full_decode", status: "passed" },
            { name: "ffprobe", status: "passed" },
          ],
        },
        {
          gate: "G5",
          status: "manual_required",
          checks: [{ name: "human_review", status: "manual_required" }],
        },
      ],
      probe: probe.document,
    });
    this.throwIfCancelled(signal);

    const base: ArtifactRef = {
      artifactId: `${job.jobId}:candidate`,
      projectId: job.projectId,
      jobId: job.jobId,
      revision: job.revision,
      kind: "candidate",
      blob: outputBlob,
    };
    return {
      candidate: base,
      qa: { ...base, artifactId: `${job.jobId}:qa`, kind: "qa", blob: qaBlob },
      ...(reviewProxy
        ? {
            reviewProxy: {
              ...base,
              artifactId: `${job.jobId}:review-proxy`,
              kind: "proxy",
              blob: reviewProxy,
            },
          }
        : {}),
    };
  }

  async deliverExport(input: {
    job: JobSnapshot;
    plan: AcceptedEditPlan;
    candidate: ArtifactRef;
    qa: ArtifactRef;
    cas: ContentAddressedStore;
    signal: AbortSignal;
  }): Promise<{ output: ArtifactRef; manifest: ArtifactRef }> {
    const { job, plan, candidate, qa, cas, signal } = input;
    const report = JSON.parse((await cas.readBytes(qa.blob)).toString("utf8")) as {
      subjectHash?: string;
      revision?: string;
      reportId?: string;
      ffmpegBuildHash?: string;
      renderRecipeHash?: string | null;
      generation?: GeneratedShot["trace"];
      gates?: Array<{ gate: string; status: string }>;
      probe?: { streams?: unknown[] };
    };
    if (
      report.subjectHash !== candidate.blob.sha256 ||
      report.revision !== candidate.revision ||
      report.reportId !== candidate.jobId ||
      !report.gates?.some((g) => g.gate === "G4" && g.status === "passed")
    ) {
      editorFailure("QA_FAILED", "Report does not cover the reviewed output");
    }
    if (
      !(await cas.has(candidate.blob)) ||
      (await sha256File(cas.pathFor(candidate.blob))) !== candidate.blob.sha256
    ) {
      editorFailure("ARTIFACT_HASH_MISMATCH", "Reviewed bytes changed before delivery");
    }

    // FilmCraft's `caption_sidecar`: the cue list leaves as its own file next to
    // the delivery, timed on the delivered clock (the export range rebases and
    // crops the cues exactly like the picture).
    const sidecarCues = plan.outputCaptionSidecar
      ? deliveredCues(plan)
      : [];
    const sidecarText = plan.outputCaptionSidecar
      ? captionFileText(
          sidecarCues.map((cue) => ({
            startSeconds: rationalSeconds(cue.range.start),
            endSeconds: rationalSeconds(cue.range.start) + rationalSeconds(cue.range.duration),
            text: cue.text,
          })),
          plan.outputCaptionSidecar,
        )
      : null;
    const sidecarBlob = sidecarText
      ? await cas.writeBytes(
          new TextEncoder().encode(sidecarText),
          plan.outputCaptionSidecar === "vtt" ? "text/vtt" : "application/x-subrip",
        )
      : null;
    if (plan.outputCaptionSidecar && !sidecarText) {
      editorFailure("CAPABILITY_UNAVAILABLE", "A caption sidecar needs at least one delivered cue");
    }

    const outputBlob = plan.outputMedia === "audio"
      ? { ...candidate.blob, mediaType: "audio/mp4" }
      : candidate.blob;
    const manifestBlob = await cas.writeJson({
      exportId: job.jobId,
      output: outputBlob,
      sourceManifestHash: plan.baseAssetManifestHash,
      revision: candidate.revision,
      planHash: plan.planHash,
      ffmpegBuildHash: report.ffmpegBuildHash,
      renderRecipeHash: report.renderRecipeHash ?? null,
      modelRuns: report.generation ? [report.generation] : [],
      maskLineageRoots: report.generation ? [report.generation.maskHash] : [],
      encoding: report.probe?.streams ?? [],
      qaReport: report,
      ...(sidecarBlob && plan.outputCaptionSidecar
        ? { captionSidecar: { format: plan.outputCaptionSidecar, blob: sidecarBlob } }
        : {}),
      approvalId: job.approvalId,
      segments: plan.trimOperations.map((op) => ({
        opId: op.opId,
        trackId: op.trackId,
        assetId: op.source.assetId,
        assetContentHash: op.source.assetContentHash,
        streamUid: op.source.streamUid,
        sourceRange: op.sourceRange,
        recordRange: op.recordRange,
        fadeIn: op.fadeIn,
        fadeOut: op.fadeOut,
        overlayX: op.overlayX,
        overlayY: op.overlayY,
      })),
      transitions: plan.transitionOperations.map((tr) => ({
        opId: tr.opId,
        leftClipId: tr.leftClipId,
        rightClipId: tr.rightClipId,
        kind: tr.kind,
        duration: tr.duration,
      })),
      transforms: plan.transformOperations.map((tr) => ({
        opId: tr.opId,
        clipId: tr.clipId,
        crop: tr.crop,
        scale: tr.scale,
        rotationDegrees: tr.rotationDegrees,
      })),
      subtitleCues: plan.subtitleOperations.map((cue) => ({
        opId: cue.opId,
        cueId: cue.cueId,
        range: cue.range,
        mode: cue.mode,
      })),
      audioOperations: plan.audioOperations.map((op) => ({
        opId: op.opId,
        clipId: op.clipId,
        assetId: op.source.assetId,
        assetContentHash: op.source.assetContentHash,
        sourceRange: op.sourceRange,
        gainMilli: op.gainMilli,
        mute: op.mute,
        fadeIn: op.fadeIn,
        fadeOut: op.fadeOut,
      })),
    });
    this.throwIfCancelled(signal);

    const output: ArtifactRef = {
      ...candidate,
      jobId: job.jobId,
      artifactId: `${job.jobId}:export`,
      kind: "export",
      blob: outputBlob,
    };
    const manifest: ArtifactRef = {
      ...output,
      artifactId: `${job.jobId}:manifest`,
      kind: "manifest",
      blob: manifestBlob,
    };
    const captions: ArtifactRef | undefined = sidecarBlob
      ? { ...output, artifactId: `${job.jobId}:captions`, kind: "captions", blob: sidecarBlob }
      : undefined;
    return { output, manifest, ...(captions ? { captions } : {}) };
  }

  async analyzeAsset(input: {
    job: JobSnapshot;
    asset: SourceAsset;
    cas: ContentAddressedStore;
    rate: string;
    signal: AbortSignal;
  }): Promise<AnalysisArtifactsResult> {
    const { job, asset, cas, rate, signal } = input;
    if ((await sha256File(cas.pathFor(asset.original))) !== asset.original.sha256) {
      editorFailure("ARTIFACT_HASH_MISMATCH", "Source changed before analysis");
    }
    this.throwIfCancelled(signal);

    const scene = await this.sceneCutReport(asset, job.jobId, cas, signal);
    this.throwIfCancelled(signal);
    const waveform = await this.waveformReport(asset, job.jobId, cas, signal);
    this.throwIfCancelled(signal);

    const reportBlob = await cas.writeJson({
      schemaVersion: "video.analysis/v1",
      reportId: job.jobId,
      assetId: asset.assetId,
      sourceSha256: asset.original.sha256,
      indexSha256: asset.presentationIndex.sha256,
      rate,
      sceneCuts: {
        artifactId: `${job.jobId}:scenecuts`,
        sha256: scene.blob.sha256,
        threshold: scene.doc.threshold,
        cutCount: scene.doc.cuts.length,
        truncated: scene.doc.truncated,
      },
      waveform: waveform
        ? {
            artifactId: `${job.jobId}:waveform`,
            sha256: waveform.blob.sha256,
            bucketMs: waveform.doc.bucketMs,
            bucketCount: waveform.doc.buckets.length,
            truncated: waveform.doc.truncated,
          }
        : null,
    });
    this.throwIfCancelled(signal);

    return {
      analysisQa: {
        artifactId: `${job.jobId}:analysis`,
        projectId: job.projectId,
        jobId: job.jobId,
        revision: job.revision,
        kind: "qa",
        blob: reportBlob,
      },
      sceneCuts: {
        artifactId: `${job.jobId}:scenecuts`,
        projectId: job.projectId,
        jobId: job.jobId,
        revision: job.revision,
        kind: "scenecuts",
        blob: scene.blob,
      },
      ...(waveform
        ? {
            waveform: {
              artifactId: `${job.jobId}:waveform`,
              projectId: job.projectId,
              jobId: job.jobId,
              revision: job.revision,
              kind: "waveform",
              blob: waveform.blob,
            },
          }
        : {}),
      units: 1 + (waveform ? 1 : 0),
    };
  }

  async contactSheet(input: {
    asset: SourceAsset;
    maxTiles: number;
    cas: ContentAddressedStore;
    signal: AbortSignal;
  }): Promise<ContactSheetData> {
    const { asset, maxTiles, cas, signal } = input;
    if ((await sha256File(cas.pathFor(asset.original))) !== asset.original.sha256) {
      editorFailure("ARTIFACT_HASH_MISMATCH", "Source changed before contact sheet");
    }
    const indexDoc = (await cas.readJson<{
      streams: Array<{ streamIndex: number; streamUid: string; timeBase: { num: string; den: string } }>;
      frames: Array<{ stream_index: number; media_type: string; pts?: string }>;
    }>(asset.presentationIndex));
    const video = asset.streams.find((s) => s.kind === "video");
    if (!video) editorFailure("CAPABILITY_UNAVAILABLE", "The asset has no video stream");
    const frames = indexDoc.frames.filter(
      (f) => f.stream_index === video.streamIndex && f.media_type === "video",
    );
    if (!frames.length) editorFailure("CAPABILITY_UNAVAILABLE", "The video stream has no indexed frames");
    const streamClock = indexDoc.streams.find((s) => s.streamUid === video.streamUid)!;
    const base = { num: BigInt(streamClock.timeBase.num), den: BigInt(streamClock.timeBase.den) };
    const tiles = Math.max(1, Math.min(maxTiles, frames.length, 36));
    const columns = Math.ceil(Math.sqrt(tiles));
    const rows = Math.ceil(tiles / columns);
    const tileW = 320;
    const tileH = Math.max(1, Math.round((tileW * (video.height ?? 180)) / (video.width ?? 320)));
    const ordinals: number[] = [];
    for (let i = 0; i < tiles; i++) ordinals.push(Math.floor((i * frames.length) / tiles));
    while (ordinals.length < columns * rows) ordinals.push(ordinals[ordinals.length - 1]!);
    const tileSeconds = ordinals.slice(0, tiles).map((o) => {
      const pts = BigInt(frames[o]?.pts ?? "0");
      return (Number(pts * base.num) / Number(base.den)).toFixed(6);
    });
    const select = ordinals.map((o) => `eq(n,${o})`).join("+");
    const directory = await mkdtemp(path.join(tmpdir(), "ave-contact-"));
    try {
      const output = path.join(directory, "sheet.jpg");
      await this.spawnChecked(
        this.tools.ffmpeg,
        [
          "-nostdin",
          "-v",
          "error",
          "-xerror",
          "-i",
          cas.pathFor(asset.original),
          "-vf",
          `select='${select}',scale=${tileW}:${tileH}:force_original_aspect_ratio=decrease,pad=${tileW}:${tileH}:(ow-iw)/2:(oh-ih)/2,setsar=1,tile=${columns}x${rows}`,
          "-frames:v",
          "1",
          "-q:v",
          "4",
          output,
        ],
        signal,
      );
      const blob = await cas.importFile(output, "image/jpeg");
      return {
        columns,
        rows,
        tiles,
        tileWidth: tileW,
        tileHeight: tileH,
        tileSourceSeconds: tileSeconds,
        blob,
      };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  async previewFrames(input: {
    candidate: ArtifactRef;
    maxTiles: number;
    cas: ContentAddressedStore;
    signal: AbortSignal;
  }): Promise<ContactSheetData> {
    const { candidate, maxTiles, cas, signal } = input;
    const sourcePath = cas.pathFor(candidate.blob);
    if ((await sha256File(sourcePath)) !== candidate.blob.sha256) {
      editorFailure("ARTIFACT_HASH_MISMATCH", "Candidate bytes changed before storyboard");
    }
    const probed = await this.probe(sourcePath);
    const video = probed.document.streams.find((s) => s.codec_type === "video");
    if (!video) editorFailure("CAPABILITY_UNAVAILABLE", "The candidate has no video stream");
    const durationSec = Number(probed.document.format.duration ?? "0");
    if (!(durationSec > 0)) {
      editorFailure("CAPABILITY_UNAVAILABLE", "The candidate has no measurable duration");
    }
    const tiles = Math.max(1, Math.min(maxTiles, 36, Math.floor(durationSec)));
    const fps = tiles / durationSec;
    const columns = Math.ceil(Math.sqrt(tiles));
    const rows = Math.ceil(tiles / columns);
    const tileW = 320;
    const tileH = Math.max(1, Math.round((tileW * (video.height ?? 180)) / (video.width ?? 320)));
    const directory = await mkdtemp(path.join(tmpdir(), "ave-frames-"));
    try {
      const output = path.join(directory, "frames.jpg");
      await this.spawnChecked(
        this.tools.ffmpeg,
        [
          "-nostdin",
          "-v",
          "error",
          "-xerror",
          "-i",
          sourcePath,
          "-vf",
          `fps=${fps.toFixed(6)},scale=${tileW}:${tileH}:force_original_aspect_ratio=decrease,pad=${tileW}:${tileH}:(ow-iw)/2:(oh-ih)/2,setsar=1,tile=${columns}x${rows}`,
          "-frames:v",
          "1",
          "-q:v",
          "4",
          output,
        ],
        signal,
      );
      const blob = await cas.importFile(output, "image/jpeg");
      const tileSourceSeconds: string[] = [];
      for (let i = 0; i < tiles; i++) tileSourceSeconds.push(((i + 0.5) / fps).toFixed(6));
      return {
        columns,
        rows,
        tiles,
        tileWidth: tileW,
        tileHeight: tileH,
        tileSourceSeconds,
        blob,
      };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async probe(
    source: string,
  ): Promise<{ document: ProbeDocument; streams: StreamDescriptor[] }> {
    const { stdout } = await this.run(this.tools.ffprobe, [
      "-v",
      "error",
      "-show_format",
      "-show_streams",
      "-show_chapters",
      "-of",
      "json",
      source,
    ]);
    const document = JSON.parse(stdout) as ProbeDocument;
    // A picture read by an image demuxer has no duration of its own: it runs for
    // as long as the clip that placed it says. Marking it here means no client has
    // to re-derive still-ness from a codec name or a missing format duration.
    const stillImport = isStillDemuxer(document.format.format_name);
    const streams = document.streams.map((stream) => {
      if (!stream.time_base || !/^[1-9][0-9]*\/[1-9][0-9]*$/.test(stream.time_base)) {
        editorFailure("PLAN_SEMANTIC_INVALID", "The imported stream has no positive time base");
      }
      const rotation = stream.side_data_list?.find((entry) => entry.rotation !== undefined)?.rotation;
      return StreamDescriptorSchema.parse({
        streamUid: `stream:${stream.index}`,
        streamIndex: stream.index,
        kind: stream.codec_type,
        codec: stream.codec_name ?? "unknown",
        codecProfile: stream.profile,
        timeBase: parseRational(stream.time_base ?? "1/1"),
        // An image demuxer always reports 25 fps for a lone picture: that is the
        // reader's default frame step, not a rate the file authored, so a still
        // carries no rate at all. The picture is looped at the sequence grid
        // instead, and `still` is what every client switches on.
        averageRate:
          stillImport || !stream.avg_frame_rate || stream.avg_frame_rate === "0/0"
            ? undefined
            : parseRational(stream.avg_frame_rate),
        width: stream.width,
        height: stream.height,
        sampleRate: stream.sample_rate ? Number(stream.sample_rate) : undefined,
        channels: stream.channels,
        channelLayout: stream.channel_layout,
        language: stream.tags?.language,
        disposition: stream.disposition ?? {},
        color: compactRecord({
          space: stream.color_space,
          transfer: stream.color_transfer,
          primaries: stream.color_primaries,
        }),
        sampleAspectRatio: stream.sample_aspect_ratio,
        rotation: rotation === undefined ? undefined : String(rotation),
        still: stillImport && stream.codec_type === "video" ? true : undefined,
      });
    });
    if (!streams.some((stream) => stream.kind === "video" || stream.kind === "audio")) {
      editorFailure(
        "PLAN_SEMANTIC_INVALID",
        "The imported file has no supported audio or video stream",
      );
    }
    return { document, streams };
  }

  private async presentationIndex(original: BlobRef, sourcePath: string): Promise<unknown[]> {
    const { stdout } = await this.run(
      this.tools.ffprobe,
      [
        "-v",
        "error",
        "-show_frames",
        "-show_entries",
        // FFprobe 4.x rejects an empty frame_side_data section selector. Decoded
        // side data remains optional and display-geometry checks fail closed.
        "frame=stream_index,media_type,key_frame,pts,best_effort_timestamp,duration,pkt_duration",
        "-of",
        "json",
        sourcePath,
      ],
      { maxBuffer: 64 * 1024 * 1024 },
    );
    void original;
    return parsePresentationFrames(stdout);
  }

  private async createProxy(source: string, cas: ContentAddressedStore): Promise<BlobRef> {
    const directory = await mkdtemp(path.join(tmpdir(), "ave-proxy-"));
    const output = path.join(directory, "proxy.mp4");
    try {
      await this.run(this.tools.ffmpeg, [
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-y",
        "-i",
        source,
        "-map",
        "0:v:0",
        "-vf",
        "scale='min(640,iw)':-2",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "27",
        "-pix_fmt",
        "yuv420p",
        "-an",
        "-movflags",
        "+faststart",
        output,
      ]);
      return await cas.importFile(output, "video/mp4");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async createFinalReviewProxy(
    candidate: BlobRef,
    probe: ProbeDocument,
    cas: ContentAddressedStore,
    signal: AbortSignal,
    rate?: Rational,
  ): Promise<BlobRef> {
    const clock = probe.streams.find((stream) => stream.codec_type === "video")?.time_base;
    if (!clock || !/^[1-9][0-9]*\/[1-9][0-9]*$/.test(clock)) {
      editorFailure("QA_FAILED", "Missing video time base for review proxy");
    }
    const directory = await mkdtemp(path.join(tmpdir(), "ave-review-"));
    try {
      const output = path.join(directory, "review.mp4");
      await this.spawnChecked(
        this.tools.ffmpeg,
        [
          "-nostdin",
          "-v",
          "error",
          "-xerror",
          "-i",
          cas.pathFor(candidate),
          "-map",
          "0:v:0",
          "-map",
          "0:a:0?",
          "-vf",
          "scale=640:360:force_original_aspect_ratio=decrease,pad=640:360:(ow-iw)/2:(oh-ih)/2,setsar=1",
          ...(await ffmpegOutputTimingArgs(this.tools.ffmpeg, rate ? "cfr" : "vfr")),
          "-enc_time_base:v",
          rate ? rate.den + "/" + rate.num : clock,
          ...(rate ? ["-r:v", rate.num + "/" + rate.den] : []),
          "-c:v",
          "libx264",
          "-crf",
          "27",
          "-pix_fmt",
          "yuv420p",
          "-c:a",
          "copy",
          "-movie_timescale",
          "48000",
          "-movflags",
          "+faststart",
          output,
        ],
        signal,
      );
      return await cas.importFile(output, "video/mp4");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private repairFilter(
    shot: GeneratedShot,
    filters: string[],
    input: number,
    stream: number,
    generatedInput: number,
  ): string {
    const { firstFrame, sourceFrameCount } = shot.patch!;
    const endFrame = firstFrame + shot.trace.sourcePts.length;
    if (!Number.isSafeInteger(firstFrame) || firstFrame < 0 ||
        !Number.isSafeInteger(sourceFrameCount) || endFrame > sourceFrameCount) {
      editorFailure("QA_FAILED", "The approved repair falls outside the source");
    }
    const before = firstFrame > 0;
    const after = endFrame < sourceFrameCount;
    if (before && after) filters.push(`[${input}:${stream}]split[repair_before_source][repair_after_source]`);
    const pieces: string[] = [];
    if (before) {
      const source = after ? "[repair_before_source]" : `[${input}:${stream}]`;
      filters.push(`${source}trim=end_frame=${firstFrame},setpts=PTS-STARTPTS,format=yuv420p[repair_before]`);
      pieces.push("[repair_before]");
    }
    filters.push(`[${generatedInput}:v:0]setpts=PTS-STARTPTS,format=yuv420p[repair_patch]`);
    pieces.push("[repair_patch]");
    if (after) {
      const source = before ? "[repair_after_source]" : `[${input}:${stream}]`;
      filters.push(`${source}trim=start_frame=${endFrame},setpts=PTS-STARTPTS,format=yuv420p[repair_after]`);
      pieces.push("[repair_after]");
    }
    const timeBase = `${shot.rate.den}/${shot.rate.num}`;
    const joined = pieces.length > 1 ? `concat=n=${pieces.length}:v=1:a=0,` : "";
    return `${pieces.join("")}${joined}settb=${timeBase},setpts=N`;
  }


  /**
   * One chain per segment: the source window (trim, freeze, reverse, speed), the
   * conforming `fps` stage, the crop/rotate, the fades and the frame fit, plus the
   * matching sound chain (or silence) for the mix. Everything a segment contributes
   * to the filtergraph is decided here; the tracks above only join the pieces.
   */
  private segmentChains(input: {
    plan: AcceptedEditPlan;
    assets: Map<string, SourceAsset>;
    cas: ContentAddressedStore;
    ops: AcceptedEditPlan["trimOperations"];
    transformOps: Map<string, AcceptedEditPlan["transformOperations"][number]>;
    audioOps: Map<string, AcceptedEditPlan["audioOperations"][number]>;
    trackTarget: Map<string, { width: number; height: number }>;
    segGeo: Array<{ width: number; height: number }>;
    gridRate: Rational | undefined;
    sourceTimeBase: string;
    shot?: GeneratedShot;
    generatedIndex: number;
    audioInput: Map<string, number>;
    audioProfile: StreamDescriptor | undefined;
    audioOnly: boolean;
    withAudio: boolean;
    speeds: Map<string, Rational>;
    speedText: (clipId: string) => number;
    atempoChain: (speed: number) => string;
  }): { filters: string[]; audioSegments: number[] } {
    const {
      plan,
      assets,
      cas,
      ops,
      transformOps,
      audioOps,
      trackTarget,
      segGeo,
      gridRate,
      sourceTimeBase,
      shot,
      generatedIndex,
      audioInput,
      audioProfile,
      audioOnly,
      withAudio,
      speeds,
      speedText,
      atempoChain,
    } = input;
    const filters: string[] = [];
    const audioSegments: number[] = [];
ops.forEach((op, i) => {
  const asset = assets.get(op.source.assetId)!;
  const video = asset.streams.find(
    (s) => s.streamUid === op.source.streamUid && s.kind === "video",
  );
  if (!video) editorFailure("CAPABILITY_UNAVAILABLE", `Segment ${i} has no video stream`);
  const range = `start=${rationalSecondsPrecise(op.sourceRange.start)}:duration=${rationalSecondsPrecise(op.sourceRange.duration)}`;
  const speed = speedText(op.clipId);
  // FilmCraft's `TrackItem.frame_hold`: the segment shows one media frame while
  // the sound keeps reading its window. One frame is cut at the held time and
  // cloned over the rest of the slot, so the segment is exactly as long as the
  // plan says — QA compares the encoded stream with that number.
  let vchain = shot?.patch ? this.repairFilter(shot, filters, i, video.streamIndex, generatedIndex)
    : shot ? "[" + generatedIndex + ":v:0]setpts=PTS-STARTPTS"
    : op.frameHold
      ? freezeChain(i, video.streamIndex, op, gridRate ?? null)
      : `[${i}:${video.streamIndex}]trim=${range},setpts=PTS-STARTPTS`;
  // FilmCraft's `TrackItem.reverse`: the same source window, played from its
  // end. `reverse` buffers the segment before it can emit a frame, so the
  // domain caps the length; it sits before the speed stage, which then plays
  // that backwards window inside the slot the plan declared.
  if (!shot && op.reverse && !op.frameHold) vchain += ",reverse";
  // A 2x segment consumed twice the source above; dividing the timestamps back
  // plays that window inside the slot the plan declared.
  if (!shot && speed !== 1 && !op.frameHold) {
    vchain += `,setpts=(PTS-STARTPTS)/${speed.toFixed(6)}`;
  }
  // Conform every segment to the sequence frame grid before concatenation:
  // the concat filter keeps whatever rate each input carries, so a 25 fps
  // sequence with a 30 fps (or VFR) segment would otherwise drift off the
  // durations the approved plan declares.
  // A still is generated at the grid rate already, so it never needs the
  // conforming `fps` stage a real clip gets. A re-timed segment does: dividing
  // the timestamps leaves the frames denser than the grid, and without this the
  // encoder would have to guess how many to keep.
  const segmentRate = video.still ? gridRate ?? null : video.averageRate ?? null;
  if (
    gridRate &&
    (speed !== 1 ||
      !segmentRate ||
      segmentRate.num !== gridRate.num ||
      segmentRate.den !== gridRate.den)
  ) {
    vchain += `,fps=${gridRate.num}/${gridRate.den}`;
  }
  vchain += transformFilterChain(video, transformOps.get(op.clipId));
  const vDurSec = Number(rationalSecondsPrecise(op.recordRange.duration));
  // A fade on the main track dims its picture to black; a fade on an upper
  // track has to *disappear*, so it ramps alpha instead (FilmCraft's opacity
  // effect on an overlay clip). Alpha ramps need an alpha format first.
  const overlayFade = op.trackId !== "v1";
  if (overlayFade) vchain += ",format=yuva420p";
  if (op.fadeIn) {
    const d = Number(rationalSecondsPrecise(op.fadeIn));
    vchain += `,fade=t=in:st=0:d=${d.toFixed(6)}${overlayFade ? ":alpha=1" : ""}`;
  }
  if (op.fadeOut) {
    const d = Number(rationalSecondsPrecise(op.fadeOut));
    vchain += `,fade=t=out:st=${Math.max(0, vDurSec - d).toFixed(6)}:d=${d.toFixed(6)}${overlayFade ? ":alpha=1" : ""}`;
  }
  const geo = segGeo[i]!;
  const tt = trackTarget.get(op.trackId)!;
  if (tt.width && tt.height && (geo.width !== tt.width || geo.height !== tt.height)) {
    vchain += `,scale=${tt.width}:${tt.height}:force_original_aspect_ratio=decrease,pad=${tt.width}:${tt.height}:(ow-iw)/2:(oh-ih)/2`;
  }
  vchain += `,setsar=1,settb=${sourceTimeBase}[vs${i}]`;
  // An audio-only file has no picture: FFmpeg refuses a filtergraph whose video
  // output is unconnected, so the branch is not built at all.
  if (!audioOnly) filters.push(vchain);

  if (op.trackId !== "v1" || !withAudio) return;
  const audioOp = audioOps.get(op.clipId);
  const audioAsset = audioOp ? assets.get(audioOp.source.assetId)! : asset;
  const audioIdx =
    audioOp && audioOp.source.assetId !== op.source.assetId
      ? audioInput.get(audioOp.source.assetId)!
      : i;
  const audioRange = audioOp
    ? `start=${rationalSecondsPrecise(audioOp.sourceRange.start)}:duration=${rationalSecondsPrecise(audioOp.sourceRange.duration)}`
    : range;
  const audio = audioAsset.streams.filter((s) => s.kind === "audio");
  if (audio.length > 1) editorFailure("CAPABILITY_UNAVAILABLE", "At most one audio stream per asset");
  const stream = audioOp ? audio.find((a) => a.streamUid === audioOp.source.streamUid) : audio[0];
  if (stream) {
    if (stream.channels !== audioProfile?.channels) {
      editorFailure("CAPABILITY_UNAVAILABLE", "Mixed audio channel counts require an explicit mix");
    }
    audioSegments.push(i);
    let chain = `[${audioIdx}:${stream.streamIndex}]aresample=48000,atrim=${audioRange},asetpts=PTS-STARTPTS`;
    // The sound turns around with the picture; the flag lives on the trim.
    if (op.reverse) chain += ",areverse";
    // The sound is re-timed with it, so a sped-up clip keeps its slot: `atempo`
    // changes duration without changing pitch.
    if (speed !== 1) chain += atempoChain(speed);
    if (audioOp) {
      const gainDb = audioOp.mute ? "-inf" : (Number(audioOp.gainMilli) / 1000).toFixed(3);
      chain += `,volume=${gainDb}dB`;
      const durSec = Number(rationalSecondsPrecise(op.recordRange.duration));
      if (audioOp.fadeIn) {
        const d = Number(rationalSecondsPrecise(audioOp.fadeIn));
        chain += `,afade=t=in:st=0:d=${d.toFixed(6)}`;
      }
      if (audioOp.fadeOut) {
        const d = Number(rationalSecondsPrecise(audioOp.fadeOut));
        chain += `,afade=t=out:st=${Math.max(0, durSec - d).toFixed(6)}:d=${d.toFixed(6)}`;
      }
    }
    filters.push(`${chain}[as${i}]`);
  } else if (audioProfile) {
    const layout =
      audioProfile.channels === 1 ? "mono" : audioProfile.channels === 2 ? "stereo" : undefined;
    if (!layout) editorFailure("CAPABILITY_UNAVAILABLE", "Silent segments require a mono or stereo mix");
    audioSegments.push(i);
    filters.push(
      `anullsrc=r=48000:cl=${layout},atrim=duration=${rationalSecondsPrecise(op.recordRange.duration)},asetpts=PTS-STARTPTS[as${i}]`,
    );
  }
});
    return { filters, audioSegments };
  }

  private async renderToFile(
    assets: Map<string, SourceAsset>,
    firstAsset: SourceAsset,
    plan: AcceptedEditPlan,
    kind: "preview" | "final",
    output: string,
    cas: ContentAddressedStore,
    signal: AbortSignal,
    rate?: Rational,
    shot?: GeneratedShot,
  ): Promise<{ recipeSha256: string; h264Level?: { authored: number; signalled: number } }> {
    assertRenderablePreview(plan);
    if (plan.deterministicBackendId !== "ffmpeg") {
      editorFailure("CAPABILITY_UNAVAILABLE", "The approved backend is unavailable");
    }
    const cues = deliveredCues(plan);
    if (
      cues.some((c) => c.mode === "burn-in") &&
      !(await this.burnInSubtitlesAvailable())
    ) {
      editorFailure(
        "CAPABILITY_UNAVAILABLE",
        "Burn-in subtitles require the FFmpeg ass filter and fontconfig fonts. Use metadata subtitles on this host.",
      );
    }

    const ops = plan.trimOperations;
    const first = ops[0]!;
    const firstVideo = firstAsset.streams.find(
      (s) => s.streamUid === first.source.streamUid && s.kind === "video",
    );
    if (!firstVideo) editorFailure("CAPABILITY_UNAVAILABLE", "The first trim has no video stream");

    const transformOps = new Map(plan.transformOperations.map((t) => [t.clipId, t]));
    const segGeo = ops.map((op) => {
      const asset = assets.get(op.source.assetId)!;
      const video = asset.streams.find(
        (s) => s.streamUid === op.source.streamUid && s.kind === "video",
      );
      if (!video) editorFailure("CAPABILITY_UNAVAILABLE", "A trim has no video stream");
      return segmentGeometry(video, transformOps.get(op.clipId));
    });

    const trackTarget = new Map<string, { width: number; height: number }>();
    for (const op of ops) {
      if (!trackTarget.has(op.trackId)) trackTarget.set(op.trackId, segGeo[ops.indexOf(op)]!);
    }

    // A still holds one picture: it has no frame rate and no duration of its own,
    // so its segment is built by looping the picture at the sequence grid for as
    // long as the plan says. FilmCraft states the same rule as "a still runs for
    // Settings ▸ Timeline ▸ Still Image Default Duration".
    const stillOf = (op: (typeof ops)[number]) => {
      const asset = assets.get(op.source.assetId)!;
      const video = asset.streams.find(
        (s) => s.streamUid === op.source.streamUid && s.kind === "video",
      );
      return video?.still ? video : undefined;
    };
    const hasStill = ops.some((op) => stillOf(op));
    // The grid is what every segment is conformed to and what the program is
    // encoded at, in this order: the rate the operator authored on the sequence
    // (FilmCraft's `SequenceSettings.frame_rate`), the rate the first clip brings,
    // and — for a plan that is nothing but stills — the shared still grid the
    // workbench laid it out on.
    const gridRate = plan.sequenceRate ?? rate ?? (hasStill ? STILL_ONLY_SEQUENCE_RATE : undefined);
    if (hasStill && !gridRate) editorFailure("CAPABILITY_UNAVAILABLE", "A still segment needs a frame grid");

    // Every segment is put on one time base before it can meet `concat` or
    // `xfade`: `setpts` keeps the source time base and `concat` re-bases its
    // output, so a mixed hard-cut/dissolve track would otherwise hand `xfade`
    // two different time bases and FFmpeg refuses to configure it. A still's
    // container time base is the image reader's own guess, so a still-led plan
    // takes the grid's time base instead.
    const sourceTimeBase = stillOf(first) && gridRate
      ? `${gridRate.den}/${gridRate.num}`
      : `${firstVideo.timeBase.num}/${firstVideo.timeBase.den}`;

    const args = ["-v", "error", "-xerror", "-nostdin"];
    const filters: string[] = [];
    // FilmCraft's `h264_level`, as the pair the QA report stores: what the plan
    // authored and what the stream actually declares (a too-low level is raised).
    let h264Level: { authored: number; signalled: number } | undefined;
    const audioOps = new Map(plan.audioOperations.map((op) => [op.clipId, op]));
    // FilmCraft's `TrackItem.speed`, per clip: the picture and its sound are both
    // played back in the timeline slot, so `sourceRange` is the media consumed.
    const speeds = new Map(
      plan.trimOperations.map((op) => [op.clipId, op.speed ?? { num: "1", den: "1" }]),
    );
    const speedText = (clipId: string) => {
      const speed = speeds.get(clipId) ?? { num: "1", den: "1" };
      return Number(speed.num) / Number(speed.den);
    };
    /** `atempo` takes 0.5…2 in one stage; outside that it is chained. */
    const atempoChain = (speed: number): string => {
      if (!Number.isFinite(speed) || speed <= 0) return "";
      const stages: string[] = [];
      let left = speed;
      while (left > 2) {
        stages.push("atempo=2");
        left /= 2;
      }
      while (left < 0.5) {
        stages.push("atempo=0.5");
        left /= 0.5;
      }
      stages.push(`atempo=${Number(left.toFixed(6))}`);
      return `,${stages.join(",")}`;
    };
    // Default: the mixed program goes to the encoder untouched.
    let audioOut = "[acat]";
    const audioProfile = [...assets.values()].flatMap((a) => a.streams).find((s) => s.kind === "audio");
    // FilmCraft's `ExportSettings.include_audio`: a delivery without sound has no
    // audio stream at all. That is not the same decision as muting — a muted track
    // still costs bytes and still shows up in players as a silent track.
    const withAudio = plan.includeAudio !== false;
    // FilmCraft's `Format::is_audio_only()` (its `Format::Aac`): the *delivered*
    // file is sound only. The preview keeps its picture — the cut is what a human
    // approves, and a preview without one could not be reviewed at all.
    const audioOnly = plan.outputMedia === "audio" && kind === "final";
    if (audioOnly && !audioProfile) {
      editorFailure("CAPABILITY_UNAVAILABLE", "An audio-only delivery needs an audio stream");
    }

    ops.forEach((op) => {
      const source = cas.pathFor(assets.get(op.source.assetId)!.original);
      const still = stillOf(op);
      if (still) {
        // `-t` bounds the loop: the trim that follows keeps the window the plan
        // asks for, and the loop never runs past the segment it was made for.
        const span =
          Number(rationalSecondsPrecise(op.sourceRange.start)) +
          Number(rationalSecondsPrecise(op.sourceRange.duration)) +
          1;
        args.push("-loop", "1", "-framerate", `${gridRate!.num}/${gridRate!.den}`,
          "-t", span.toFixed(6), "-i", source);
        return;
      }
      args.push("-i", source);
    });
    const audioInput = new Map<string, number>();
    for (const op of withAudio ? ops : []) {
      const audioOp = op.trackId === "v1" ? audioOps.get(op.clipId) : undefined;
      if (
        audioOp &&
        audioOp.source.assetId !== op.source.assetId &&
        !audioInput.has(audioOp.source.assetId)
      ) {
        args.push("-i", cas.pathFor(assets.get(audioOp.source.assetId)!.original));
        audioInput.set(audioOp.source.assetId, ops.length + audioInput.size);
      }
    }

    if (shot) {
      args.push("-f", "rawvideo", "-pixel_format", "rgb24", "-video_size", shot.width + "x" + shot.height,
        "-framerate", shot.rate.num + "/" + shot.rate.den, "-i", shot.path);
    }
    const generatedIndex = ops.length + audioInput.size;
    const segment = this.segmentChains({
      plan,
      assets,
      cas,
      ops,
      transformOps,
      audioOps,
      trackTarget,
      segGeo,
      gridRate,
      sourceTimeBase,
      shot,
      generatedIndex,
      audioInput,
      audioProfile,
      audioOnly,
      withAudio,
      speeds,
      speedText,
      atempoChain,
    });
    filters.push(...segment.filters);
    const audioSegments = segment.audioSegments;

    const transitions = new Map(plan.transitionOperations.map((tr) => [tr.leftClipId, tr]));
    const segDur = (i: number) => Number(rationalSecondsPrecise(ops[i]!.recordRange.duration));
    const trackOrder = [...new Set(ops.map((op) => op.trackId))].sort((a, b) =>
      a === "v1" ? -1 : b === "v1" ? 1 : a.localeCompare(b),
    );
    const picture = pictureGraph({
      plan,
      ops,
      assets,
      audioOnly,
      trackOrder,
      segDur,
      sourceTimeBase,
      stillOf,
      gridRate,
    });
    filters.push(...picture.filters);
    const trackOut = picture.trackOut;

    const programDuration = programDurationOf(ops, plan.transitionOperations);

    const audio = audioProgram({
      plan,
      ops,
      withAudio,
      audioSegments,
      programDuration,
      transitions,
      segDur,
    });
    filters.push(...audio.filters);
    audioOut = audio.audioOut;

    // Preview is a fixed 640x360 proxy; the final render is delivered at the
    // authored frame (or, when none was authored, at the geometry the v1
    // segments already carry). Fitting every segment into the same frame keeps a
    // mixed-aspect sequence at one delivery size; how the picture fills that
    // frame is the plan's `outputScaling` (FilmCraft's `ExportSettings.scaling`).
    const delivery = kind === "preview"
      ? { width: 640, height: 360 }
      : plan.outputFrame
        ? { width: plan.outputFrame.width, height: plan.outputFrame.height }
        : null;
    if (!audioOnly) {
      // Trim after the last transition/overlay, then rebase the slice to zero.
      let programIn = "[vcat]";
      if (plan.outputRange) {
        filters.push(
          `[vcat]trim=start=${rationalSecondsPrecise(plan.outputRange.start)}:duration=${rationalSecondsPrecise(plan.outputRange.duration)},setpts=PTS-STARTPTS[vrange]`,
        );
        programIn = "[vrange]";
      }
      // An authored pixel aspect is a property of the file, like the keyframe
      // grid: the preview keeps square pixels so the review proxy is unchanged.
      const sar = kind === "preview" ? undefined : plan.outputPixelAspect;
      filters.push(
        delivery
          ? `${programIn}${deliveryScalingFilter(delivery, plan.outputScaling, sar)}[vout]`
          : sar
            ? `${programIn}setsar=${sar.num}/${sar.den}[vout]`
            : `${programIn}null[vout]`,
      );
    }

    let vOut = "[vout]";
    let subDir: string | undefined;
    // Cues are program-time facts; a delivered slice rebases the origin to the
    // range's start, so a cue is moved and cropped exactly like the picture. One
    // that starts before the slice loses its head, one that ends after it is cut,
    // and one entirely outside disappears — FilmCraft burns only what the export
    // range contains.
    // A sound-only delivery has nowhere to put a subtitle stream; the cue list can
    // still leave as a sidecar file on the export job.
    const burnCues = audioOnly
      ? []
      : cues.filter((cue) => cue.mode === "burn-in");
    const metaCues = audioOnly
      ? []
      : cues.filter((cue) => cue.mode === "metadata");
    const toSrt = (list: typeof plan.subtitleOperations) =>
      captionFileText(
        list.map((cue) => ({
          startSeconds: rationalSeconds(cue.range.start),
          endSeconds: rationalSeconds(cue.range.start) + rationalSeconds(cue.range.duration),
          text: cue.text,
        })),
        "srt",
      );

    if (burnCues.length && !audioOnly) {
      // One ASS script with a style per (anchor, size) pair: `force_style` is
      // per filter instance, so per-cue placement needs the script itself.
      subDir = await mkdtemp(path.join(tmpdir(), "ave-subs-"));
      const assPath = path.join(subDir, "captions.ass");
      await writeFile(assPath, captionAssScript(burnCues), "utf8");
      const escaped = assPath.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "'\\''");
      filters.push(`[vout]ass='${escaped}'[vfinal]`);
      vOut = "[vfinal]";
    }
    // FilmCraft's `ExportSettings.frame_rate` (absent = Match Source): the program
    // keeps the grid it was edited on and only the *file* is re-timed, so a 25 fps
    // edit ships as 30 fps without re-cutting a frame. It sits after the burn-in so
    // the captions are re-timed with the picture, and before the encoder so
    // `-r:v`/`-enc_time_base` describe the stream that is actually written.
    const deliveryRate = plan.outputRate ?? gridRate;
    if (
      !audioOnly &&
      plan.outputRate &&
      (!gridRate ||
        plan.outputRate.num !== gridRate.num ||
        plan.outputRate.den !== gridRate.den)
    ) {
      filters.push(`${vOut}fps=${plan.outputRate.num}/${plan.outputRate.den}[vdeliver]`);
      vOut = "[vdeliver]";
    }
    let metaSrtIndex = -1;
    if (metaCues.length) {
      subDir ??= await mkdtemp(path.join(tmpdir(), "ave-subs-"));
      const srtPath = path.join(subDir, "sidecar.srt");
      await writeFile(srtPath, toSrt(metaCues), "utf8");
      args.push("-i", srtPath);
      metaSrtIndex = args.reduce((n, a) => (a === "-i" ? n + 1 : n), 0) - 1;
    }

    const previewClock = trackOrder.length === 1 && !transitions.size ? sourceTimeBase : "filter";
    const encoder = await videoEncoderArgs({
      plan,
      kind,
      ffmpegPath: this.tools.ffmpeg,
      delivery,
      segGeo,
      ops,
      deliveryRate,
      previewClock,
      audioOnly,
      vOut,
      audioOut,
      withAudio,
      audioSegments,
      metaSrtIndex,
      filters,
    });
    args.push(...encoder.args);
    h264Level = encoder.h264Level;

    // Keep the AAC edit list on the output sample clock, including sub-millisecond endpoints.
    args.push("-movie_timescale", "48000", "-movflags", "+faststart", output);

    const normalized = args.map((a) =>
      a === output ? "<output>" : shot && a === shot.path ? shot.trace.compositeHash : subDir ? a.split(subDir).join("<tmp>") : a,
    );
    const recipeSha256 = createHash("sha256").update(JSON.stringify(shot ? [normalized, shot.trace] : normalized)).digest("hex");
    try {
      await this.spawnChecked(this.tools.ffmpeg, args, signal);
    } finally {
      if (subDir) await rm(subDir, { recursive: true, force: true });
    }
    return h264Level ? { recipeSha256, h264Level } : { recipeSha256 };
  }

  /**
   * Finish the sound of a delivered file: fold the mix to the authored channel
   * count, then bring it to an authored integrated loudness. FilmCraft does both in
   * one pass over the export (`crates/export/src/audio_out.rs` folds the sequence
   * mix, then measures and gains the *folded* result), which is why the fold comes
   * first here: a file measured before folding would report a loudness the delivered
   * bytes do not have.
   *
   * The fold is `0.5·(L+R)` — FilmCraft's coefficient — written out as an explicit
   * `pan` instead of being left to a layout conversion: probed on this FFmpeg, a
   * stereo AAC decode converted with `-ac 1` or `aformat` keeps the left channel at
   * full level (right channel dropped) rather than summing it, which would deliver a
   * file 6 dB louder on one-sided material.
   *
   * The gain is `filmcraft_audio_dsp::normalize_gain_db`'s: measure the range, apply
   * a bounded gain, cap it at a −1 dBTP ceiling and say so when the ceiling binds.
   * Only the audio stream is re-encoded; picture, captions and container timing are
   * copied, so this pass cannot re-time the delivery.
   */
  private async finishDeliveryAudio(
    input: string,
    output: string,
    options: { targetLufs?: Rational; channels?: "mono" | "stereo" },
    signal: AbortSignal,
  ): Promise<{ path: string; report?: LoudnessReport }> {
    // The fold is decided from the file, not from the source asset's profile: the mix
    // has already been shaped by fades, a track fader and the delivery range.
    let inputChannels: number | undefined;
    // Re-encoding AAC adds priming frames, which would leave the delivered sound a
    // few milliseconds longer than the approved trim and fail the candidate duration
    // check; the sample count the render produced is pinned back onto the pass.
    let samples: number | undefined;
    try {
      const probed = JSON.parse(
        (
          await this.run(this.tools.ffprobe, [
            "-v", "error", "-select_streams", "a:0",
            "-show_entries", "stream=channels,duration_ts,time_base",
            "-of", "json", input,
          ])
        ).stdout,
      ) as { streams?: Array<{ channels?: number; duration_ts?: number; time_base?: string }> };
      const stream = probed.streams?.[0];
      inputChannels = stream?.channels;
      if (stream?.duration_ts !== undefined && stream.time_base) {
        const [n, d] = stream.time_base.split("/").map(Number);
        if (n && d) samples = Math.round((stream.duration_ts * n * 48000) / d);
      }
    } catch {
      // A file whose sound cannot be probed is passed through unchanged: no fold can
      // be promised and no sample count can be pinned.
    }
    const fold =
      options.channels === "mono"
        ? inputChannels === 1
          ? undefined
          : "pan=mono|c0=0.5*c0+0.5*c1"
        : options.channels === "stereo"
          ? inputChannels === 1
            ? "pan=stereo|c0=c0|c1=c0"
            : undefined
          : undefined;
    /** One audio-only rewrite of the file, picture and timing copied. */
    const rewrite = async (filters: string[]) => {
      await this.spawnChecked(
        this.tools.ffmpeg,
        [
          "-v", "error", "-nostdin", "-y", "-i", input,
          // Everything is copied except the sound: picture, sidecar captions and
          // container timing stay exactly as they were rendered.
          "-map", "0", "-c", "copy", "-c:a", "aac", "-ar", "48000",
          "-af", [...filters, ...(samples ? ["apad", `atrim=end_sample=${samples}`] : [])].join(","),
          "-movie_timescale", "48000", "-movflags", "+faststart",
          output,
        ],
        signal,
      );
    };
    if (!options.targetLufs) {
      // A fold with nothing to normalize: one rewrite and no report, because no
      // loudness was authored.
      if (!fold) return { path: input };
      await rewrite([fold]);
      return { path: output };
    }
    const targetLufs = Number(options.targetLufs.num) / Number(options.targetLufs.den);
    /** Integrated loudness (and true peak) of `file`, with the fold applied first. */
    const measure = async (file: string, pre?: string) => {
      const det = await this.run(this.tools.ffmpeg, [
        "-nostdin", "-v", "info", "-i", file, "-map", "0:a:0",
        "-af", [pre, "ebur128=peak=true"].filter(Boolean).join(","),
        "-f", "null", "-",
      ]);
      // `ebur128` also logs a running line per frame (`I: -70.0 LUFS` before the
      // window fills), so only the closing summary is read — matching the first
      // `I:` in the log would measure silence and ask for a +56 dB gain.
      const cut = det.stderr.lastIndexOf("Summary:");
      const summary = cut < 0 ? det.stderr : det.stderr.slice(cut);
      const integrated = /I:\s*(-?[0-9.]+) LUFS/.exec(summary)?.[1];
      const peak = /Peak:\s*(-?[0-9.]+) dBFS/.exec(summary)?.[1];
      return {
        measuredLufs: integrated === undefined ? undefined : Number(integrated),
        truePeakDb: peak === undefined ? undefined : Number(peak),
      };
    };
    const round = (value: number) => Number(value.toFixed(1));
    const before = await measure(input, fold);
    // A file with no sound has nothing to normalize; the QA of an audio-free
    // delivery already says so, and refusing here would only hide that message.
    if (before.measuredLufs === undefined || !Number.isFinite(before.measuredLufs)) {
      return {
        path: input,
        report: { targetLufs: round(targetLufs), measuredLufs: null, gainDb: 0, achievedLufs: null,
          cappedByPeak: false },
      };
    }
    const ceilingDb = -1;
    let gainDb = targetLufs - before.measuredLufs;
    let cappedByPeak = false;
    if (before.truePeakDb !== undefined && before.truePeakDb + gainDb > ceilingDb) {
      gainDb = ceilingDb - before.truePeakDb;
      cappedByPeak = true;
    }
    // A gain nobody meant (a target 30 dB away from the mix) is a mistake, not a
    // delivery: clamp the pass to something a limiter could still call sane.
    gainDb = Math.max(-30, Math.min(30, gainDb));
    const report = (achieved: number | null, gain: number): LoudnessReport => ({
      targetLufs: round(targetLufs),
      measuredLufs: round(before.measuredLufs!),
      gainDb: round(gain),
      achievedLufs: achieved === null ? null : round(achieved),
      cappedByPeak,
    });
    // Nothing to gain and nothing to fold: the render is already the delivery.
    if (Math.abs(gainDb) < 0.05 && !fold) {
      return { path: input, report: report(before.measuredLufs, 0) };
    }
    await rewrite([...(fold ? [fold] : []), `volume=${gainDb.toFixed(2)}dB`]);
    const after = await measure(output);
    return {
      path: output,
      report: report(after.measuredLufs === undefined ? null : after.measuredLufs, gainDb),
    };
  }

  private async verifyCandidateDecode(candidatePath: string, signal: AbortSignal): Promise<void> {
    await this.spawnChecked(
      this.tools.ffmpeg,
      ["-v", "error", "-xerror", "-nostdin", "-i", candidatePath, "-map", "0:v?", "-map", "0:a?", "-f", "null", "-"],
      signal,
    );
  }

  private async sceneCutReport(
    asset: SourceAsset,
    jobId: string,
    cas: ContentAddressedStore,
    signal: AbortSignal,
  ): Promise<{ blob: BlobRef; doc: SceneCutDocument }> {
    const video = asset.streams.find((s) => s.kind === "video");
    if (!video) editorFailure("CAPABILITY_UNAVAILABLE", "The asset has no video stream");
    const threshold = 0.3;
    const minGap = 0.5;
    const maxCuts = 64;
    const directory = await mkdtemp(path.join(tmpdir(), "ave-scene-"));
    try {
      const metadataPath = path.join(directory, "scene.txt");
      await this.spawnChecked(
        this.tools.ffmpeg,
        [
          "-nostdin",
          "-v",
          "error",
          "-xerror",
          "-i",
          cas.pathFor(asset.original),
          "-map",
          "0:v:0",
          "-vf",
          `settb=${video.timeBase.num}/${video.timeBase.den},select='gte(scene,0)',metadata=print:file=scene.txt`,
          "-f",
          "null",
          "-",
        ],
        signal,
        directory,
      );
      const text = await readFile(metadataPath, "utf8");
      this.throwIfCancelled(signal);
      const cuts: SceneCutDocument["cuts"] = [];
      let candidateCount = 0;
      let frameIndex = -1;
      let pts = 0n;
      let ptsTime = "0";
      let lastCut = -Infinity;
      let count = 0;
      let sum = 0;
      let max = 0;
      for (const line of text.split("\n")) {
        if (line.startsWith("frame:")) {
          frameIndex = Number(/frame:(\d+)/.exec(line)?.[1] ?? "-1");
          const timestamp = /\bpts:(-?\d+)/.exec(line);
          if (!timestamp) editorFailure("QA_FAILED", "Scene frame has no presentation timestamp");
          pts = BigInt(timestamp[1]!);
          ptsTime = rationalSecondsPrecise({
            num: String(pts * BigInt(video.timeBase.num)),
            den: video.timeBase.den,
          });
          continue;
        }
        if (!line.startsWith("lavfi.scene_score=")) continue;
        const scoreText = line.slice("lavfi.scene_score=".length).trim();
        const score = Number(scoreText);
        if (!Number.isFinite(score)) continue;
        count += 1;
        sum += score;
        if (score > max) max = score;
        if (score >= threshold && Number(ptsTime) - lastCut >= minGap) {
          candidateCount += 1;
          if (cuts.length < maxCuts) {
            cuts.push({
              frameIndex,
              ptsTime,
              score: scoreText,
              aligned: { num: String(pts * BigInt(video.timeBase.num) * 1000n), den: video.timeBase.den },
            });
            lastCut = Number(ptsTime);
          }
        }
      }
      const build = await this.run(this.tools.ffmpeg, ["-version"]);
      const doc: SceneCutDocument = {
        schemaVersion: "video.scene-cuts/v1",
        reportId: jobId,
        assetId: asset.assetId,
        sourceSha256: asset.original.sha256,
        indexSha256: asset.presentationIndex.sha256,
        ffmpegBuildHash: createHash("sha256").update(build.stdout).digest("hex"),
        streamUid: video.streamUid,
        rate: video.averageRate ?? null,
        threshold: String(threshold),
        minGapSeconds: String(minGap),
        frameCount: count,
        truncated: candidateCount > cuts.length,
        cuts,
        stats: {
          maxScore: max.toFixed(6),
          meanScore: count ? (sum / count).toFixed(6) : "0.000000",
        },
      };
      return { blob: await cas.writeJson(doc), doc };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async waveformReport(
    asset: SourceAsset,
    jobId: string,
    cas: ContentAddressedStore,
    signal: AbortSignal,
  ): Promise<{ blob: BlobRef; doc: WaveformDocument } | null> {
    const audio = asset.streams.find((s) => s.kind === "audio");
    if (!audio) return null;
    const rate = 8000;
    const bucketMs = 100;
    const maxSeconds = 120;
    const pcm = await this.runBuffer(
      this.tools.ffmpeg,
      [
        "-nostdin",
        "-v",
        "error",
        "-xerror",
        "-i",
        cas.pathFor(asset.original),
        "-map",
        "0:a:0",
        "-t",
        String(maxSeconds),
        "-ac",
        "1",
        "-ar",
        String(rate),
        "-f",
        "s16le",
        "-",
      ],
      signal,
      maxSeconds * rate * 2 + 4096,
    );
    this.throwIfCancelled(signal);
    const samples = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 2));
    const per = (rate * bucketMs) / 1000;
    const buckets: string[] = [];
    for (let off = 0; off + per <= samples.length; off += per) {
      let sum = 0;
      for (let i = off; i < off + per; i++) {
        const v = samples[i]! / 32768;
        sum += v * v;
      }
      buckets.push(Math.sqrt(sum / per).toFixed(4));
    }
    const doc: WaveformDocument = {
      schemaVersion: "video.waveform/v1",
      reportId: jobId,
      assetId: asset.assetId,
      sourceSha256: asset.original.sha256,
      indexSha256: asset.presentationIndex.sha256,
      streamUid: audio.streamUid,
      sampleRate: rate,
      bucketMs,
      durationAnalyzedMs: String(buckets.length * bucketMs),
      truncated: samples.length >= maxSeconds * rate,
      buckets,
    };
    return { blob: await cas.writeJson(doc), doc };
  }

  private runBuffer(
    command: string,
    args: string[],
    signal: AbortSignal,
    maxBytes: number,
  ): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new EditorError("CANCELLED", "Analysis interrupted"));
        return;
      }
      const child = spawn(command, args, { shell: false, stdio: ["ignore", "pipe", "pipe"] });
      const chunks: Buffer[] = [];
      let total = 0;
      let stderr = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill("SIGKILL");
        reject(new Error("ffmpeg timed out"));
      }, 120_000);
      const onAbort = () => {
        if (settled) return;
        settled = true;
        child.kill("SIGKILL");
        reject(new EditorError("CANCELLED", "Analysis interrupted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (chunk: Buffer) => {
        if (settled) return;
        total += chunk.length;
        if (total > maxBytes) {
          settled = true;
          child.kill("SIGKILL");
          reject(new EditorError("INVALID_ARGUMENT", "Decoded audio exceeds the analysis budget"));
          return;
        }
        chunks.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        reject(error);
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        if (code === 0) resolve(Buffer.concat(chunks));
        else {
          reject(
            new EditorError("WORKER_FAILED", stderr.trim().slice(0, 500) || `ffmpeg exited ${code}`),
          );
        }
      });
    });
  }

  private async run(
    command: string,
    args: string[],
    options: { maxBuffer?: number } = {},
  ): Promise<{ stdout: string; stderr: string }> {
    try {
      return await execFileAsync(command, args, {
        encoding: "utf8",
        timeout: 120_000,
        maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
        windowsHide: true,
      });
    } catch {
      throw new EditorError("UPSTREAM_UNAVAILABLE", "The media inspection tool failed", true);
    }
  }

  private spawnChecked(
    command: string,
    args: string[],
    signal: AbortSignal,
    cwd?: string,
    timeoutMs = 10 * 60_000,
  ): Promise<void> {
    this.throwIfCancelled(signal);
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderrTail = "";
      let timedOut = false;
      let killTimer: NodeJS.Timeout | null = null;
      const terminateChild = () => {
        if (child.exitCode !== null || child.killed) return;
        child.kill("SIGTERM");
        if (!killTimer) {
          killTimer = setTimeout(() => {
            if (child.exitCode === null) {
              child.kill("SIGKILL");
            }
          }, 5_000);
          killTimer.unref();
        }
      };
      const timeoutTimer =
        timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              terminateChild();
            }, timeoutMs)
          : null;
      timeoutTimer?.unref();
      child.stderr.on("data", (chunk: Buffer | string) => {
        stderrTail += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        if (stderrTail.length > 4096) {
          stderrTail = stderrTail.slice(-2048);
        }
      });
      child.stdout.resume();
      const cleanup = () => {
        signal.removeEventListener("abort", terminateChild);
        if (killTimer) clearTimeout(killTimer);
        if (timeoutTimer) clearTimeout(timeoutTimer);
      };
      signal.addEventListener("abort", terminateChild, { once: true });
      child.once("error", () => {
        cleanup();
        reject(new EditorError("UPSTREAM_UNAVAILABLE", "The media worker could not start", true));
      });
      child.once("close", (code) => {
        cleanup();
        if (signal.aborted) {
          reject(new EditorError("CANCELLED", "The media job was cancelled"));
          return;
        }
        if (timedOut) {
          reject(new EditorError("UPSTREAM_UNAVAILABLE", "FFmpeg timed out during processing", true));
          return;
        }
        if (code !== 0) {
          const summary = stderrTail
            .trim()
            .split(/\r?\n/)
            .slice(-3)
            .join(" | ")
            .slice(0, 300);
          reject(
            new EditorError(
              "QA_FAILED",
              summary ? `FFmpeg rejected the edit (exit ${code}): ${summary}` : `FFmpeg rejected the edit (exit ${code})`,
            ),
          );
          return;
        }
        resolve();
      });
    });
  }

  private throwIfCancelled(signal: AbortSignal): void {
    if (signal.aborted) editorFailure("CANCELLED", "The media job was cancelled");
  }
}

/**
 * The picture graph: one chain per track — `concat` over the segments, or `xfade`
 * at the cuts that keep a transition — and then the v2 overlay composite. The
 * accumulated duration the offsets need is local to this walk, and the label each
 * track leaves behind is what the composite joins.
 */
/**
 * The sound program: the per-segment chains joined (concat, or `acrossfade` at the
 * cuts that keep a transition), the A1 strip applied once to the mixed program,
 * then the pad/trim that pins the mix to the approved duration and the delivered
 * range cut out of it.
 */
/**
 * The encoder command: the filtergraph itself, the stream maps, and every delivery
 * knob that reaches libx264 — quality tier, keyframe spacing (or all-intra), the
 * declared level, the bitrate ceiling — plus the AAC and caption maps. The level
 * it settles on is returned for the QA report.
 */
async function videoEncoderArgs(input: {
  plan: AcceptedEditPlan;
  kind: "preview" | "final";
  ffmpegPath: string;
  delivery: { width: number; height: number } | null;
  segGeo: Array<{ width: number; height: number }>;
  ops: AcceptedEditPlan["trimOperations"];
  deliveryRate: Rational | undefined;
  previewClock: string;
  audioOnly: boolean;
  vOut: string;
  audioOut: string;
  withAudio: boolean;
  audioSegments: number[];
  metaSrtIndex: number;
  filters: string[];
}): Promise<{ args: string[]; h264Level?: { authored: number; signalled: number } }> {
  const {
    plan,
    kind,
    ffmpegPath,
    delivery,
    segGeo,
    ops,
    deliveryRate,
    previewClock,
    audioOnly,
    vOut,
    audioOut,
    withAudio,
    audioSegments,
    metaSrtIndex,
    filters,
  } = input;
  const args: string[] = [];
  let h264Level: { authored: number; signalled: number } | undefined;
// Constant quality, not a bitrate target: the preview keeps the fidelity it
// has always had (CRF 23, the previous libx264 default — the review proxy is
// what people approve, and every pixel oracle in the suite is calibrated
// against it), while the final render uses the tier the plan authored.
// FilmCraft keeps the same decision as an `ExportSettings` bitrate mode.
const crf = kind === "preview" ? 23 : QUALITY_CRF[plan.outputQuality ?? "standard"];
args.push("-filter_complex", filters.join(";"));
if (!audioOnly) {
  args.push(
    "-map",
    vOut,
    ...(await ffmpegOutputTimingArgs(ffmpegPath, deliveryRate ? "cfr" : "vfr")),
    ...(deliveryRate
      ? ["-r:v", deliveryRate.num + "/" + deliveryRate.den, "-enc_time_base:v", deliveryRate.den + "/" + deliveryRate.num]
      : kind === "preview" ? ["-enc_time_base:v", previewClock] : []),
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-crf",
    String(crf),
    "-pix_fmt",
    "yuv420p",
    // FilmCraft's `h264_intra_only`: an all-intra file is a keyframe interval
    // of one, which is also why the domain refuses it next to an authored
    // interval — the two branches below can never both apply.
    ...(kind !== "preview" && plan.outputIntraOnly
      ? ["-g", "1", "-keyint_min", "1", "-sc_threshold", "0"]
      : // FilmCraft's `keyframe_distance`: an authored interval has to be *exact*,
        // so scene-change detection is off — otherwise a cut inserts its own IDR
        // between two of them and the spacing the operator asked for is gone.
        kind !== "preview" && plan.outputKeyframeDistance
        ? ["-g", plan.outputKeyframeDistance, "-keyint_min", plan.outputKeyframeDistance, "-sc_threshold", "0"]
        : []),
    // FilmCraft's `h264_level`: the file may not claim less than its own
    // geometry needs, so an authored level below the minimum is raised — and
    // both numbers are kept for the QA report.
    ...(() => {
      if (kind === "preview" || !plan.outputH264Level) return [];
      const authored = Number(plan.outputH264Level);
      const firstV1 = ops.findIndex((op) => op.trackId === "v1");
      const geo = delivery ?? segGeo[firstV1]!;
      const fps = deliveryRate ? Number(deliveryRate.num) / Number(deliveryRate.den) : 25;
      const signalled = Math.max(authored, minimumH264Level(geo.width, geo.height, fps));
      h264Level = { authored, signalled };
      return ["-level:v", `${Math.floor(signalled / 10)}.${signalled % 10}`];
    })(),
    // FilmCraft's `max_bitrate_kbps` is a ceiling on the stream, not a target:
    // constant quality still decides what each frame costs, and a busy second
    // is not allowed to spend more than the operator's upload can take. The
    // buffer is two seconds of the ceiling, the order FilmCraft's presets use.
    ...(kind !== "preview" && plan.outputMaxBitrateKbps
      ? [
          "-maxrate",
          `${plan.outputMaxBitrateKbps}k`,
          "-bufsize",
          `${Number(plan.outputMaxBitrateKbps) * 2}k`,
        ]
      : []),
  );
}
if (withAudio && audioSegments.length) {
  args.push("-map", audioOut, "-c:a", "aac", "-ar", "48000");
}
if (metaSrtIndex >= 0) args.push("-map", `${metaSrtIndex}:0`, "-c:s", "mov_text");  return h264Level ? { args, h264Level } : { args };
}

function audioProgram(input: {
  plan: AcceptedEditPlan;
  ops: AcceptedEditPlan["trimOperations"];
  withAudio: boolean;
  audioSegments: number[];
  programDuration: Rational;
  transitions: Map<string, AcceptedEditPlan["transitionOperations"][number]>;
  segDur: (index: number) => number;
}): { filters: string[]; audioOut: string } {
  const { plan, ops, withAudio, audioSegments, programDuration, transitions, segDur } = input;
  const filters: string[] = [];
  let audioOut = "[acat]";
if (withAudio && audioSegments.length) {
  const v1Count = ops.filter((op) => op.trackId === "v1").length;
  if (plan.transitionOperations.length && audioSegments.length !== v1Count) {
    editorFailure("CAPABILITY_UNAVAILABLE", "Crossfade requires audio on every main-track segment");
  }
  const aLabels = audioSegments.map((i) => `[as${i}]`).join("");
  if (!plan.transitionOperations.length) {
    filters.push(
      audioSegments.length === 1
        ? `${aLabels}anull[acat]`
        : `${aLabels}concat=n=${audioSegments.length}:v=0:a=1[acat]`,
    );
  } else {
    let aAcc = `as${audioSegments[0]!}`;
    let aAccDur = segDur(audioSegments[0]!);
    for (let k = 1; k < audioSegments.length; k++) {
      const i = audioSegments[k]!;
      const tr = transitions.get(ops[audioSegments[k - 1]!]!.clipId);
      if (!tr) {
        filters.push(`[${aAcc}][as${i}]concat=n=2:v=0:a=1[aacc${k}]`);
        aAcc = `aacc${k}`;
        aAccDur += segDur(i);
        continue;
      }
      const trDur = Number(rationalSecondsPrecise(tr.duration));
      const offset = Math.max(0, aAccDur - trDur);
      // FilmCraft's audio transitions are gain curves: `constant_gain` is a
      // linear amplitude crossfade (`tri`), `constant_power` holds the level
      // through the overlap (`qsin`, measured at the same RMS as one segment).
      // `exponential_fade` has no faithful FFmpeg curve — see findings.
      const curve = tr.audioCurve === "constantPower" ? "qsin" : "tri";
      filters.push(
        `[${aAcc}][as${i}]acrossfade=d=${trDur.toFixed(6)}:c1=${curve}:c2=${curve}[aacc${k}]`,
      );
      aAcc = `aacc${k}`;
      aAccDur = offset + segDur(i);
    }
    filters.push(`[${aAcc}]anull[acat]`);
  }

  // Track strip, applied once to the mixed program (FilmCraft
  // `Track.volume_db` / `Track.muted`): the same fader scales every segment,
  // instead of being folded into each clip's own gain.
  const trackAudio = plan.audioTrackOperations?.[0];
  if (trackAudio) {
    const gainDb = trackAudio.mute ? "-inf" : (Number(trackAudio.gainMilli) / 1000).toFixed(3);
    filters.push(`${audioOut}volume=${gainDb}dB[atrack]`);
    audioOut = "[atrack]";
  }
  // A hard cut concatenated with a dissolve loses a couple of samples to
  // the filter's own rounding (probed: 124798 instead of 124800), and QA
  // compares the encoded stream against the approved duration exactly. Pad
  // and trim the mixed program to that duration so the number is the plan's,
  // not the filter graph's.
  filters.push(
    `${audioOut}apad,atrim=duration=${rationalSecondsPrecise(programDuration)}[aprogram]`,
  );
  audioOut = "[aprogram]";
  // FilmCraft's `ExportSettings.range` reaches the sound the same way it
  // reaches the picture: the program is mixed in full, then the range is cut
  // out of it, so every clip, fade and track gain keeps its program time.
  if (plan.outputRange) {
    filters.push(
      `${audioOut}atrim=start=${rationalSecondsPrecise(plan.outputRange.start)}:duration=${rationalSecondsPrecise(plan.outputRange.duration)},asetpts=PTS-STARTPTS[arange]`,
    );
    audioOut = "[arange]";
  }
}
  return { filters, audioOut };
}

function pictureGraph(input: {
  plan: AcceptedEditPlan;
  ops: AcceptedEditPlan["trimOperations"];
  assets: Map<string, SourceAsset>;
  audioOnly: boolean;
  trackOrder: string[];
  segDur: (index: number) => number;
  sourceTimeBase: string;
  stillOf: (op: AcceptedEditPlan["trimOperations"][number]) => StreamDescriptor | undefined;
  gridRate: Rational | undefined;
}): { filters: string[]; trackOut: string[] } {
  const { plan, ops, assets, audioOnly, trackOrder, segDur, sourceTimeBase, stillOf, gridRate } = input;
  const filters: string[] = [];
  const transitions = new Map(plan.transitionOperations.map((tr) => [tr.leftClipId, tr]));
  const trackOut: string[] = [];

// The whole picture graph (segment concat, transitions, overlay) is skipped for
// an audio-only delivery; only the sound mix below is built.
for (const trackId of audioOnly ? [] : trackOrder) {
  const indices = ops
    .map((op, i) => [op, i] as const)
    .filter(([op]) => op.trackId === trackId)
    .map(([, i]) => i);
  const tag = trackId.replace(/[^A-Za-z0-9]/g, "");
  const trackTransitions = indices
    .map((i) => transitions.get(ops[i]!.clipId))
    .filter((tr) => tr !== undefined);
  if (!trackTransitions.length) {
    const vLabels = indices.map((i) => `[vs${i}]`).join("");
    filters.push(
      indices.length === 1
        ? `${vLabels}null[vcat_${tag}]`
        : `${vLabels}concat=n=${indices.length}:v=1:a=0,settb=${sourceTimeBase}[vcat_${tag}]`,
    );
    trackOut.push(`[vcat_${tag}]`);
    continue;
  }
  let vAcc = `vs${indices[0]!}`;
  let vAccDur = segDur(indices[0]!);
  for (let k = 1; k < indices.length; k++) {
    const i = indices[k]!;
    const prev = indices[k - 1]!;
    const tr = transitions.get(ops[prev]!.clipId);
    if (!tr) {
      filters.push(
        `[${vAcc}][vs${i}]concat=n=2:v=1:a=0,settb=${sourceTimeBase}[vacc_${tag}_${k}]`,
      );
      vAcc = `vacc_${tag}_${k}`;
      vAccDur += segDur(i);
      continue;
    }
    const firstOp = ops[indices[0]!]!;
    // A still has no rate to compare: it is already generated on the grid, so
    // it can dissolve into any clip that sits on the same grid.
    const effectiveRate = (op: (typeof ops)[number]) =>
      stillOf(op)
        ? gridRate
        : assets
          .get(op.source.assetId)!
          .streams.find((s) => s.streamUid === op.source.streamUid)!.averageRate;
    const rate0 = effectiveRate(firstOp);
    const vRate = effectiveRate(ops[i]!);
    if (JSON.stringify(rate0 ?? null) !== JSON.stringify(vRate ?? null)) {
      editorFailure("CAPABILITY_UNAVAILABLE", "Crossfade requires equal segment frame rates");
    }
    if (
      rate0 &&
      (BigInt(tr.duration.num) * BigInt(rate0.num)) %
        (BigInt(tr.duration.den) * BigInt(rate0.den)) !==
        0n
    ) {
      editorFailure("CAPABILITY_UNAVAILABLE", "Transition duration must align to whole frames");
    }
    const trDur = Number(rationalSecondsPrecise(tr.duration));
    const offset = Math.max(0, vAccDur - trDur);
    // FilmCraft's Video Transitions folders, as FFmpeg spells them: the two
    // dissolves blend or dip, the wipe sweeps a hard edge in from the left and
    // the slide pushes the outgoing shot out to the right. The boundary moves
    // rightwards in both swept looks, which is what the band's label says.
    const look =
      tr.kind === "crossfade"
        ? "fade"
        : tr.kind === "fade"
          ? "fadeblack"
          : tr.kind === "fadeWhite"
            ? "fadewhite"
            : tr.kind === "wipe"
              ? "wiperight"
              : "slideright";
    filters.push(
      `[${vAcc}][vs${i}]xfade=transition=${look}:duration=${trDur.toFixed(6)}:offset=${offset.toFixed(6)}[vacc_${tag}_${k}]`,
    );
    vAcc = `vacc_${tag}_${k}`;
    vAccDur = offset + segDur(i);
  }
  filters.push(`[${vAcc}]null[vcat_${tag}]`);
  trackOut.push(`[vcat_${tag}]`);
}

if (audioOnly) {
  // nothing to join: the mix is the program
} else if (trackOut.length === 1) {
  filters.push(`${trackOut[0]}null[vcat]`);
} else {
  const v2op = ops.find((op) => op.trackId === "v2")!;
  // A v2 track may start later than the program (FilmCraft's overlay item
  // has its own `start`). `overlay` cannot wait for a late second input, so
  // pad the front of the overlay with transparent frames and let alpha do
  // the compositing; the offsets then mean the same thing at any start.
  const v2Start = Number(rationalSecondsPrecise(v2op.recordRange.start));
  let overlayIn = trackOut[1]!;
  if (v2Start > 0) {
    filters.push(
      `${overlayIn}tpad=start_duration=${v2Start.toFixed(6)}:start_mode=add:color=black@0.0,format=yuva420p[vshift]`,
    );
    overlayIn = "[vshift]";
  }
  filters.push(
    `${trackOut[0]}${overlayIn}overlay=${v2op.overlayX ?? "0"}:${v2op.overlayY ?? "0"}:eof_action=pass:format=auto[vcat]`,
  );
}
  return { filters, trackOut };
}

/**
 * What the approved program lasts: v1 segments minus the transitions that sit on
 * their cuts — the arithmetic `checkCandidate` verifies against the encoded
 * stream, kept in one function so the plan and the QA report cannot disagree.
 */
function programDurationOf(
  ops: AcceptedEditPlan["trimOperations"],
  transitions: AcceptedEditPlan["transitionOperations"],
): Rational {
  const step = (a: Rational, b: Rational, sign: 1n | -1n): Rational => ({
    num: String(BigInt(a.num) * BigInt(b.den) + sign * BigInt(b.num) * BigInt(a.den)),
    den: String(BigInt(a.den) * BigInt(b.den)),
  });
  let total: Rational = { num: "0", den: "1" };
  for (const op of ops) {
    if (op.trackId === "v1") total = step(total, op.recordRange.duration, 1n);
  }
  for (const tr of transitions) {
    const left = ops.find((op) => op.clipId === tr.leftClipId);
    if (left?.trackId === "v1") total = step(total, tr.duration, -1n);
  }
  return total;
}

function assertCandidateAudio(
  source: ReadonlyArray<Pick<StreamDescriptor, "kind" | "channels">>,
  output: ReadonlyArray<
    Pick<
      ProbeDocument["streams"][number],
      "codec_type" | "codec_name" | "sample_rate" | "channels"
    >
  >,
  foldChannels?: number,
): void {
  const expected = source.filter((stream) => stream.kind === "audio");
  const actual = output.filter((stream) => stream.codec_type === "audio");
  if (
    actual.length !== expected.length ||
    actual.some((stream, index) => {
      // An authored fold (FilmCraft's `AudioSettings.channels`) decides the count;
      // the source profile only says what the mix came from.
      const channels = foldChannels ?? expected[index]?.channels;
      return (
        stream.codec_name !== "aac" ||
        stream.sample_rate !== "48000" ||
        !stream.channels ||
        (channels !== undefined && stream.channels !== channels)
      );
    })
  ) {
    editorFailure("QA_FAILED", "Candidate audio tracks differ from the approved render profile");
  }
}

/**
 * How many channels an authored fold asks the delivered file for — FilmCraft's
 * `AudioSettings.channels`, whose export path folds the sequence mix to it. Only a
 * final render carries the fold (the preview is the mix being approved), so a
 * preview answers `undefined` and is checked against the source profile instead.
 */
function channelsOf(
  authored: AcceptedEditPlan["outputAudioChannels"],
  kind: "preview" | "final",
): number | undefined {
  if (kind !== "final" || !authored) return undefined;
  return authored === "mono" ? 1 : 2;
}

/** What the measure-then-gain delivery pass measured and did (FilmCraft's `LoudnessReport`). */
interface LoudnessReport {
  targetLufs: number;
  measuredLufs: number | null;
  gainDb: number;
  achievedLufs: number | null;
  cappedByPeak: boolean;
}

/** CRF per authored quality tier: lower is better looking and bigger. */
const QUALITY_CRF: Record<"high" | "standard" | "light", number> = {
  high: 18,
  standard: 23,
  light: 28,
};

type TransformOp = AcceptedEditPlan["transformOperations"][number];

function segmentGeometry(
  video: { width?: number; height?: number },
  tr: TransformOp | undefined,
): { width: number; height: number } {
  let w = video.width ?? 0;
  let h = video.height ?? 0;
  if (tr) {
    const cw = Number(tr.crop.width);
    const ch = Number(tr.crop.height);
    if (cw > 0 || ch > 0) {
      w = cw;
      h = ch;
    }
    const sw = Number(tr.scale.width);
    const sh = Number(tr.scale.height);
    if (sw > 0 || sh > 0) {
      w = sw;
      h = sh;
    }
    if (tr.rotationDegrees === "90" || tr.rotationDegrees === "270") {
      const t = w;
      w = h;
      h = t;
    }
  }
  return { width: w, height: h };
}

/**
 * The picture side of a frame hold (FilmCraft's `TrackItem.frame_hold`): cut the
 * one frame that starts at the held media time, then clone it over the rest of the
 * slot with `tpad`. The sound is untouched — it keeps reading `sourceRange`, which
 * is what FilmCraft does too (the hold is a property of the video clip).
 *
 * The tail is computed as `record - 1/frame`, not as a rounded decimal, so the
 * segment is exactly the length the plan declares: a short by one frame segment
 * would make the concatenated program drift and QA would reject the stream.
 */
function freezeChain(
  input: number,
  streamIndex: number,
  op: AcceptedEditPlan["trimOperations"][number],
  gridRate: Rational | null,
): string {
  if (!gridRate) {
    editorFailure("CAPABILITY_UNAVAILABLE", "A frame hold needs a constant frame rate");
  }
  const frame = { num: gridRate.den, den: gridRate.num };
  const tail = rationalSub(op.recordRange.duration, frame);
  const head = `[${input}:${streamIndex}]trim=start=${rationalSecondsPrecise(
    op.frameHold!,
  )}:duration=${rationalSecondsPrecise(frame)},setpts=PTS-STARTPTS`;
  const clones = BigInt(tail.num) > 0n;
  return clones
    ? `${head},tpad=stop_mode=clone:stop_duration=${rationalSecondsPrecise(tail)}`
    : head;
}

/**
 * How the assembled program fills the delivery frame — FilmCraft's
 * `ExportSettings.scaling`: `scaleToFit` (and an absent field, so every older
 * plan renders byte-identically) letterboxes, `scaleToFill` fills the frame and
 * crops the overflow, `stretchToFill` fills it and distorts. The scaled picture
 * is `setsar=1` in every case, because the encoder writes square pixels.
 */
function deliveryScalingFilter(
  delivery: { width: number; height: number },
  scaling: AcceptedEditPlan["outputScaling"],
  sar: AcceptedEditPlan["outputPixelAspect"] = undefined,
): string {
  const { width, height } = delivery;
  // FilmCraft signals the delivered pixel aspect in the H.264 VUI; here the last
  // scale of the final render is where the samples are already in their delivery
  // size, so `setsar` decides only what shape the player is told to draw them.
  const aspect = sar ? `${sar.num}/${sar.den}` : "1";
  if (scaling === "scaleToFill") {
    return `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=${aspect}`;
  }
  if (scaling === "stretchToFill") {
    return `scale=${width}:${height},setsar=${aspect}`;
  }
  return `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=${aspect}`;
}

function transformFilterChain(
  video: { width?: number; height?: number },
  tr: TransformOp | undefined,
): string {
  if (!tr) return "";
  let chain = "";
  const cw = Number(tr.crop.width);
  const ch = Number(tr.crop.height);
  if (cw > 0 || ch > 0) {
    if (
      video.width &&
      video.height &&
      (Number(tr.crop.x) + cw > video.width || Number(tr.crop.y) + ch > video.height)
    ) {
      editorFailure("CAPABILITY_UNAVAILABLE", "Crop exceeds the source frame");
    }
    chain += `,crop=${cw}:${ch}:${tr.crop.x}:${tr.crop.y}`;
  }
  const sw = Number(tr.scale.width);
  const sh = Number(tr.scale.height);
  if (sw > 0 || sh > 0) chain += `,scale=${sw}:${sh}`;
  if (tr.rotationDegrees === "90") chain += ",transpose=1";
  else if (tr.rotationDegrees === "180") chain += ",hflip,vflip";
  else if (tr.rotationDegrees === "270") chain += ",transpose=2";
  return chain;
}

function checkCandidate(
  doc: ProbeDocument,
  asset: SourceAsset,
  plan: AcceptedEditPlan,
  kind: "preview" | "final",
  audioProfile: StreamDescriptor | undefined,
  audioOnly = false,
  // The review proxy is a picture/sound proxy by design (it maps `0:v:0` and
  // `0:a:0?`), so it never carries the delivery's caption track; the candidate
  // itself was already checked with the track expected.
  expectSubtitles = true,
  /** Channels an authored fold asks the sound for; absent compares to the source. */
  foldChannels?: number,
): void {
  const video = doc.streams.find((s) => s.codec_type === "video");
  const source = asset.streams.find((s) => s.kind === "video");
  const candidateTransforms = new Map(plan.transformOperations.map((t) => [t.clipId, t]));
  const v1First = plan.trimOperations.find((op) => op.trackId === "v1") ?? plan.trimOperations[0]!;
  const outGeo = segmentGeometry(source ?? {}, candidateTransforms.get(v1First.clipId));
  const width = kind === "final" ? plan.outputFrame?.width ?? (outGeo.width || source?.width) : 640;
  const height = kind === "final" ? plan.outputFrame?.height ?? (outGeo.height || source?.height) : 360;
  // A sound-only delivery writes no subtitle stream at all, even when the plan
  // carries cues: they leave as a caption sidecar file instead.
  const metaSubs =
    !audioOnly && expectSubtitles && deliveredCues(plan).some((op) => op.mode === "metadata")
      ? 1
      : 0;
  if (audioOnly) {
    // FilmCraft's audio-only formats carry exactly one stream: the sound. A picture
    // that showed up here would mean the render wrote the wrong file.
    const only = doc.streams.length === 1 ? doc.streams[0] : undefined;
    if (!only || only.codec_type !== "audio" || only.codec_name !== "aac") {
      editorFailure("QA_FAILED", "An audio-only candidate must carry one AAC audio stream");
    }
    if (!audioProfile) editorFailure("QA_FAILED", "An audio-only candidate needs an audio profile");
  }
  const expectedStreams = 1 + (audioProfile ? 1 : 0) + metaSubs;
  if (
    !audioOnly &&
    (!video ||
      video.codec_name !== "h264" ||
      video.width !== width ||
      video.height !== height ||
      doc.streams.length !== expectedStreams)
  ) {
    editorFailure("QA_FAILED", "Unexpected candidate streams or dimensions");
  }
  if (metaSubs && !doc.streams.some((s) => s.codec_type === "subtitle" && s.codec_name === "mov_text")) {
    editorFailure("QA_FAILED", "Missing mov_text sidecar subtitle stream");
  }
  assertCandidateAudio(audioProfile ? [audioProfile] : [], doc.streams, foldChannels);
  let total = { num: 0n, den: 1n };
  const trackByClip = new Map(plan.trimOperations.map((op) => [op.clipId, op.trackId]));
  for (const op of plan.trimOperations) {
    if (op.trackId !== "v1") continue;
    total = {
      num: total.num * BigInt(op.recordRange.duration.den) + BigInt(op.recordRange.duration.num) * total.den,
      den: total.den * BigInt(op.recordRange.duration.den),
    };
  }
  for (const tr of plan.transitionOperations) {
    if (trackByClip.get(tr.leftClipId) !== "v1") continue;
    total = {
      num: total.num * BigInt(tr.duration.den) - BigInt(tr.duration.num) * total.den,
      den: total.den * BigInt(tr.duration.den),
    };
  }
  // A delivery range is cut out of that program, and the encoder was told to
  // produce the slice — so that, not the program, is what the streams must show.
  if (plan.outputRange) {
    total = {
      num: BigInt(plan.outputRange.duration.num),
      den: BigInt(plan.outputRange.duration.den),
    };
  }
  for (const s of doc.streams) {
    if (s.codec_type === "subtitle") continue;
    if (!s.time_base || !Number.isSafeInteger(s.duration_ts) || s.start_pts !== 0) {
      editorFailure("QA_FAILED", "Missing or invalid candidate timeline");
    }
    const base = parseRational(s.time_base);
    // A video-frame boundary can lie between two audio samples (e.g. 29.97 fps).
    const expected = s.codec_type === "audio"
      ? { num: (total.num * 48000n + total.den / 2n) / total.den, den: 48000n }
      : total;
    if (BigInt(s.duration_ts!) * BigInt(base.num) * expected.den !== expected.num * BigInt(base.den)) {
      editorFailure("QA_FAILED", "Candidate stream duration differs from the approved trim");
    }
  }
}

function parsePresentationFrames(json: string): unknown[] {
  const document: unknown = JSON.parse(
    json,
    (key: string, value: unknown, context?: { source?: string }) => {
      if (!FRAME_TICK_FIELDS.has(key)) return value;
      const token = context?.source;
      if (typeof value !== "number" || typeof token !== "string" || !/^-?[0-9]+$/.test(token)) {
        editorFailure("QA_FAILED", "No exact integer token for a probed frame time");
      }
      return token;
    },
  );
  if (
    !document ||
    typeof document !== "object" ||
    !("frames" in document) ||
    !Array.isArray(document.frames)
  ) {
    editorFailure("QA_FAILED", "No decoded frame list in probe output");
  }
  // Older ffprobe builds expose the same exact ticks as best_effort_timestamp
  // and pkt_duration. Normalize once at the trust boundary so every consumer,
  // including the Python sampling kernel, sees decimal string pts/duration.
  return (document.frames as Array<Record<string, unknown>>).map((frame) => {
    const pts = frame.pts ?? frame.best_effort_timestamp;
    const duration = frame.duration ?? frame.pkt_duration;
    return {
      ...frame,
      ...(typeof pts === "string" ? { pts } : {}),
      ...(typeof duration === "string" ? { duration } : {}),
    };
  });
}

function parseRational(value: string): Rational {
  const [num, den] = value.split("/");
  return { num: num ?? "0", den: den ?? "1" };
}

function rationalSecondsPrecise(value: Rational): string {
  const numerator = BigInt(value.num);
  const denominator = BigInt(value.den);
  if (denominator === 0n) {
    editorFailure("PLAN_SEMANTIC_INVALID", "A rational time has a zero denominator");
  }
  const sign = numerator < 0n ? "-" : "";
  const absolute = numerator < 0n ? -numerator : numerator;
  const whole = absolute / denominator;
  const remainder = absolute % denominator;
  return `${sign}${whole}.${((remainder * 1_000_000_000n) / denominator).toString().padStart(9, "0")}`;
}

function compactRecord(
  values: Record<string, string | undefined>,
): Record<string, string> | undefined {
  const entries = Object.entries(values).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}
