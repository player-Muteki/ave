import {
  STILL_ONLY_SEQUENCE_RATE,
  TRANSITION_KINDS,
  VACE_MODEL,
  VACE_PROFILE,
  editorFailure,
  type CaptionStyle,
  type EditPlanDraftV1,
  type Rational,
  type SourceAsset,
} from "@ave/contracts";
import { assertPositiveRange, rationalAdd, rationalCompare, rationalEquals, rationalSeconds, rationalSub } from "./rational.js";

/** Shortest keyframe interval worth authoring (every frame is 1). */
export const MIN_DELIVERY_KEYFRAMES = 1;
/** Longest keyframe interval worth authoring (20 s of 30 fps). */
export const MAX_DELIVERY_KEYFRAMES = 600;

/**
 * Most a delivered pixel may stretch either way — FilmCraft's `MAX_PIXEL_ASPECT`
 * (8:1 or 1:8). Real footage stays well inside it (2:1 for 2x anamorphic, 4:3 for
 * HDV, 10:11 for NTSC DV); a ratio beyond it is a damaged file, not a choice.
 */
export const MAX_DELIVERY_PIXEL_ASPECT = 8;

/**
 * Transition looks the renderer can draw (FilmCraft's Video Transitions). The
 * list lives in the contract — `TRANSITION_KINDS` — and is only read here; a new
 * look is one edit there, never a second hand-copied array in this layer.
 */
export const TRANSITION_LOOKS = TRANSITION_KINDS;

/**
 * The H.264 levels worth signalling, with the two limits that decide whether a
 * delivery fits: the largest frame in macroblocks (`MaxFS`) and the macroblocks
 * per second the level can code (`MaxMBPS`). FilmCraft stores the level as
 * `h264_level: Option<u8>` (×10) and documents that a level below what the
 * stream needs is raised; this table is what makes "needs" computable.
 */
export const H264_LEVELS: readonly { level: number; maxFs: number; maxMbps: number }[] = [
  { level: 10, maxFs: 99, maxMbps: 1485 },
  { level: 11, maxFs: 396, maxMbps: 3000 },
  { level: 12, maxFs: 396, maxMbps: 6000 },
  { level: 13, maxFs: 396, maxMbps: 11880 },
  { level: 20, maxFs: 396, maxMbps: 11880 },
  { level: 21, maxFs: 792, maxMbps: 19800 },
  { level: 22, maxFs: 1620, maxMbps: 20250 },
  { level: 30, maxFs: 1620, maxMbps: 40500 },
  { level: 31, maxFs: 3600, maxMbps: 108000 },
  { level: 32, maxFs: 5120, maxMbps: 216000 },
  { level: 40, maxFs: 8192, maxMbps: 245760 },
  { level: 41, maxFs: 8192, maxMbps: 245760 },
  { level: 42, maxFs: 8704, maxMbps: 522240 },
  { level: 50, maxFs: 22080, maxMbps: 589824 },
  { level: 51, maxFs: 36864, maxMbps: 983040 },
  { level: 52, maxFs: 36864, maxMbps: 2073600 },
  { level: 60, maxFs: 139264, maxMbps: 4177920 },
  { level: 61, maxFs: 139264, maxMbps: 8355840 },
  { level: 62, maxFs: 139264, maxMbps: 16711680 },
];

/** Level ×10 values the plan may author (a string in the contract). */
export const H264_LEVEL_VALUES: readonly number[] = H264_LEVELS.map((entry) => entry.level);

/**
 * The lowest level that can carry a `width` x `height` picture at `fps` — the
 * number a too-low authored level is raised to. A frame is counted in whole
 * macroblocks, and the level has to code both the frame and the frame rate.
 */
export function minimumH264Level(width: number, height: number, fps: number): number {
  const fs = Math.ceil(width / 16) * Math.ceil(height / 16);
  const mbps = fs * fps;
  const fit = H264_LEVELS.find((entry) => fs <= entry.maxFs && mbps <= entry.maxMbps);
  return fit ? fit.level : H264_LEVELS[H264_LEVELS.length - 1]!.level;
}

/** Lowest video bitrate cap worth writing (below this the picture has nothing). */
export const MIN_DELIVERY_KBPS = 100;
/** Highest video bitrate cap worth writing (an 8K intermediate stream). */
export const MAX_DELIVERY_KBPS = 200_000;

/** Quietest delivery target a programme could need (a very dynamic film trailer). */
export const MIN_DELIVERY_LUFS = -36;
/** Loudest delivery target worth writing (anything above −9 pins the mix to 0 dBFS). */
export const MAX_DELIVERY_LUFS = -9;
/** Style used by a burned-in cue that does not state one: centred, bottom band, medium tier. */
export const DEFAULT_CAPTION_STYLE: CaptionStyle = {
  anchor: "bottom",
  size: "medium",
  color: "white",
  outline: "thin",
  background: "none",
};

/** Playback speeds the preview profile can render; absent means 1×. */
export const MIN_CLIP_SPEED = { num: "1", den: "4" } as const;
export const MAX_CLIP_SPEED = { num: "4", den: "1" } as const;
/**
 * Longest single segment the preview profile will play backwards. FFmpeg's
 * `reverse` buffers the whole segment before it can emit the first frame, so a
 * bound is part of the contract: at 25 fps this is ~750 frames of raw picture.
 */
export const MAX_REVERSE_SECONDS = { num: "30", den: "1" } as const;

/**
 * The source a segment consumes at its authored speed: FilmCraft reads
 * `TrackItem.duration × speed` out of the media the same way. `setpts` (picture)
 * and `atempo` (sound) then play that window back inside the timeline slot.
 */
export function consumedSourceDuration(op: {
  recordRange: { duration: Rational };
  speed?: Rational;
}): Rational {
  const speed = op.speed ?? { num: "1", den: "1" };
  return {
    num: (BigInt(op.recordRange.duration.num) * BigInt(speed.num)).toString(),
    den: (BigInt(op.recordRange.duration.den) * BigInt(speed.den)).toString(),
  };
}

/** True when the speed sits inside the renderable window (0.25× … 4×). */
export function isRenderableSpeed(speed: Rational): boolean {
  const within = (a: Rational, b: Rational) =>
    BigInt(a.num) * BigInt(b.den) >= BigInt(b.num) * BigInt(a.den);
  return (
    !speed.num.startsWith("-") &&
    !speed.den.startsWith("-") &&
    BigInt(speed.num) > 0n &&
    BigInt(speed.den) > 0n &&
    within(speed, MIN_CLIP_SPEED) &&
    within(MAX_CLIP_SPEED, speed)
  );
}

/**
 * Resolve the drawing style of one cue. Metadata cues never reach the burn-in
 * filter, so the default style only ever describes a burned-in cue.
 */
export function resolveCaptionStyle(cue: { style?: CaptionStyle }): CaptionStyle {
  // A style field is optional per knob, so a cue that only says "top, large" still
  // has to name its colour and outline: the renderer reads one complete style.
  return { ...DEFAULT_CAPTION_STYLE, ...cue.style };
}

/**
 * Validate preview profile constraints for a draft plan before approval or dispatch.
 */
export function assertRenderablePreview(draft: EditPlanDraftV1): void {
  if (draft.preferredDeterministicBackendId === "filmcraft") {
    editorFailure("CAPABILITY_UNAVAILABLE", 'Set preferredDeterministicBackendId to "ffmpeg" for preview');
  }
  if (draft.qaRequirements.length) {
    editorFailure("CAPABILITY_UNAVAILABLE", "Set qaRequirements to []; the renderer performs its own QA");
  }
  if (draft.externalDestinations.length) {
    editorFailure("CAPABILITY_UNAVAILABLE", "Set externalDestinations to []; delivery requires separate approval");
  }
  if (draft.generationRequests.some((g) => g.providerProfileId !== VACE_PROFILE)) {
    editorFailure("CAPABILITY_UNAVAILABLE", "Unsupported generationRequests provider profile");
  }
  if (draft.generationRequests.length) {
    const [g] = draft.generationRequests;
    if (
      draft.generationRequests.length !== 1 ||
      draft.trimOperations.length !== 1 ||
      draft.audioOperations.length ||
      draft.transformOperations.length ||
      draft.transitionOperations.length ||
      draft.subtitleOperations.length ||
      draft.trimOperations[0]?.fadeIn ||
      draft.trimOperations[0]?.fadeOut ||
      draft.trimOperations[0]?.pixelProgram ||
      draft.trimOperations[0]?.trackId !== "v1" ||
      !g?.maskApprovalId ||
      g.frameCount !== "9" ||
      g.referenceAssetIds.length ||
      g.seedPolicy !== "fixed" ||
      BigInt(g.seed) > 4294967295n ||
      draft.maxCostMicros !== "0" ||
      g.maxCostMicros !== "0" ||
      g.modelId !== VACE_MODEL ||
      !g.prompt.trim() ||
      g.prompt.length > 2048 ||
      g.negativePrompt.length > 2048
    ) {
      editorFailure(
        "CAPABILITY_UNAVAILABLE",
        "Local VACE requires one approved nine-frame shot, a fixed seed and the pinned model",
      );
    }
  }
  if (draft.audioOperations.length > 64) {
    editorFailure("CAPABILITY_UNAVAILABLE", "At most 64 audio operations per plan");
  }
  const audioByClip = new Map<string, number>();
  for (const op of draft.audioOperations) {
    if (audioByClip.has(op.clipId)) {
      editorFailure("CAPABILITY_UNAVAILABLE", "At most one audio operation per clip");
    }
    audioByClip.set(op.clipId, 1);
    const trim = draft.trimOperations.find((t) => t.clipId === op.clipId);
    if (!trim) editorFailure("CAPABILITY_UNAVAILABLE", "Audio operations must target trim clips");
    // `reverse` is one decision for the segment, carried by its trim: a flag on
    // the audio operation would be ignored, so it is refused instead.
    if (op.reverse) {
      editorFailure(
        "CAPABILITY_UNAVAILABLE",
        "Put reverse on the trim operation, not on its audio operation",
      );
    }
    // A frame hold is a picture fact as well: the sound keeps reading its own
    // window, so a hold on the audio operation would be ignored.
    if (op.frameHold) {
      editorFailure(
        "CAPABILITY_UNAVAILABLE",
        "Put frameHold on the trim operation, not on its audio operation",
      );
    }
    if (trim.trackId !== "v1") editorFailure("CAPABILITY_UNAVAILABLE", "Audio operations must target the main track");
    if (
      !rationalEquals(op.recordRange.start, trim.recordRange.start) ||
      !rationalEquals(op.recordRange.duration, trim.recordRange.duration)
    ) {
      editorFailure("CAPABILITY_UNAVAILABLE", "Audio record range must match its trim clip");
    }
    // The sound follows the picture: a sped-up segment consumes the same source
    // window its trim does, so the audio operation copies the trim's source range.
    if (
      !rationalEquals(op.sourceRange.duration, trim.sourceRange.duration) ||
      !rationalEquals(op.sourceRange.start, trim.sourceRange.start)
    ) {
      editorFailure("CAPABILITY_UNAVAILABLE", "Audio source range must match its trim clip");
    }
    const fadeSum = rationalAdd(op.fadeIn ?? { num: "0", den: "1" }, op.fadeOut ?? { num: "0", den: "1" });
    if (
      BigInt(fadeSum.num) * BigInt(op.recordRange.duration.den) >
      BigInt(op.recordRange.duration.num) * BigInt(fadeSum.den)
    ) {
      editorFailure("CAPABILITY_UNAVAILABLE", "Audio fades must fit the clip duration");
    }
    // Clip gain reaches the encoder as a `volume=<dB>` filter; keep a planner from
    // asking for a gain far outside any mixer's range.
    if (Math.abs(Number(op.gainMilli)) > 60_000) {
      editorFailure("CAPABILITY_UNAVAILABLE", "Clip gain must stay within ±60 dB");
    }
  }
  // The track strip sits after the segment mix, so its only constraints are the
  // track it names and the fader range: a mute is expressible on any program.
  const trackOps = draft.audioTrackOperations ?? [];
  const seenTracks = new Set<string>();
  for (const op of trackOps) {
    if (op.trackId !== "v1") {
      editorFailure("CAPABILITY_UNAVAILABLE", "Audio track operations target the main track (v1)");
    }
    if (seenTracks.has(op.trackId)) {
      editorFailure("CAPABILITY_UNAVAILABLE", "At most one audio track operation per track");
    }
    seenTracks.add(op.trackId);
    if (Math.abs(Number(op.gainMilli)) > 60_000) {
      editorFailure("CAPABILITY_UNAVAILABLE", "Track gain must stay within ±60 dB");
    }
  }

  // The delivery frame is the one geometry every segment is fitted into; the
  // encoder is 4:2:0, so an odd side cannot be encoded at all. The bounds match
  // `OutputFrameSchema` — a plan may also arrive from the database, not only
  // from the RPC schema.
  if (draft.outputFrame) {
    const { width, height } = draft.outputFrame;
    if (width % 2 !== 0 || height % 2 !== 0) {
      editorFailure("CAPABILITY_UNAVAILABLE", "Output frame sides must be even for 4:2:0");
    }
    if (width < 64 || height < 64 || width > 3840 || height > 3840) {
      editorFailure("CAPABILITY_UNAVAILABLE", "Output frame sides must stay within 64-3840 pixels");
    }
  }

  if (draft.subtitleOperations.length > 64) {
    editorFailure("CAPABILITY_UNAVAILABLE", "At most 64 subtitle cues per plan");
  }
  const ops = draft.trimOperations;
  if (ops.length === 0) editorFailure("CAPABILITY_UNAVAILABLE", "At least one trim operation is required");
  if (ops.length > 64) editorFailure("CAPABILITY_UNAVAILABLE", "At most 64 segments per plan in this profile");

  const clipIds = new Set<string>();
  for (const op of ops) {
    if (clipIds.has(op.clipId)) editorFailure("CAPABILITY_UNAVAILABLE", "Duplicate clipId in trim operations");
    clipIds.add(op.clipId);
    if (BigInt(op.sourceRange.duration.num) <= 0n || BigInt(op.recordRange.duration.num) <= 0n) {
      editorFailure("CAPABILITY_UNAVAILABLE", "Segment duration must be positive");
    }
    if (
      op.sourceRange.start.num.startsWith("-") ||
      op.recordRange.start.num.startsWith("-") ||
      op.sourceRange.duration.num.startsWith("-")
    ) {
      editorFailure("CAPABILITY_UNAVAILABLE", "Segment ranges must be non-negative");
    }
  }

  const tracks = new Map<string, typeof ops>();
  for (const op of ops) {
    const list = tracks.get(op.trackId) ?? [];
    list.push(op);
    tracks.set(op.trackId, list);
  }
  if (tracks.size > 2 || !tracks.has("v1") || [...tracks.keys()].some((t) => t !== "v1" && t !== "v2")) {
    editorFailure("CAPABILITY_UNAVAILABLE", "Only tracks v1 (main) and v2 (overlay) are supported");
  }

  let mainTotal: Rational = { num: "0", den: "1" };
  for (const [trackId, list] of tracks) {
    // The main track starts at zero; the overlay track may start later, which is
    // how a picture-in-picture appears part-way through the program. Either way
    // a track is dense from its own first segment.
    let cursor: Rational = list[0]!.recordRange.start;
    list.forEach((op, k) => {
      if (op.order !== String(k + 1)) {
        editorFailure("CAPABILITY_UNAVAILABLE", `Expected trimOperations.order "${k + 1}" for segment ${k + 1} on ${trackId}`);
      }
    });
    for (const op of list) {
      if (op.pixelProgram?.activeRange) assertPositiveRange(op.pixelProgram.activeRange);
      if (op.overlayX !== undefined || op.overlayY !== undefined) {
        if (trackId === "v1") {
          editorFailure("CAPABILITY_UNAVAILABLE", "Omit overlayX and overlayY on v1, including zero offsets");
        }
        if (op.overlayX === undefined || op.overlayY === undefined) {
          editorFailure("CAPABILITY_UNAVAILABLE", "Set both overlayX and overlayY when positioning a v2 segment");
        }
      }
      if (!rationalEquals(op.recordRange.start, cursor)) {
        editorFailure("CAPABILITY_UNAVAILABLE", "Timeline gaps or overlaps are not supported by this preview profile");
      }
      if (op.speed && !isRenderableSpeed(op.speed)) {
        editorFailure("CAPABILITY_UNAVAILABLE", "Clip speed must stay between 0.25x and 4x");
      }
      if (
        op.reverse &&
        BigInt(op.recordRange.duration.num) * BigInt(MAX_REVERSE_SECONDS.den) >
          BigInt(MAX_REVERSE_SECONDS.num) * BigInt(op.recordRange.duration.den)
      ) {
        editorFailure(
          "CAPABILITY_UNAVAILABLE",
          "A reversed segment cannot be longer than 30 seconds",
        );
      }
      if (op.frameHold) {
        // FilmCraft snaps the hold to the clip's rate and keeps it inside the
        // clip's own media window; a hold outside the window would show a frame
        // the segment never claimed to read.
        if (
          op.frameHold.num.startsWith("-") ||
          BigInt(op.frameHold.num) < 0n ||
          rationalCompare(op.frameHold, op.sourceRange.start) < 0 ||
          rationalCompare(
            op.frameHold,
            rationalAdd(op.sourceRange.start, op.sourceRange.duration),
          ) >= 0
        ) {
          editorFailure(
            "CAPABILITY_UNAVAILABLE",
            "A frame hold must be a media time inside the segment's source range",
          );
        }
        if (op.reverse) {
          editorFailure("CAPABILITY_UNAVAILABLE", "A frozen picture cannot be reversed");
        }
        if (op.speed && !rationalEquals(op.speed, { num: "1", den: "1" })) {
          editorFailure("CAPABILITY_UNAVAILABLE", "A frozen picture cannot carry a playback speed");
        }
      }
      // The source a segment consumes is its timeline length times its speed; at
      // 1x that is exactly the old "no retiming" rule.
      if (!rationalEquals(op.sourceRange.duration, consumedSourceDuration(op))) {
        editorFailure(
          "CAPABILITY_UNAVAILABLE",
          "A segment's source range must be its record range times its speed",
        );
      }
      const fadeSum = rationalAdd(op.fadeIn ?? { num: "0", den: "1" }, op.fadeOut ?? { num: "0", den: "1" });
      if (
        BigInt(fadeSum.num) * BigInt(op.recordRange.duration.den) >
        BigInt(op.recordRange.duration.num) * BigInt(fadeSum.den)
      ) {
        editorFailure("CAPABILITY_UNAVAILABLE", "Video fades must fit the segment duration");
      }
      cursor = rationalAdd(cursor, op.recordRange.duration);
    }
    if (trackId === "v1") mainTotal = cursor;
  }

  // A crossfade ends on the cut and shortens the program: cue times are written
  // straight into the SRT, so the bound is the rendered duration, not the sum of
  // the record ranges.
  for (const tr of draft.transitionOperations) {
    if (!ops.some((op) => op.trackId === "v1" && op.clipId === tr.leftClipId)) continue;
    mainTotal = rationalSub(mainTotal, tr.duration);
  }

  // The overlay is composited over the dissolved program, so it has to fit
  // inside it: an overlay that starts after the last frame would never be seen.
  const overlayOps = tracks.get("v2") ?? [];
  if (overlayOps.length) {
    const overlayStart = overlayOps[0]!.recordRange.start;
    const overlayTotal = overlayOps.reduce(
      (acc, op) => rationalAdd(acc, op.recordRange.duration),
      { num: "0", den: "1" } as Rational,
    );
    if (rationalCompare(rationalAdd(overlayStart, overlayTotal), mainTotal) > 0) {
      editorFailure(
        "CAPABILITY_UNAVAILABLE",
        "Overlay segments must fit inside the program they are composited over",
      );
    }
  }

  for (const cue of draft.subtitleOperations) {
    if (!ops.some((op) => op.clipId === cue.clipId)) {
      editorFailure("CAPABILITY_UNAVAILABLE", "Subtitle cues must target trim clips");
    }
    // Style only exists in the burn-in filter graph; a mov_text sidecar carries
    // plain text and the player owns its look, so accepting a style here would
    // silently promise a placement the renderer never draws.
    if (cue.style && cue.mode !== "burn-in") {
      editorFailure(
        "CAPABILITY_UNAVAILABLE",
        "Caption style needs mode=burn-in; metadata cues are styled by the player",
      );
    }
    if (cue.range.start.num.startsWith("-") || cue.range.duration.num.startsWith("-")) {
      editorFailure("CAPABILITY_UNAVAILABLE", "Subtitle ranges must be non-negative");
    }
    const end = rationalAdd(cue.range.start, cue.range.duration);
    if (BigInt(end.num) * BigInt(mainTotal.den) > BigInt(mainTotal.num) * BigInt(end.den)) {
      editorFailure("CAPABILITY_UNAVAILABLE", "Subtitle cue extends past the output duration");
    }
  }

  const byClip = new Map(ops.map((op) => [op.clipId, op]));
  const transitionByLeft = new Map<string, number>();
  for (const tr of draft.transitionOperations) {
    // The contract enum is the real gate; this keeps the runtime refusal in one
    // place if a stored plan predates a kind. FilmCraft's Video Transitions
    // folders map onto these four looks in the renderer.
    if (!TRANSITION_LOOKS.some((kind) => kind === tr.kind)) {
      editorFailure(
        "CAPABILITY_UNAVAILABLE",
        `Only ${TRANSITION_LOOKS.join("/")} transitions are supported`,
      );
    }
    if (BigInt(tr.duration.num) <= 0n) {
      editorFailure("CAPABILITY_UNAVAILABLE", "Transition duration must be positive");
    }
    const left = byClip.get(tr.leftClipId);
    const right = byClip.get(tr.rightClipId);
    if (!left || !right) {
      editorFailure("CAPABILITY_UNAVAILABLE", "Transition endpoints must match trim clips");
    }
    const track = tracks.get(left.trackId)!;
    if (transitionByLeft.has(tr.leftClipId)) {
      editorFailure("CAPABILITY_UNAVAILABLE", "At most one transition per segment");
    }
    transitionByLeft.set(tr.leftClipId, 1);
    if (tr.clipId !== right.clipId) {
      editorFailure("CAPABILITY_UNAVAILABLE", "Transition clipId must match the right segment");
    }
    if (right.trackId !== left.trackId || track.indexOf(right) !== track.indexOf(left) + 1) {
      editorFailure("CAPABILITY_UNAVAILABLE", "Transitions must connect consecutive segments on one track");
    }
    const durLeft = BigInt(tr.duration.num) * BigInt(left.recordRange.duration.den);
    const leftLen = BigInt(left.recordRange.duration.num) * BigInt(tr.duration.den);
    const durRight = BigInt(tr.duration.num) * BigInt(right.recordRange.duration.den);
    const rightLen = BigInt(right.recordRange.duration.num) * BigInt(tr.duration.den);
    if (durLeft > leftLen || durRight > rightLen) {
      editorFailure("CAPABILITY_UNAVAILABLE", "Transition longer than an adjacent segment");
    }
  }

  const transformByClip = new Map<string, (typeof draft.transformOperations)[number]>();
  for (const tr of draft.transformOperations) {
    const trim = byClip.get(tr.clipId);
    if (!trim) editorFailure("CAPABILITY_UNAVAILABLE", "Transforms must target trim clips");
    if (
      !rationalEquals(tr.recordRange.start, trim.recordRange.start) ||
      !rationalEquals(tr.recordRange.duration, trim.recordRange.duration) ||
      !rationalEquals(tr.sourceRange.duration, tr.recordRange.duration)
    ) {
      editorFailure("CAPABILITY_UNAVAILABLE", "Transform ranges must match its trim clip without retiming");
    }
    if (transformByClip.has(tr.clipId)) {
      editorFailure("CAPABILITY_UNAVAILABLE", "At most one transform per clip");
    }
    const cropW = Number(tr.crop.width);
    const cropH = Number(tr.crop.height);
    const scaleW = Number(tr.scale.width);
    const scaleH = Number(tr.scale.height);
    if (cropW > 0 || cropH > 0) {
      if (cropW <= 0 || cropH <= 0 || cropW % 2 !== 0 || cropH % 2 !== 0) {
        editorFailure("CAPABILITY_UNAVAILABLE", "Crop dimensions must be positive and even");
      }
    }
    if (scaleW > 0 || scaleH > 0) {
      if (scaleW <= 0 || scaleH <= 0 || scaleW % 2 !== 0 || scaleH % 2 !== 0) {
        editorFailure("CAPABILITY_UNAVAILABLE", "Scaled dimensions must be positive and even");
      }
    }
    transformByClip.set(tr.clipId, tr);
  }
}

export interface DraftTimelineSummary {
  mainTrackSegments: number;
  overlayTrackSegments: number;
  mainDurationSeconds: string;
  overlayDurationSeconds: string;
  transitionCount: number;
  transitionOverlapSeconds: string;
  effectiveMainDurationSeconds: string;
  audioOperationCount: number;
  transformCount: number;
  subtitleCueCount: number;
  segments: Array<{
    clipId: string;
    trackId: string;
    startSeconds: string;
    durationSeconds: string;
    sourceAssetId: string;
  }>;
}

export function summarizeDraftTimeline(draft: EditPlanDraftV1): DraftTimelineSummary {
  const tracks = new Map<string, typeof draft.trimOperations>();
  for (const op of draft.trimOperations) {
    const list = tracks.get(op.trackId) ?? [];
    list.push(op);
    tracks.set(op.trackId, list);
  }
  const total = (list: typeof draft.trimOperations): Rational =>
    list.reduce((acc, op) => rationalAdd(acc, op.recordRange.duration), { num: "0", den: "1" });
  const main = total(tracks.get("v1") ?? []);
  const overlay = total(tracks.get("v2") ?? []);
  const overlap = draft.transitionOperations.reduce(
    (acc, tr) => rationalAdd(acc, tr.duration),
    { num: "0", den: "1" } as Rational,
  );
  return {
    mainTrackSegments: (tracks.get("v1") ?? []).length,
    overlayTrackSegments: (tracks.get("v2") ?? []).length,
    mainDurationSeconds: rationalSeconds(main),
    overlayDurationSeconds: rationalSeconds(overlay),
    transitionCount: draft.transitionOperations.length,
    transitionOverlapSeconds: rationalSeconds(overlap),
    effectiveMainDurationSeconds: rationalSeconds(rationalSub(main, overlap)),
    audioOperationCount: draft.audioOperations.length,
    transformCount: draft.transformOperations.length,
    subtitleCueCount: draft.subtitleOperations.length,
    segments: draft.trimOperations.slice(0, 64).map((op) => ({
      clipId: op.clipId,
      trackId: op.trackId,
      startSeconds: rationalSeconds(op.recordRange.start),
      durationSeconds: rationalSeconds(op.recordRange.duration),
      sourceAssetId: op.source.assetId,
    })),
  };
}

/** Validate edit plan semantics against loaded project assets and CFR frame alignment. */
export function validateEditPlanSemantics(
  draft: EditPlanDraftV1,
  assets: ReadonlyMap<string, SourceAsset>,
  hasConstantRate: (indexSha: string, streamUid: string) => boolean,
): void {
  for (const operation of draft.trimOperations) {
    assertPositiveRange(operation.sourceRange);
    assertPositiveRange(operation.recordRange);
  }
  assertRenderablePreview(draft);

  for (const operation of draft.trimOperations) {
    const asset = assets.get(operation.source.assetId);
    if (!asset || asset.original.sha256 !== operation.source.assetContentHash) {
      editorFailure("PLAN_SEMANTIC_INVALID", "The trim refers to a missing or changed asset");
    }
    const videoStream = asset.streams.find(
      (stream) => stream.streamUid === operation.source.streamUid && stream.kind === "video",
    );
    if (!videoStream) {
      editorFailure("PLAN_SEMANTIC_INVALID", "The trim must select an existing video stream");
    }
    if (videoStream.averageRate && hasConstantRate(asset.presentationIndex.sha256, videoStream.streamUid)) {
      const rate = videoStream.averageRate;
      const dur = operation.recordRange.duration;
      if ((BigInt(dur.num) * BigInt(rate.num)) % (BigInt(dur.den) * BigInt(rate.den)) !== 0n) {
        editorFailure("PLAN_SEMANTIC_INVALID", "Segment duration must align to whole frames");
      }
    }
  }

  // A concatenated sequence is encoded on one frame grid: the first main-track
  // segment that brings a constant rate defines it (the sequence rate), and the
  // renderer conforms every other segment to it. A still brings no rate — it is
  // authored onto whatever grid it is placed on — so a still-led sequence uses
  // the shared still grid, exactly as the workbench lays it out. Each main-track
  // duration must be a whole number of frames on that grid, otherwise the
  // recorded timeline would drift away from the durations the plan approved.
  const mainTrims = draft.trimOperations.filter((op) => op.trackId === "v1");
  const videoOf = (op: (typeof mainTrims)[number]) => {
    const asset = assets.get(op.source.assetId);
    const video = asset?.streams.find(
      (stream) => stream.streamUid === op.source.streamUid && stream.kind === "video",
    );
    return { asset, video };
  };
  const constantRateOf = (op: (typeof mainTrims)[number]): Rational | undefined => {
    const { asset, video } = videoOf(op);
    if (!asset || !video || video.still || !video.averageRate) return undefined;
    return hasConstantRate(asset.presentationIndex.sha256, video.streamUid)
      ? video.averageRate
      : undefined;
  };
  const holdsStill = mainTrims.some((op) => videoOf(op).video?.still === true);
  // A still is one picture looped at the grid: re-timing it would give the segment
  // a duration of its own instead of the slot the plan declares.
  for (const op of mainTrims) {
    const speed = op.speed ?? { num: "1", den: "1" };
    if (videoOf(op).video?.still && (speed.num !== "1" || speed.den !== "1")) {
      editorFailure("PLAN_SEMANTIC_INVALID", "A still picture cannot carry a playback speed");
    }
    if (videoOf(op).video?.still && op.reverse) {
      editorFailure("PLAN_SEMANTIC_INVALID", "A still picture cannot play backwards");
    }
    if (videoOf(op).video?.still && op.frameHold) {
      editorFailure("PLAN_SEMANTIC_INVALID", "A still picture is already one held frame");
    }
  }
  // An authored rate outranks every clip: it is the grid the operator chose, and
  // the renderer conforms each segment to it with `fps`. Without one the grid
  // comes from the first segment that brings it (a still brings none), and a
  // still-only sequence uses the shared still grid.
  // "No sound" and "only sound" cannot both be the answer to what the file is.
  if (draft.outputMedia === "audio" && draft.includeAudio === false) {
    editorFailure(
      "CAPABILITY_UNAVAILABLE",
      "An audio-only delivery cannot also be delivered without sound",
    );
  }
  // A cue either rides in the container as a sidecar track or is burned into the
  // picture; a file with no picture has neither place, so the plan is refused
  // instead of promising something the renderer will drop. A caption sidecar is
  // the third place, and the only one a sound-only delivery can use — FilmCraft's
  // `caption_sidecar` is written next to an `.m4a` export too.
  if (
    draft.outputMedia === "audio" &&
    draft.subtitleOperations.length > 0 &&
    !draft.outputCaptionSidecar
  ) {
    editorFailure(
      "CAPABILITY_UNAVAILABLE",
      "An audio-only delivery cannot carry subtitles: there is no picture to burn them into",
    );
  }
  // The sidecar is the cue list itself, so asking for one without cues would write
  // an empty file and call it a deliverable.
  if (draft.outputCaptionSidecar && draft.subtitleOperations.length === 0) {
    editorFailure(
      "CAPABILITY_UNAVAILABLE",
      "A caption sidecar needs at least one subtitle cue",
    );
  }
  // The delivery rate is a separate decision from the editing grid: it only says
  // The delivery rate is a separate decision from the editing grid: it only says
  // what rate the finished file is encoded at, so it is validated on its own.
  if (
    draft.outputRate &&
    (BigInt(draft.outputRate.num) <= 0n ||
      BigInt(draft.outputRate.den) <= 0n ||
      draft.outputRate.num.startsWith("-") ||
      draft.outputRate.den.startsWith("-"))
  ) {
    editorFailure("PLAN_SEMANTIC_INVALID", "The delivery frame rate must be a positive rational");
  }
  // Loudness normalization is a delivery decision like the rate: the target is
  // negative by definition (−14 LUFS for the web, −23 for EBU R128) and has to sit
  // in a range a programme could plausibly need, otherwise it is a typo.
  if (draft.outputLufs) {
    const lufs = Number(draft.outputLufs.num) / Number(draft.outputLufs.den);
    if (!draft.outputLufs.num.startsWith("-")) {
      editorFailure(
        "PLAN_SEMANTIC_INVALID",
        "The delivery loudness target must be a negative LUFS value",
      );
    }
    if (!Number.isFinite(lufs) || lufs < MIN_DELIVERY_LUFS || lufs > MAX_DELIVERY_LUFS) {
      editorFailure(
        "PLAN_SEMANTIC_INVALID",
        `The delivery loudness target must be between ${MIN_DELIVERY_LUFS} and ${MAX_DELIVERY_LUFS} LUFS`,
      );
    }
    if (draft.includeAudio === false) {
      editorFailure(
        "CAPABILITY_UNAVAILABLE",
        "A delivery without sound has nothing to normalize",
      );
    }
  }
  // Folding the mix to a channel count describes the sound that leaves: a file
  // without sound has nothing to fold, and the fold itself has no third option —
  // AVE builds a stereo mix, so `mono` (the mean of L and R) and `stereo` are what
  // the renderer can honour. Both are valid for a sound-only delivery.
  if (draft.outputAudioChannels && draft.includeAudio === false) {
    editorFailure(
      "CAPABILITY_UNAVAILABLE",
      "A delivery without sound has no channels to fold",
    );
  }
  // A keyframe interval is counted in frames of the delivered stream; zero or a
  // stretch longer than any platform asks for is a typo, not a delivery choice.
  if (draft.outputKeyframeDistance !== undefined) {
    const frames = Number(draft.outputKeyframeDistance);
    if (!Number.isInteger(frames) || frames < MIN_DELIVERY_KEYFRAMES || frames > MAX_DELIVERY_KEYFRAMES) {
      editorFailure(
        "PLAN_SEMANTIC_INVALID",
        `The keyframe interval must be ${MIN_DELIVERY_KEYFRAMES}–${MAX_DELIVERY_KEYFRAMES} frames`,
      );
    }
    if (draft.outputMedia === "audio") {
      editorFailure(
        "CAPABILITY_UNAVAILABLE",
        "An audio-only delivery has no keyframes to space",
      );
    }
  }
  // FilmCraft's `h264_level` is a level number (×10), not a free integer: 43 is
  // not a level, and a sound-only delivery has no video stream to declare one on.
  if (draft.outputH264Level !== undefined) {
    if (!H264_LEVEL_VALUES.includes(Number(draft.outputH264Level))) {
      editorFailure(
        "PLAN_SEMANTIC_INVALID",
        "The H.264 level must be one of the standard levels (10, 11, 12, 13, 20, 21, 22, 30, 31, 32, 40, 41, 42, 50, 51, 52, 60, 61, 62)",
      );
    }
    if (draft.outputMedia === "audio") {
      editorFailure(
        "CAPABILITY_UNAVAILABLE",
        "An audio-only delivery has no video level to declare",
      );
    }
  }
  // FilmCraft's `checked_par`: a zero term means "not signalled" and a ratio past
  // 8:1 either way is garbage from a damaged file, not an anamorphic master.
  if (draft.outputPixelAspect) {
    const { num, den } = draft.outputPixelAspect;
    const n = Number(num);
    const d = Number(den);
    const ratio = n / d;
    if (
      !Number.isFinite(ratio) ||
      n <= 0 ||
      d <= 0 ||
      ratio < 1 / MAX_DELIVERY_PIXEL_ASPECT ||
      ratio > MAX_DELIVERY_PIXEL_ASPECT
    ) {
      editorFailure(
        "PLAN_SEMANTIC_INVALID",
        `The pixel aspect ratio must stay within 1:${MAX_DELIVERY_PIXEL_ASPECT}–${MAX_DELIVERY_PIXEL_ASPECT}:1`,
      );
    }
    if (draft.outputMedia === "audio") {
      editorFailure(
        "CAPABILITY_UNAVAILABLE",
        "An audio-only delivery has no picture to signal a pixel aspect for",
      );
    }
  }
  // All-intra keys every frame, which is the opposite of spacing them: refusing
  // the pair beats honouring one and quietly dropping the other.
  if (draft.outputIntraOnly) {
    if (draft.outputKeyframeDistance !== undefined) {
      editorFailure(
        "PLAN_SEMANTIC_INVALID",
        "An all-intra delivery keys every frame, so it cannot also space them",
      );
    }
    if (draft.outputMedia === "audio") {
      editorFailure(
        "CAPABILITY_UNAVAILABLE",
        "An audio-only delivery has no frames to key",
      );
    }
  }
  // A bitrate cap bounds the picture stream, so it is a number a delivery can only
  // honour with a picture: an audio-only file has nothing to cap.
  if (draft.outputMaxBitrateKbps !== undefined) {
    const kbps = Number(draft.outputMaxBitrateKbps);
    if (!Number.isInteger(kbps) || kbps < MIN_DELIVERY_KBPS || kbps > MAX_DELIVERY_KBPS) {
      editorFailure(
        "PLAN_SEMANTIC_INVALID",
        `The bitrate cap must be ${MIN_DELIVERY_KBPS}–${MAX_DELIVERY_KBPS} kbps`,
      );
    }
    if (draft.outputMedia === "audio") {
      editorFailure(
        "CAPABILITY_UNAVAILABLE",
        "An audio-only delivery has no picture bitrate to cap",
      );
    }
  }
  const authoredRate = draft.sequenceRate;
  if (
    authoredRate &&
    (BigInt(authoredRate.num) <= 0n ||
      BigInt(authoredRate.den) <= 0n ||
      authoredRate.num.startsWith("-") ||
      authoredRate.den.startsWith("-"))
  ) {
    editorFailure("PLAN_SEMANTIC_INVALID", "The sequence frame rate must be a positive rational");
  }
  const sequenceRate: Rational | undefined =
    authoredRate ??
    (mainTrims.length > 1
      ? mainTrims.map(constantRateOf).find((rate) => rate !== undefined) ??
        (holdsStill ? { ...STILL_ONLY_SEQUENCE_RATE } : undefined)
      : undefined);
  // A multi-segment sequence always needs a grid; a single segment needs one only
  // when the operator authored the rate, because that is what the encoder will
  // hold it to.
  if (mainTrims.length > 1 || (authoredRate !== undefined && mainTrims.length > 0)) {
    if (!sequenceRate) {
      editorFailure(
        "PLAN_SEMANTIC_INVALID",
        "A multi-segment sequence needs a constant-frame-rate segment to define its frame grid",
      );
    }
    for (const op of mainTrims) {
      const dur = op.recordRange.duration;
      if ((BigInt(dur.num) * BigInt(sequenceRate.num)) % (BigInt(dur.den) * BigInt(sequenceRate.den)) !== 0n) {
        editorFailure(
          "PLAN_SEMANTIC_INVALID",
          "Every main-track segment must align to whole frames of the sequence frame grid",
        );
      }
    }
  }

  // What this plan delivers, in program time: FilmCraft's `ExportSettings.range`.
  // The timeline is unchanged, so the range has to be a slice of it — non-empty,
  // inside the program, and on the grid the program is encoded at, because both
  // endpoints become frame boundaries in the renderer.
  const programDuration = (() => {
    let total: Rational = { num: "0", den: "1" };
    for (const op of mainTrims) total = rationalAdd(total, op.recordRange.duration);
    for (const tr of draft.transitionOperations) {
      if (mainTrims.some((op) => op.clipId === tr.leftClipId)) {
        total = rationalSub(total, tr.duration);
      }
    }
    return total;
  })();
  const outputRange = draft.outputRange;
  if (outputRange) {
    const zero = { num: "0", den: "1" };
    if (
      outputRange.start.num.startsWith("-") ||
      outputRange.start.den.startsWith("-") ||
      outputRange.duration.num.startsWith("-") ||
      outputRange.duration.den.startsWith("-") ||
      rationalCompare(outputRange.start, zero) < 0 ||
      rationalCompare(outputRange.duration, zero) <= 0
    ) {
      editorFailure(
        "PLAN_SEMANTIC_INVALID",
        "The delivery range needs a non-negative start and a positive duration",
      );
    }
    // A multi-segment program has one grid; a single constant-rate segment is its
    // own grid, which is why a one-clip plan can still deliver a slice. A program
    // built on variable timestamps has no frame boundaries to land the edges on,
    // so it has to be trimmed instead.
    const rangeRate =
      sequenceRate ??
      (mainTrims.length === 1 ? constantRateOf(mainTrims[0]!) : undefined);
    if (!rangeRate) {
      editorFailure(
        "PLAN_SEMANTIC_INVALID",
        "A delivery range needs a constant frame rate to land on",
      );
    }
    for (const edge of [outputRange.start, outputRange.duration]) {
      if ((BigInt(edge.num) * BigInt(rangeRate.num)) % (BigInt(edge.den) * BigInt(rangeRate.den)) !== 0n) {
        editorFailure(
          "PLAN_SEMANTIC_INVALID",
          "The delivery range must align to whole frames of the sequence frame grid",
        );
      }
    }
    if (rationalCompare(rationalAdd(outputRange.start, outputRange.duration), programDuration) > 0) {
      editorFailure("PLAN_SEMANTIC_INVALID", "The delivery range must fit inside the program");
    }
  }

  const trimByClip = new Map(draft.trimOperations.map((op) => [op.clipId, op]));
  for (const tr of draft.transitionOperations) {
    const left = trimByClip.get(tr.leftClipId);
    const right = trimByClip.get(tr.rightClipId);
    const asset = left && assets.get(left.source.assetId);
    const rightAsset = right && assets.get(right.source.assetId);
    const videoStream =
      asset && left
        ? asset.streams.find(
            (stream) => stream.streamUid === left.source.streamUid && stream.kind === "video",
          )
        : undefined;
    const rightVideo =
      rightAsset && right
        ? rightAsset.streams.find(
            (stream) => stream.streamUid === right.source.streamUid && stream.kind === "video",
          )
        : undefined;
    // A transition plays *over* the two clips it joins: the renderer's `xfade`
    // offset is `left length − duration`, so a longer one has nothing to dissolve
    // from. FilmCraft keeps a transition inside both of its neighbours too; the
    // band additionally clamps to half of each so the shots still read.
    if (left && right) {
      for (const side of [left, right]) {
        if (
          BigInt(tr.duration.num) * BigInt(side.recordRange.duration.den) >
          BigInt(side.recordRange.duration.num) * BigInt(tr.duration.den)
        ) {
          editorFailure(
            "PLAN_SEMANTIC_INVALID",
            "A transition cannot be longer than either clip it joins",
          );
        }
      }
    }
    // A still has no rate to align to: it is already generated on the sequence
    // grid, so the grid rate is what its transition has to land on.
    const leftRate = videoStream?.still ? sequenceRate : videoStream?.averageRate;
    const rightRate = rightVideo?.still ? sequenceRate : rightVideo?.averageRate;
    if (leftRate) {
      if ((BigInt(tr.duration.num) * BigInt(leftRate.num)) % (BigInt(tr.duration.den) * BigInt(leftRate.den)) !== 0n) {
        editorFailure("PLAN_SEMANTIC_INVALID", "Transition duration must align to whole frames");
      }
    }
    // The preview profile crossfades with xfade/acrossfade, which need one rate on
    // both sides; a mixed-rate cut has to stay a hard cut.
    const bothConstantRate =
      Boolean(leftRate) &&
      Boolean(rightRate) &&
      Boolean(asset) &&
      Boolean(rightAsset) &&
      (videoStream!.still || hasConstantRate(asset!.presentationIndex.sha256, videoStream!.streamUid)) &&
      (rightVideo!.still || hasConstantRate(rightAsset!.presentationIndex.sha256, rightVideo!.streamUid));
    if (bothConstantRate && leftRate && rightRate && !rationalEquals(leftRate, rightRate)) {
      editorFailure(
        "PLAN_SEMANTIC_INVALID",
        "A crossfade needs the same constant frame rate on both sides",
      );
    }
  }

  if (draft.transitionOperations.length && mainTrims.length) {
    // The renderer programs audio across the whole main track during a crossfade, so
    // every main-track segment has to carry an audio stream, not just the two cut sides.
    for (const op of mainTrims) {
      const asset = assets.get(op.source.assetId);
      // A still has no sound at all; the renderer pads its segment with silence,
      // so it can sit inside a dissolved program like any other clip.
      if (videoOf(op).video?.still) continue;
      if (!asset?.streams.some((stream) => stream.kind === "audio")) {
        editorFailure(
          "PLAN_SEMANTIC_INVALID",
          "A crossfade needs an audio stream on every main-track segment",
        );
      }
      if (asset.streams.filter((stream) => stream.kind === "audio").length > 1) {
        editorFailure(
          "PLAN_SEMANTIC_INVALID",
          "A crossfade needs at most one audio stream per main-track segment",
        );
      }
    }
  }

  for (const kind of ["audio", "video"] as const) {
    const operations = kind === "audio" ? draft.audioOperations : draft.transformOperations;
    for (const operation of operations) {
      const asset = assets.get(operation.source.assetId);
      if (!asset || asset.original.sha256 !== operation.source.assetContentHash) {
        editorFailure("PLAN_SEMANTIC_INVALID", "The operation refers to a missing or changed asset");
      }
      if (
        !asset.streams.some(
          (stream) => stream.streamUid === operation.source.streamUid && stream.kind === kind,
        )
      ) {
        editorFailure("PLAN_SEMANTIC_INVALID", "The operation must select an existing stream");
      }
      assertPositiveRange(operation.sourceRange);
      assertPositiveRange(operation.recordRange);
      // A transform inherits the trim's range; a hold there would be a second,
      // silently ignored answer to "which frame does this segment show".
      if (operation.frameHold) {
        editorFailure(
          "CAPABILITY_UNAVAILABLE",
          "Put frameHold on the trim operation, not on its transform operation",
        );
      }
    }
  }
}
