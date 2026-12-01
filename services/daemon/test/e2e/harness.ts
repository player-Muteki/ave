/**
 * Shared harness for the R2 real-FFmpeg E2E suites.
 *
 * Every E2E file owns its own temp dirs, daemon and client through `createHarness()`,
 * so no mutable state is shared between files: the module only exports pure probes
 * (ffprobe/ffmpeg readers) and plan helpers that take the client as an argument.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect } from "vitest";
import { WebSocket } from "ws";
import {
  AveClient,
  SourceImport,
  createUploadChannels,
  downloadArtifactBytes,
  sha256HexBrowserSafe,
} from "@ave/client-sdk";
import type { EditPlanDraftV1, JobSnapshot } from "@ave/contracts";
import { AveDaemon } from "../../src/index.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** The conformance script that renders the golden CFR/CFR-30 sample media. */
export const GOLDEN_SCRIPT = path.resolve(
  __dirname,
  "../../../../conformance/r0-baseline/generate_golden_media.py",
);

/** Renders the golden sample clips (cfr_25fps_av.mp4, cfr_30fps_av.mp4, …) into `mediaDir`. */
export async function generateGoldenMedia(mediaDir: string): Promise<void> {
  await execFileAsync("python3", [GOLDEN_SCRIPT, "--out-dir", mediaDir]);
}

export function sha256Buf(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

export async function waitForJobTerminal(
  client: AveClient,
  projectId: string,
  jobId: string,
  targets: string[],
): Promise<JobSnapshot> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const job = await client.getJob(projectId, jobId);
    if (targets.includes(job.state)) return job;
    if (job.state === "failed" || job.state === "cancelled") {
      throw new Error(`Job ${jobId} failed unexpectedly: ${JSON.stringify(job.error)}`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for job ${jobId} to reach ${targets.join(",")}`);
}

/** One stream of `ffprobe -show_streams`, as ffprobe prints it. */
export interface ProbeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  nb_read_frames?: string;
  nb_frames?: string;
  time_base?: string;
  duration?: string;
  bit_rate?: string;
  level?: number;
  pix_fmt?: string;
  channels?: number;
  sample_rate?: string;
  sample_aspect_ratio?: string;
  display_aspect_ratio?: string;
}

/** The `-of json` shape every probe helper hands back. */
export interface ProbeJson {
  streams: ProbeStream[];
  format: { duration: string; format_name?: string; bit_rate?: string };
}

/** `ffprobe -show_format -show_streams -of json`, parsed. */
export async function probeJson(file: string): Promise<ProbeJson> {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    file,
  ]);
  return JSON.parse(stdout) as ProbeJson;
}

/** The streams of `file`, in container order. */
export async function streamsOf(file: string): Promise<ProbeStream[]> {
  return (await probeJson(file)).streams;
}

/**
 * `ffprobe -count_frames` for the first video stream plus the container duration.
 * `entries` selects the stream fields, exactly like `-show_entries stream=…`.
 */
export async function probeFrames(
  file: string,
  entries = "avg_frame_rate,nb_read_frames",
): Promise<ProbeJson> {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v",
    "error",
    "-count_frames",
    "-select_streams",
    "v:0",
    "-show_entries",
    `stream=${entries}`,
    "-show_entries",
    "format=duration",
    "-of",
    "json",
    file,
  ]);
  return JSON.parse(stdout) as ProbeJson;
}

/**
 * `ffprobe -count_frames` for every stream (no selection) plus the container
 * duration: `entries` is the `-show_entries stream=…` value.
 */
export async function probeStreamCounts(
  file: string,
  entries = "codec_type,codec_name,nb_read_frames",
): Promise<ProbeJson> {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error", "-count_frames",
    "-show_entries", `stream=${entries}`,
    "-show_entries", "format=duration", "-of", "json", file,
  ]);
  return JSON.parse(stdout) as ProbeJson;
}

/** Frames the first video stream actually decodes to. */
export async function frameCount(file: string): Promise<number> {
  const probe = await probeFrames(file, "nb_read_frames");
  return Number(probe.streams[0]!.nb_read_frames);
}

/**
 * One `signalstats` reading (YAVG, YMIN, YMAX, …) of one decoded frame:
 * the frame at `at` seconds when given, otherwise the first frame.
 * `crop` narrows the measurement to one region.
 */
export async function lumaStat(
  file: string,
  stat: "YAVG" | "YMIN" | "YMAX",
  at?: number,
  crop?: string,
): Promise<number> {
  const readings = await lumaStatsAt(file, at, crop, [stat]);
  return readings[stat]!;
}

/** Several `signalstats` readings of the same decoded frame, in one ffmpeg run. */
export async function lumaStatsAt(
  file: string,
  at: number | undefined,
  crop: string | undefined,
  stats: readonly ("YAVG" | "YMIN" | "YMAX")[],
): Promise<Record<string, number>> {
  const { stdout } = await execFileAsync("ffmpeg", [
    "-v", "info", "-nostdin", "-y",
    ...(at === undefined ? [] : ["-ss", String(at)]),
    "-i", file,
    "-vf", `${crop === undefined ? "" : `${crop},`}signalstats,metadata=mode=print:file=-`,
    "-frames:v", "1", "-an", "-f", "null", "-",
  ]);
  const readings: Record<string, number> = {};
  for (const stat of stats) {
    readings[stat] = Number(new RegExp(`lavfi\\.signalstats\\.${stat}=([0-9.]+)`).exec(stdout)?.[1]);
  }
  return readings;
}

/** Mean luma (YAVG) of one decoded frame; `crop` narrows it to one region. */
export async function meanLuma(file: string, at?: number, crop?: string): Promise<number> {
  return lumaStat(file, "YAVG", at, crop);
}

/** Mean luma of `crop` at `at` seconds of `file`. */
export async function meanLumaInCrop(file: string, crop: string, at?: number): Promise<number> {
  return lumaStat(file, "YAVG", at, crop);
}

/**
 * Brightest pixel of the difference between one frame of `left` at `leftSec`
 * and one frame of `right` at `rightSec`: `scale` conforms both sides first,
 * `crop` restricts the difference to one region.
 */
export async function frameDifference(
  mediaDir: string,
  left: string,
  leftSec: number,
  right: string,
  rightSec: number,
  options: { scale?: { width: number; height: number }; crop?: string } = {},
): Promise<number> {
  const grab = async (file: string, seconds: number, tag: string) => {
    const frame = path.join(mediaDir, `${tag}.png`);
    await execFileAsync("ffmpeg", [
      "-v", "error", "-y", "-ss", String(seconds), "-i", file, "-frames:v", "1", frame,
    ]);
    return frame;
  };
  const a = await grab(left, leftSec, `l-${leftSec}`);
  const b = await grab(right, rightSec, `r-${rightSec}`);
  const blend =
    options.scale === undefined
      ? "[0:v][1:v]"
      : `[0:v]scale=${options.scale.width}:${options.scale.height}[a];[1:v]scale=${options.scale.width}:${options.scale.height}[b];[a][b]`;
  const crop = options.crop === undefined ? "" : `,${options.crop}`;
  const { stdout } = await execFileAsync("ffmpeg", [
    "-v", "info", "-nostdin", "-y", "-i", a, "-i", b,
    "-filter_complex",
    `${blend}blend=all_mode=difference,format=gray${crop},signalstats,metadata=mode=print:file=-`,
    "-frames:v", "1", "-f", "null", "-",
  ]);
  return Number(/lavfi\.signalstats\.YMAX=([0-9.]+)/.exec(stdout)?.[1]);
}

/** Min/max luma over every frame between `from` and `to` seconds of `file`. */
export async function lumaWindow(
  file: string,
  from: number,
  to: number,
): Promise<{ min: number; max: number }> {
  const { stdout } = await execFileAsync("ffmpeg", [
    "-v",
    "info",
    "-nostdin",
    "-y",
    "-i",
    file,
    "-vf",
    `select='between(t,${from},${to})',signalstats,metadata=mode=print:file=-`,
    "-an",
    "-f",
    "null",
    "-",
  ]);
  const values = [...stdout.matchAll(/lavfi\.signalstats\.YAVG=([0-9.]+)/g)].map((match) =>
    Number(match[1]),
  );
  expect(values.length).toBeGreaterThan(5);
  return { min: Math.min(...values), max: Math.max(...values) };
}

/** Decodes `file` end to end; a corrupt stream fails the ffmpeg run. */
export async function decodeCheck(file: string): Promise<void> {
  await execFileAsync("ffmpeg", ["-v", "error", "-xerror", "-i", file, "-f", "null", "-"]);
}

/** Presentation times of the key frames of the first video stream, in seconds. */
export const keyFrameTimes = async (file: string) => {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-skip_frame", "nokey",
    "-show_entries", "frame=pts_time", "-of", "csv=p=0", file,
  ]);
  return stdout
    .split("\n")
    .map((line) => line.trim().replace(/,$/, ""))
    .filter(Boolean)
    .map((value) => Math.round(Number(value) * 1000) / 1000);
};

/** The `key_frame` flag of every frame of the first video stream, one per line. */
export async function keyFrameFlags(file: string): Promise<string> {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-show_entries", "frame=key_frame",
    "-of", "csv=p=0", file,
  ]);
  return stdout;
}

/** Bitrate of the delivered picture stream, in kbps. */
export const videoBitrateKbps = async (file: string) => {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error", "-select_streams", "v:0",
    "-show_entries", "stream=bit_rate", "-of", "csv=p=0", file,
  ]);
  return Number(stdout.trim().replace(/,$/, "")) / 1000;
};

/** The H.264 level the first video stream declares. */
export async function h264Level(file: string): Promise<number> {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error", "-select_streams", "v:0",
    "-show_entries", "stream=level", "-of", "csv=p=0", file,
  ]);
  return Number(stdout.trim().replace(/,$/, ""));
}

/** The pixel aspect ratio the first video stream signals, as ffprobe prints it. */
export async function pixelAspect(file: string): Promise<string> {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error", "-select_streams", "v:0",
    "-show_entries", "stream=sample_aspect_ratio", "-of", "csv=p=0", file,
  ]);
  return stdout.trim();
}

/**
 * Raw `ffprobe … -of json` stdout, for the call sites that parse the JSON
 * themselves: `entries` are `-show_entries` values, `select` is `-select_streams`.
 */
export async function ffprobeJsonText(
  file: string,
  entries: string[],
  select?: string,
): Promise<string> {
  const args = ["-v", "error"];
  if (select !== undefined) args.push("-select_streams", select);
  for (const entry of entries) args.push("-show_entries", entry);
  args.push("-of", "json", file);
  const { stdout } = await execFileAsync("ffprobe", args);
  return stdout;
}

/** The first subtitle stream of `file`, converted to SRT text. */
export async function subtitleSrt(file: string): Promise<string> {
  const { stdout } = await execFileAsync("ffmpeg", [
    "-v", "error", "-i", file, "-map", "0:s:0", "-f", "srt", "-",
  ]);
  return stdout;
}

/** Imports a local file and returns what a plan needs to address it. */
export const importMedia = async (
  client: AveClient,
  projectId: string,
  file: string,
  tag: string,
) => {
  const bytes = await readFile(file);
  const asset = await new SourceImport(
    projectId,
    {
      name: path.basename(file),
      size: bytes.byteLength,
      type: "video/mp4",
      slice: (s = 0, e = bytes.byteLength) => ({
        arrayBuffer: async () => new Uint8Array(bytes.subarray(s, e)).buffer,
      }),
    },
    `${tag}-up`,
  ).transfer(createUploadChannels(client), sha256HexBrowserSafe);
  const analyzed = await client.call<{ job: JobSnapshot }>("video.v1.analyze_asset", {
    requestId: `${tag}-an`,
    projectId,
    assetId: asset.assetId,
  });
  await waitForJobTerminal(client, projectId, analyzed.job.jobId, ["completed"]);
  return asset;
};

/** Imports the golden 2 s clip. */
export const importGolden = (client: AveClient, projectId: string, mediaDir: string, tag: string) =>
  importMedia(client, projectId, path.join(mediaDir, "cfr_25fps_av.mp4"), tag);

/** One 2 s clip of the imported asset, ready to be delivered. */
export const clipDraft = (
  project: { projectId: string; revision: string; baseAssetManifestHash: string },
  asset: Awaited<ReturnType<typeof importMedia>>,
  ids: { tag: string; intent: string },
): EditPlanDraftV1 => {
  const video = asset.streams.find((stream) => stream.kind === "video")!;
  return {
    schemaVersion: "video.edit-plan/v1",
    projectId: project.projectId,
    baseTimelineRevision: project.revision,
    baseAssetManifestHash: project.baseAssetManifestHash,
    preferredDeterministicBackendId: "ffmpeg",
    intent: ids.intent,
    trimOperations: [
      {
        opId: `trim-${ids.tag}-1`,
        order: "1",
        trackId: "v1",
        clipId: `clip-${ids.tag}-1`,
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
};

/** Runs the preview → final → export approval chain and returns the completed export job. */
export const runToExport = async (
  client: AveClient,
  projectId: string,
  draft: EditPlanDraftV1,
  tag: string,
): Promise<JobSnapshot> => {
  const snapshot = await client.getProject(projectId);
  const { approval } = await client.submitPlan({
    requestId: `${tag}-plan`,
    runId: `${tag}-run`,
    toolCallId: `${tag}-tc`,
    draft: { ...draft, baseTimelineRevision: snapshot.revision },
  });
  const decided = await client.decideApproval({
    requestId: `${tag}-dec-prev`,
    approvalId: approval.approvalId,
    expectedRevision: snapshot.revision,
    decision: "approve",
  });
  const preview = await client.createJob({
    requestId: `${tag}-job-prev`,
    projectId,
    approvalId: approval.approvalId,
    grantId: decided.grant!.grantId,
    expectedRevision: snapshot.revision,
  });
  await waitForJobTerminal(client, projectId, preview.job.jobId, ["awaiting_review"]);

  const afterPreview = await client.getProject(projectId);
  const finalApproval = afterPreview.approvals.find(
    (a) => a.purpose === "final" && a.status === "pending",
  )!;
  const finalDecided = await client.decideApproval({
    requestId: `${tag}-dec-final`,
    approvalId: finalApproval.approvalId,
    expectedRevision: snapshot.revision,
    decision: "approve",
  });
  const final = await client.createJob({
    requestId: `${tag}-job-final`,
    projectId,
    approvalId: finalApproval.approvalId,
    grantId: finalDecided.grant!.grantId,
    expectedRevision: snapshot.revision,
  });
  await waitForJobTerminal(client, projectId, final.job.jobId, ["awaiting_delivery_approval"]);

  const afterFinal = await client.getProject(projectId);
  const exportApproval = afterFinal.approvals.find(
    (a) => a.purpose === "export" && a.status === "pending",
  )!;
  const exportDecided = await client.decideApproval({
    requestId: `${tag}-dec-export`,
    approvalId: exportApproval.approvalId,
    expectedRevision: snapshot.revision,
    decision: "approve",
  });
  const exported = await client.createJob({
    requestId: `${tag}-job-export`,
    projectId,
    approvalId: exportApproval.approvalId,
    grantId: exportDecided.grant!.grantId,
    expectedRevision: snapshot.revision,
  });
  return waitForJobTerminal(client, projectId, exported.job.jobId, ["completed"]);
};

/** Runs an approved plan all the way to the delivered file and returns its bytes. */
export const deliver = async (
  client: AveClient,
  draft: EditPlanDraftV1,
  mediaDir: string,
  tag: string,
) => {
  const done = await runToExport(client, draft.projectId, draft, tag);
  const output = done.artifacts.find((artifact) => artifact.kind === "export")!;
  const bytes = await downloadArtifactBytes(
    client,
    { projectId: draft.projectId, assetId: output.artifactId, revision: output.revision },
    sha256HexBrowserSafe,
  );
  const file = path.join(mediaDir, `${tag}-final.mp4`);
  await writeFile(file, bytes.bytes);
  return file;
};

/**
 * Per-file test scope: temp dirs, daemons and clients that this file started.
 * `cleanup()` is the one `afterEach` hook every E2E file registers.
 */
export interface TestHarness {
  readonly tempDirs: string[];
  readonly daemons: AveDaemon[];
  makeTempDir(prefix: string): Promise<string>;
  /** `home: "mediaDir"` keeps the daemon home inside the media dir, as the older cases do. */
  openWorkbench(
    prefix: string,
    home?: "sibling" | "mediaDir",
  ): Promise<{ mediaDir: string; client: AveClient }>;
  /** Daemon on an already created home dir, plus a connected localOwner client. */
  startWorkbench(aveHome: string): Promise<{ client: AveClient }>;
  cleanup(): Promise<void>;
}

/** Creates an isolated scope; call `cleanup()` from `afterEach`. */
export function createHarness(): TestHarness {
  const tempDirs: string[] = [];
  const daemons: AveDaemon[] = [];

  const makeTempDir = async (prefix: string): Promise<string> => {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  /** Starts a daemon and a connected client for a test in its own temp home. */
  const openWorkbench = async (prefix: string, home: "sibling" | "mediaDir" = "sibling") => {
    const mediaDir = await makeTempDir(prefix);
    const aveHome = home === "mediaDir" ? mediaDir : await makeTempDir(`${prefix}home-`);
    const daemon = await AveDaemon.create({ aveHome });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    return { mediaDir, client };
  };

  /** Starts a daemon on an already created home dir and connects a localOwner client. */
  const startWorkbench = async (aveHome: string) => {
    const daemon = await AveDaemon.create({ aveHome });
    daemons.push(daemon);
    const addr = await daemon.start();
    const client = new AveClient({
      url: addr.wsUrl,
      auth: { kind: "localOwner", token: addr.ownerToken },
      WebSocketImpl: WebSocket as unknown as new (url: string) => never,
      reconnect: false,
    });
    await client.connect();
    return { client };
  };

  const cleanup = async () => {
    while (daemons.length) {
      await daemons.pop()!.stop().catch(() => {});
    }
    while (tempDirs.length) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  };

  return { tempDirs, daemons, makeTempDir, openWorkbench, startWorkbench, cleanup };
}
