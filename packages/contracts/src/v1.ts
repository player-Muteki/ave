import { z } from "zod";
import { pixelExpressionSchema } from "./pixel-program.js";

export const VIDEO_PROTOCOL_VERSION = "1" as const;
export const VIDEO_PLUGIN_ID = "video-editor" as const;
export const VACE_PROFILE = "vace-local-9f-480p-v1";
export const VACE_MODEL = "ec4d2cb062b548996b179d493fdd05340de702a1";

/**
 * How long a still picture runs when it is placed on the timeline: FilmCraft's
 * `default_still_duration` (Project Settings) and "Still Image Default
 * Duration" (Settings ▸ Timeline) both default to five seconds. A still has no
 * length of its own, so this is the only place a length comes from; the workbench
 * then floors it to the sequence frame grid.
 */
export const STILL_DEFAULT_SECONDS = 5;

/**
 * The frame grid a still-led sequence is authored on when no clip in it has a
 * constant rate of its own. FilmCraft's `SequenceSettings.frame_rate` always
 * exists (23.976 for a new sequence); AVE derives the grid from the first clip
 * that has one, so a slideshow needs this stated default instead. Both the
 * workbench and the renderer read it from here, because they must agree: the
 * still is looped at exactly the rate the band laid it out on.
 */
export const STILL_ONLY_SEQUENCE_RATE = { num: "30", den: "1" } as const;

export const AnalysisRateSchema = z.string().regex(/^[1-9][0-9]*\/[1-9][0-9]*$/);
export const ModelRefSchema = z.object({ provider: z.string().min(1).max(128), id: z.string().min(1).max(256) }).strict();
export type ModelRef = z.infer<typeof ModelRefSchema>;
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const requestId = id;
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const uint = z.string().regex(/^(0|[1-9][0-9]*)$/);

export const RationalSchema = z
  .object({
    num: z.string().regex(/^-?(0|[1-9][0-9]*)$/),
    den: z.string().regex(/^[1-9][0-9]*$/),
  })
  .strict();
export type Rational = z.infer<typeof RationalSchema>;

/**
 * Every closed vocabulary the plan carries, as one tuple each. These are the
 * single source of truth for both ends of the wire: the schemas below are built
 * from them (`z.enum(TUPLE)`), and the domain layer, the workbench and the
 * planner prompt derive from the exported type or tuple instead of restating the
 * members. A new look is one edit here and the type error it raises everywhere
 * else is the checklist — `fadeWhite`, `wipe` and `slide` each shipped in four
 * hand-copied lists before this block existed, and the planner prompt fell two
 * knobs behind the contract because nothing tied the two together.
 */
export const TRANSITION_KINDS = ["crossfade", "fade", "fadeWhite", "wipe", "slide"] as const;
export type TransitionKind = (typeof TRANSITION_KINDS)[number];
export const TRANSITION_AUDIO_CURVES = ["constantGain", "constantPower"] as const;
export type TransitionAudioCurve = (typeof TRANSITION_AUDIO_CURVES)[number];
export const OUTPUT_QUALITIES = ["high", "standard", "light"] as const;
export type OutputQuality = (typeof OUTPUT_QUALITIES)[number];
export const OUTPUT_SCALINGS = ["scaleToFit", "scaleToFill", "stretchToFill"] as const;
export type OutputScaling = (typeof OUTPUT_SCALINGS)[number];
export const OUTPUT_MEDIA_KINDS = ["video", "audio"] as const;
export type OutputMediaKind = (typeof OUTPUT_MEDIA_KINDS)[number];
export const OUTPUT_AUDIO_CHANNELS = ["mono", "stereo"] as const;
export type OutputAudioChannels = (typeof OUTPUT_AUDIO_CHANNELS)[number];
export const CAPTION_SIDECAR_FORMATS = ["srt", "vtt"] as const;
export type CaptionSidecarFormat = (typeof CAPTION_SIDECAR_FORMATS)[number];
export const SUBTITLE_MODES = ["metadata", "burn-in"] as const;
export type SubtitleMode = (typeof SUBTITLE_MODES)[number];
export const CAPTION_ANCHORS = ["bottom", "top"] as const;
export type CaptionAnchor = (typeof CAPTION_ANCHORS)[number];
export const CAPTION_SIZES = ["small", "medium", "large"] as const;
export type CaptionSize = (typeof CAPTION_SIZES)[number];
export const CAPTION_COLORS = ["white", "yellow", "black"] as const;
export type CaptionColor = (typeof CAPTION_COLORS)[number];
export const CAPTION_OUTLINES = ["none", "thin", "thick"] as const;
export type CaptionOutline = (typeof CAPTION_OUTLINES)[number];
export const CAPTION_BACKGROUNDS = ["none", "box"] as const;
export type CaptionBackground = (typeof CAPTION_BACKGROUNDS)[number];
export const ROTATIONS = ["0", "90", "180", "270"] as const;
export type RotationDegrees = (typeof ROTATIONS)[number];
export const DETERMINISTIC_BACKENDS = ["ffmpeg", "filmcraft"] as const;
export type DeterministicBackendId = (typeof DETERMINISTIC_BACKENDS)[number];
export const SEED_POLICIES = ["fixed", "random"] as const;
export type SeedPolicy = (typeof SEED_POLICIES)[number];

export const TimeRangeSchema = z
  .object({ start: RationalSchema, duration: RationalSchema })
  .strict();
export type TimeRange = z.infer<typeof TimeRangeSchema>;

/**
 * The frame the final render is delivered at (FilmCraft `SequenceSettings`
 * width/height). Segments are fitted into it — letterboxed or pillarboxed by
 * their own aspect — so a mixed-aspect sequence still delivers one size. Sides
 * are even because the encoder is 4:2:0, and the preview stays a 640x360 proxy
 * regardless of what is asked for here.
 */
export const OutputFrameSchema = z
  .object({
    width: z.number().int().min(64).max(3840),
    height: z.number().int().min(64).max(3840),
  })
  .strict();
export type OutputFrame = z.infer<typeof OutputFrameSchema>;

/**
 * How hard the final render leans on the encoder. FilmCraft keeps the same
 * decision in `ExportSettings` as a bitrate mode + kbps pair with named
 * presets; the deterministic profile exposes three CRF tiers instead, because a
 * constant-quality encode is what libx264 already does and the number stays in
 * the plan (and in the recipe hash) rather than in a hidden default.
 */
export const OutputQualitySchema = z.enum(OUTPUT_QUALITIES);

/**
 * How the assembled picture fills a delivery frame of another aspect ratio —
 * FilmCraft's `ExportSettings.scaling`, name for name. `scaleToFit` (absent
 * default) shows the whole picture with bars, `scaleToFill` fills the frame and
 * crops the overflow, `stretchToFill` fills it and distorts. It only has
 * something to act on when `outputFrame` is authored; without one the program is
 * delivered at its own geometry.
 */
export const OutputScalingSchema = z.enum(OUTPUT_SCALINGS);

export const BlobRefSchema = z
  .object({ sha256, bytes: uint, mediaType: z.string().min(1).max(128) })
  .strict();
export type BlobRef = z.infer<typeof BlobRefSchema>;

export const AssetStreamRefSchema = z
  .object({
    assetId: id,
    assetContentHash: sha256,
    streamUid: id,
    probeRevision: uint,
  })
  .strict();
export type AssetStreamRef = z.infer<typeof AssetStreamRefSchema>;

export const StreamDescriptorSchema = z
  .object({
    streamUid: id,
    streamIndex: z.number().int().nonnegative(),
    kind: z.enum(["video", "audio", "subtitle", "attachment", "data"]),
    codec: z.string().min(1),
    codecProfile: z.string().optional(),
    timeBase: RationalSchema,
    averageRate: RationalSchema.optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    sampleRate: z.number().int().positive().optional(),
    channels: z.number().int().positive().optional(),
    channelLayout: z.string().optional(),
    language: z.string().optional(),
    disposition: z.record(z.string(), z.number()),
    color: z.record(z.string(), z.string()).optional(),
    sampleAspectRatio: z.string().optional(),
    rotation: z.string().optional(),
    /**
     * Set when the stream is one still picture, not a timed video: the import
     * demuxer is an image reader (`png_pipe`, `jpeg_pipe`, `image2`, …), so the
     * file holds exactly one frame and carries no duration of its own. FilmCraft
     * records the same fact as `MediaKind::Still` on the media item; the
     * descriptor is where AVE can state it once for every client. A still has no
     * timeline length: its clips take the authored still duration, snapped to the
     * sequence frame grid (`describeSequence` in the workbench), and the renderer
     * loops the picture with `-loop 1 -framerate <grid>`.
     */
    still: z.literal(true).optional(),
  })
  .strict();
export type StreamDescriptor = z.infer<typeof StreamDescriptorSchema>;

export const PlannerAssetMetadataSchema = z.object({
  durationSeconds: z.string().nullable().optional(),
  frameCount: z.number().int().min(0).nullable().optional(),
  assetId: id,
  contentHash: sha256,
  inputStartTime: RationalSchema.optional(),
  streams: z.array(StreamDescriptorSchema.pick({
    streamUid: true, kind: true, codec: true, timeBase: true,
    averageRate: true, width: true, height: true, sampleRate: true, still: true,
  }).extend({
    startPts: RationalSchema.shape.num.optional(),
    durationTicks: uint.optional(),
  })),
}).strict();

export const SourceAssetSchema = z
  .object({
    assetId: id,
    original: BlobRefSchema,
    displayName: z.string().min(1).max(512),
    streams: z.array(StreamDescriptorSchema),
    presentationIndex: BlobRefSchema,
    probe: BlobRefSchema,
    proxy: BlobRefSchema.optional(),
    sourceNeverWritable: z.literal(true),
  })
  .strict();
export type SourceAsset = z.infer<typeof SourceAssetSchema>;

const TrimOperationSchema = z
  .object({
    opId: id,
    order: uint,
    trackId: id,
    clipId: id,
    source: AssetStreamRefSchema,
    sourceRange: TimeRangeSchema,
    recordRange: TimeRangeSchema,
    // Overlay placement, only meaningful on v2 overlay-track segments.
    overlayX: uint.optional(),
    overlayY: uint.optional(),
    // Optional video fade in/out at this segment's edges (seconds).
    fadeIn: RationalSchema.optional(),
    fadeOut: RationalSchema.optional(),
    /**
     * Playback speed of this segment, 1 when absent. FilmCraft keeps the same
     * number on every `TrackItem` (`speed`, negative = reverse) and reads the
     * media it consumes as `duration × speed`; here `recordRange.duration` stays
     * the timeline length and `sourceRange.duration` is what the segment consumes,
     * so a 2× clip shows twice as much source in the same slot. The renderer
     * re-times the picture with `setpts` and the sound with `atempo`, which is why
     * AVE offers a ladder (0.5× / 1× / 2×) rather than an arbitrary float: those
     * are the factors `atempo` applies in one stage without changing pitch.
     */
    speed: RationalSchema.optional(),
    /**
     * Play the segment's picture and sound backwards, as FilmCraft's
     * `TrackItem.reverse` does (it is a separate column from `speed`, so a clip
     * can be reversed *and* re-timed). The source range is still read forwards
     * from `sourceRange.start`; the renderer buffers that window and plays it
     * back from its end, which is why the plan cannot promise more than
     * `MAX_REVERSE_SECONDS` of reversed media per segment.
     */
    reverse: z.boolean().optional(),
    /**
     * Freeze this segment's picture on one media time, as FilmCraft's
     * `TrackItem.frame_hold` does: every frame of the segment shows the frame that
     * starts at `frameHold`, while the sound keeps reading `sourceRange` normally
     * (FilmCraft's hold is a picture property; the audio clip plays on). The value
     * must sit inside `sourceRange`, and a held segment cannot be reversed or
     * re-timed — a frozen picture has no direction and no speed.
     */
    frameHold: RationalSchema.optional(),
  })
  .strict();
export const PixelProgramSchema = z.object({
  red: pixelExpressionSchema,
  green: pixelExpressionSchema,
  blue: pixelExpressionSchema,
  /** Half-open range in track time. Absent applies to the entire segment. */
  activeRange: TimeRangeSchema.optional(),
}).strict();
export type PixelProgram = z.infer<typeof PixelProgramSchema>;

const VideoTrimOperationSchema = TrimOperationSchema.extend({
  pixelProgram: PixelProgramSchema.optional(),
});
const TransformOperationSchema = TrimOperationSchema.extend({
  crop: z.object({ x: uint, y: uint, width: uint, height: uint }).strict(),
  scale: z.object({ width: uint, height: uint }).strict(),
  rotationDegrees: z.enum(ROTATIONS),
}).strict();
const AudioOperationSchema = TrimOperationSchema.extend({
  gainMilli: z.string().regex(/^-?(0|[1-9][0-9]*)$/),
  mute: z.boolean(),
  fadeIn: RationalSchema.optional(),
  fadeOut: RationalSchema.optional(),
}).strict();
/**
 * Track-level audio state, applied after the segments are mixed — FilmCraft
 * `Track.volume_db` / `Track.muted` (a fader and a mute on the strip, distinct
 * from `TrackItem.gain_db` on a clip). Only the main track carries program
 * audio in this profile, so at most one entry is meaningful.
 */
export const AudioTrackOperationSchema = z
  .object({
    opId: id,
    order: uint,
    trackId: id,
    gainMilli: z.string().regex(/^-?(0|[1-9][0-9]*)$/),
    mute: z.boolean(),
  })
  .strict();
const TransitionOperationSchema = z
  .object({
    opId: id,
    order: uint,
    trackId: id,
    clipId: id,
    leftClipId: id,
    rightClipId: id,
    /**
     * The look of the cut. FilmCraft ships the same family as `Video Transitions`
     * folders (`Dissolve` holds cross dissolve and dip to black, `Wipe` and
     * `Slide` hold the swept looks); AVE keeps the four this profile can promise:
     * `crossfade` blends the two shots, `fade` dips through black, `fadeWhite`
     * dips through white (FilmCraft's `dip_to_white`), `wipe` sweeps a hard edge
     * across the frame and `slide` pushes the old shot out with the new one. Sound
     * is crossfaded in every case, with the plan's `audioCurve`.
     */
    kind: z.enum(TRANSITION_KINDS),
    duration: RationalSchema,
    /**
     * The gain curve the sound takes across the transition — FilmCraft names its
     * audio transitions after these curves (`constant_gain`, `constant_power`,
     * `exponential_fade` in `effect.rs`). Absent is `constantGain`, the linear
     * amplitude crossfade every earlier plan was rendered with.
     */
    audioCurve: z.enum(TRANSITION_AUDIO_CURVES).optional(),
  })
  .strict();
/**
 * How a burned-in cue is drawn. `size` is a named tier rather than a pixel
 * height because the renderer scales it with the delivered frame height (the
 * libass script space is fixed at 288 lines), so the same plan reads the same
 * at 320x180 and 1920x1080. `anchor` picks the vertical band.
 */
export const CaptionStyleSchema = z
  .object({
    anchor: z.enum(CAPTION_ANCHORS),
    size: z.enum(CAPTION_SIZES),
    // FilmCraft's `CaptionStyle.color` is an sRGB quadruple and `outline` a
    // pixel width at 1080 lines; this profile offers the tiers the ASS renderer
    // can reproduce exactly, and both stay absent (= white, hairline) so every
    // plan written before them renders byte-identically.
    color: z.enum(CAPTION_COLORS).optional(),
    outline: z.enum(CAPTION_OUTLINES).optional(),
    /**
     * FilmCraft's `CaptionStyle.background` (its default is on, at 75 % black):
     * a box behind the line instead of an edge around the glyphs. ASS expresses
     * both with `BorderStyle`, so a cue picks one — a box replaces the text edge
     * and the `outline` tier then sets the box's border.
     */
    background: z.enum(CAPTION_BACKGROUNDS).optional(),
  })
  .strict();
export type CaptionStyle = z.infer<typeof CaptionStyleSchema>;
const SubtitleOperationSchema = z
  .object({
    opId: id,
    order: uint,
    trackId: id,
    clipId: id,
    cueId: id,
    range: TimeRangeSchema,
    text: z.string().max(16_384),
    mode: z.enum(SUBTITLE_MODES),
    // Burn-in only: the mov_text sidecar is styled by the player, not by us.
    style: CaptionStyleSchema.optional(),
  })
  .strict();
const GenerationRequestSchema = z
  .object({
    requestId: id,
    shotId: id,
    providerProfileId: id,
    modelId: id,
    prompt: z.string().min(1).max(16_384),
    negativePrompt: z.string().max(16_384),
    maskRevisionId: id,
    maskApprovalId: id.optional(),
    referenceAssetIds: z.array(id).max(16),
    referenceManifestHash: sha256,
    samplingMapHash: sha256,
    frameCount: uint,
    sampleFps: RationalSchema,
    patchRange: TimeRangeSchema.optional(),
    objectWorkflowId: id.optional(),
    seedPolicy: z.enum(SEED_POLICIES),
    seed: uint,
    maxCostMicros: uint,
  })
  .strict();
const QaRequirementSchema = z
  .object({ gate: z.enum(["G0", "G1", "G2", "G3", "G4", "G5"]), required: z.boolean() })
  .strict();

export const EditPlanDraftV1Schema = z
  .object({
    schemaVersion: z.literal("video.edit-plan/v1"),
    projectId: id,
    baseTimelineRevision: uint,
    baseAssetManifestHash: sha256,
    preferredDeterministicBackendId: z.enum(DETERMINISTIC_BACKENDS).optional(),
    intent: z.string().min(1).max(16_384),
    // Optional so every plan written before delivery sizes existed stays valid.
    outputFrame: OutputFrameSchema.optional(),
    // Optional so existing plans keep the previous encoder defaults.
    outputQuality: OutputQualitySchema.optional(),
    // Absent means FilmCraft's default, `scaleToFit` (bars), which is what every
    // plan did before the knob existed.
    outputScaling: OutputScalingSchema.optional(),
    /**
     * H.264 level × 10 (41 = 4.1) the delivered stream declares — FilmCraft's
     * `ExportSettings.h264_level` ("None = the lowest level that fits. A level
     * below what the stream needs is raised"). AVE raises the same way, but
     * records both numbers in the QA report, so the plan and the file never
     * disagree silently. Absent lets libx264 pick, which is what every earlier
     * plan did.
     */
    outputH264Level: uint.optional(),
    /**
     * Pixel aspect ratio the delivered file *signals* — FilmCraft's
     * `ExportSettings.pixel_aspect` ("Pixel aspect ratio (None = square pixels).
     * Signalled in the H.264 VUI"), which its `checked_par` keeps in lowest terms
     * and refuses beyond 8:1 either way. AVE writes it as `setsar` on the last
     * scale of the final render, so the frame size stays the one authored and the
     * display shape is what changes. Absent keeps square pixels, which is what
     * every earlier plan wrote.
     */
    outputPixelAspect: RationalSchema.optional(),
    /**
     * Whether the delivered file carries sound at all — FilmCraft's
     * `ExportSettings.include_audio`. Absent means yes, so every earlier plan
     * keeps its stream. `false` drops the audio stream instead of muting it: the
     * mix is not built, so `audioOperations` describe a mix nobody hears.
     */
    includeAudio: z.boolean().optional(),
    /**
     * How many channels the delivered file carries — FilmCraft's
     * `AudioSettings.channels` (1 / 2 / 6 there, folded from the sequence mix by
     * `crates/export/src/audio_out.rs`). AVE's mix is stereo, so the two the
     * renderer can honour are `mono` and `stereo`; a 5.1 deliverable would need a
     * surround mix AVE does not build, and is refused rather than silently folded.
     * `mono` is the arithmetic mean of L and R (`0.5·(L+R)`, FilmCraft's
     * coefficient), not the −3 dB power sum. The fold is a *delivery* decision:
     * the preview keeps the stereo mix the operator approved, and the loudness
     * pass measures the folded file, so the number the QA reports is the number
     * the delivered file has. Absent leaves the mix's own layout, which is what
     * every earlier plan wrote.
     */
    outputAudioChannels: z.enum(OUTPUT_AUDIO_CHANNELS).optional(),
    /**
     * The rate the file is encoded at — FilmCraft's `ExportSettings.frame_rate`
     * (absent = "Match Source"). It is a *delivery* decision: the program keeps the
     * grid it was edited on (`sequenceRate`), and this only re-times the finished
     * picture for the file, which is how a 25 fps edit ships as 30 fps without
     * re-cutting anything.
     */
    outputRate: RationalSchema.optional(),
    /**
     * What the delivered file *is*: a video file (absent, the default) or an
     * audio-only one — FilmCraft's `Format::is_audio_only()` family (`Format::Aac`
     * writes an `.m4a`-style MPEG-4 with one audio stream). The preview keeps its
     * picture either way, because the cut is what a human approves; only the file
     * written out changes.
     */
    outputMedia: z.enum(OUTPUT_MEDIA_KINDS).optional(),
    /**
     * Target integrated loudness of the delivered file in LUFS — FilmCraft's
     * `LoudnessNormalization { enabled, target_lufs }` (`ExportSettings.audio`).
     * Absent means "leave the mix alone", which is what every earlier plan did.
     * The number is negative by definition (−14 for the web, −23 for EBU R128), and
     * the measure-then-gain pass runs on the *delivery* only: the preview is the
     * mix as the operator edited it, which is the thing being approved.
     */
    outputLufs: RationalSchema.optional(),
    /**
     * Write the cue list next to the delivered file as a caption sidecar —
     * FilmCraft's `ExportSettings.caption_sidecar` (`Captions ▸ Create Sidecar
     * File`: `srt` or `vtt`). The file rides on the export job as its own
     * `captions` artifact, timed on the delivered clock (an `outputRange` rebases
     * and crops the cues like the picture). Absent writes no file, which is what
     * every plan did before the knob existed.
     */
    outputCaptionSidecar: z.enum(CAPTION_SIDECAR_FORMATS).optional(),
    /**
     * Frames between keyframes in the delivered file — FilmCraft's
     * `ExportSettings.keyframe_distance` (frames; "None = 2 seconds" there, but
     * absent here keeps the encoder's own default so every earlier plan encodes the
     * same bytes). Counted on the *delivery* rate, so a 25 fps edit shipped at 30
     * fps asks for the same wall-clock interval.
     */
    outputKeyframeDistance: uint.optional(),
    /**
     * Ceiling on the video bitrate of the delivered file, in kbps — FilmCraft's
     * `ExportSettings.max_bitrate_kbps` (its VBR presets write one next to the
     * target, and `encoders.rs` clamps the maximum up to at least the target).
     * AVE encodes at constant quality, so this is a *cap* on top of the CRF tier
     * (`-maxrate`/`-bufsize`), not a bitrate target: the picture still gets what
     * it needs, it just cannot spend more than this on a busy second.
     * Absent writes no cap, which is what every earlier plan did.
     */
    outputMaxBitrateKbps: uint.optional(),
    /**
     * Key every frame — FilmCraft's `ExportSettings.h264_intra_only` ("every
     * frame is a keyframe (IDR), for edit-friendly intermediates"). The delivered
     * file becomes trivially seekable and every frame is a clean cut point, at the
     * cost of size. AVE refuses it together with `outputKeyframeDistance` instead
     * of silently ignoring one of the two, and for an audio-only delivery. Absent
     * keeps the usual long-GOP stream every earlier plan wrote.
     */
    outputIntraOnly: z.boolean().optional(),
    /**
     * The frame grid this sequence is authored and delivered on, when the
     * operator picked one instead of following the clips. FilmCraft keeps the
     * same number in `SequenceSettings.frame_rate` (the working grid its ticks,
     * still durations and snapping are expressed in) and lets
     * `ExportSettings.frame_rate` override it on the way out; AVE's preview
     * profile has one rate, so this field is both the grid every segment is
     * conformed to and the rate the program is encoded at. Absent means "derive
     * it from the first clip that has a constant rate", which is what every plan
     * written before this field did.
     */
    sequenceRate: RationalSchema.optional(),
    /**
     * The part of the program this plan delivers, in program time. FilmCraft's
     * `ExportSettings.range` works the same way: the timeline is what it is, and
     * the export range only decides which slice of it is written out (an explicit
     * range wins over the In/Out marks, and the whole sequence is the default).
     * The marks live in the workbench and are inclusive at the end — marking the
     * frame at 1.5 s on 25 fps delivers through it, like `export_range` adding one
     * frame to `mark_out`. Absent means "the whole program", so every plan written
     * before this field delivers exactly what it used to.
     */
    outputRange: TimeRangeSchema.optional(),
    trimOperations: z.array(VideoTrimOperationSchema).max(1024),
    transformOperations: z.array(TransformOperationSchema).max(1024),
    audioOperations: z.array(AudioOperationSchema).max(1024),
    // Optional so every plan written before track audio existed stays valid.
    audioTrackOperations: z.array(AudioTrackOperationSchema).max(2).optional(),
    transitionOperations: z.array(TransitionOperationSchema).max(1024),
    subtitleOperations: z.array(SubtitleOperationSchema).max(4096),
    generationRequests: z.array(GenerationRequestSchema).max(64),
    qaRequirements: z.array(QaRequirementSchema).max(6),
    externalDestinations: z.array(z.string().max(2048)).max(32),
    maxCostMicros: uint,
  })
  .strict();
export type EditPlanDraftV1 = z.infer<typeof EditPlanDraftV1Schema>;

export const AcceptedEditPlanSchema = EditPlanDraftV1Schema.extend({
  deterministicBackendId: z.enum(DETERMINISTIC_BACKENDS),
  planId: id,
  revision: uint,
  runId: id,
  idempotencyKey: id,
  planHash: sha256,
  status: z.literal("proposed"),
}).strict();
export type AcceptedEditPlan = z.infer<typeof AcceptedEditPlanSchema>;

/** Project-owned editable media, independent of the project's service revision. */
export const EditingDocumentSchema = z.object({
  schemaVersion: z.literal("ave.editing/v1"),
  sequenceId: id,
  draft: EditPlanDraftV1Schema,
  protectedClips: z.array(z.object({ clipId: id, mode: z.enum(["content", "position"]) }).strict()).max(64),
  lockedTrackIds: z.array(id).max(16),
  manualClipIds: z.array(id).max(64),
  splitSources: z.array(z.object({ clipId: id, parentClipId: id }).strict()).max(64),
}).strict();
export type EditingDocument = z.infer<typeof EditingDocumentSchema>;

export const EditingScopeSchema = z.object({
  clipIds: z.array(id).max(64), range: TimeRangeSchema.optional(),
}).strict();
export type EditingScope = z.infer<typeof EditingScopeSchema>;
export const PlanningEditingContextSchema = z.object({
  baseVersion: z.number().int().nonnegative(), scope: EditingScopeSchema,
}).strict();

export const EditingDifferenceSchema = z.object({
  kind: z.enum(["added", "removed", "changed", "moved"]),
  clipId: id.optional(), trackId: id.optional(), range: TimeRangeSchema.optional(),
  fields: z.array(z.string().min(1)), manual: z.boolean(), description: z.string().max(2048).optional(),
}).strict();
export type EditingDifference = z.infer<typeof EditingDifferenceSchema>;

export const EditingOperationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("insert"), clipId: id, source: AssetStreamRefSchema,
    sourceRange: TimeRangeSchema, beforeClipId: id.optional() }).strict(),
  z.object({ kind: z.literal("remove"), clipId: id }).strict(),
  z.object({ kind: z.literal("trim"), clipId: id, sourceRange: TimeRangeSchema }).strict(),
  z.object({ kind: z.literal("split"), clipId: id, at: RationalSchema, newClipId: id }).strict(),
  z.object({ kind: z.literal("move"), clipId: id, beforeClipId: id.optional() }).strict(),
  z.object({ kind: z.literal("audio"), clipId: id, source: AssetStreamRefSchema,
    gainMilli: AudioOperationSchema.shape.gainMilli, mute: z.boolean() }).strict(),
  z.object({ kind: z.literal("subtitle"), clipId: id, cueId: id, text: SubtitleOperationSchema.shape.text,
    range: TimeRangeSchema, mode: z.enum(SUBTITLE_MODES).optional(), style: CaptionStyleSchema.optional() }).strict(),
  z.object({ kind: z.literal("removeSubtitle"), cueId: id }).strict(),
  z.object({ kind: z.literal("transition"), leftClipId: id, rightClipId: id, look: z.enum(TRANSITION_KINDS),
    duration: RationalSchema, audioCurve: z.enum(TRANSITION_AUDIO_CURVES).optional() }).strict(),
  z.object({ kind: z.literal("removeTransition"), leftClipId: id, rightClipId: id }).strict(),
  z.object({ kind: z.literal("protect"), clipId: id, mode: z.enum(["content", "position", "none"]) }).strict(),
  z.object({ kind: z.literal("lockTrack"), trackId: id, locked: z.boolean() }).strict(),
]);
export type EditingOperation = z.infer<typeof EditingOperationSchema>;

export const EditorRoleSchema = z.enum(["viewer", "operator", "owner"]);
export type EditorRole = z.infer<typeof EditorRoleSchema>;
export const EditorPrincipalSchema = z
  .object({
    principalId: z.string().min(1).max(256),
    role: EditorRoleSchema,
    projectIds: z.array(id).nullable(),
  })
  .strict();
export type EditorPrincipal = z.infer<typeof EditorPrincipalSchema>;

export const EditorErrorSchema = z
  .object({
    code: z.string().min(1),
    retryable: z.boolean(),
    sanitizedDetail: z.string().max(2048),
  })
  .strict();

export const ApprovalRequestSchema = z
  .object({
    approvalId: id,
    projectId: id,
    subjectType: z.enum([
      "mask_revision",
      "keyframe_set",
      "edit_plan",
      "candidate_revision",
      "export",
    ]),
    subjectId: id,
    subjectRevision: uint,
    subjectHash: sha256,
    planHash: sha256.optional(),
    baseTimelineRevision: uint,
    purpose: z.enum(["input", "preview", "final", "export"]),
    requiredInputs: z.array(
      z.object({ type: z.string(), id, revision: uint, hash: sha256 }).strict(),
    ),
    diffSummary: z
      .object({
        intent: z.string(),
        operationCount: z.number().int().nonnegative(),
        summary: z.string(),
      })
      .strict(),
    generationCostCapMicros: uint,
    externalDestinations: z.array(z.string()),
    status: z.enum(["pending", "approved", "rejected", "superseded", "expired", "revoked"]),
    expiresAt: z.string().datetime(),
  })
  .strict();
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

export const ApprovalDecisionSchema = z
  .object({
    requestId,
    approvalId: id,
    expectedRevision: uint,
    decision: z.enum(["approve", "reject"]),
    comment: z.string().max(4096).optional(),
    startJob: z.literal(true).optional(),
  })
  .strict();
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

export const ApprovalGrantSchema = z
  .object({
    grantId: id,
    approvalId: id,
    projectId: id,
    subjectHash: sha256,
    planHash: sha256.optional(),
    baseTimelineRevision: uint,
    purpose: z.enum(["preview", "final", "export"]),
    approvedByDeviceId: z.string().min(1),
    approvedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    consumedAt: z.string().datetime().optional(),
    revokedReason: z.string().optional(),
  })
  .strict();
export type ApprovalGrant = z.infer<typeof ApprovalGrantSchema>;

export const JobStateSchema = z.enum([
  "draft",
  "analyzing",
  "awaiting_plan_approval",
  "awaiting_inputs",
  "rendering_preview",
  "awaiting_review",
  "rendering_final",
  "validating",
  "awaiting_delivery_approval",
  "pausing",
  "paused",
  "completed",
  "failed",
  "cancel_requested",
  "cancelled",
]);
export type JobState = z.infer<typeof JobStateSchema>;

export const ArtifactKindSchema = z.enum([
  "probe",
  "proxy",
  "mask",
  "candidate",
  "export",
  "captions",
  "qa",
  "manifest",
  "contact",
  "scenecuts",
  "waveform",
]);
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;
export const ArtifactRefSchema = z
  .object({
    artifactId: id,
    projectId: id,
    jobId: id,
    revision: uint,
    kind: ArtifactKindSchema,
    blob: BlobRefSchema,
  })
  .strict();
export type ArtifactRef = z.infer<typeof ArtifactRefSchema>;

export const WorkspaceFileSchema = z.object({
  artifactId: id, name: z.string().min(1), relativePath: z.string().min(1), sha256,
}).strict();
export type WorkspaceFile = z.infer<typeof WorkspaceFileSchema>;
export const ConversationSummarySchema = z.object({
  conversationId: id, projectId: id, title: z.string().min(1).max(256), createdAt: z.string().datetime(),
}).strict();
export type ConversationSummary = z.infer<typeof ConversationSummarySchema>;
export const CreateConversationInputSchema = z.object({
  requestId, projectId: id, title: z.string().trim().min(1).max(256).default("新聊天"),
}).strict();
export const createConversationRpc = {
  name: "video.v1.create_conversation",
  input: CreateConversationInputSchema, output: ConversationSummarySchema,
};
export const RenameProjectInputSchema = z.object({
  requestId, projectId: id, expectedRevision: uint,
  expectedTitle: z.string().min(1), title: z.string().trim().min(1).max(256),
}).strict();
export const renameProjectRpc = {
  name: "video.v1.rename_project",
  input: RenameProjectInputSchema,
  output: z.object({ projectId: id, title: z.string().min(1), revision: uint }).strict(),
};

export const JobSnapshotSchema = z
  .object({
    jobId: id,
    projectId: id,
    revision: uint,
    planHash: sha256,
    approvalId: id.optional(),
    runId: id.optional(),
    planId: id.optional(),
    requestRunIds: z.array(id).optional(),
    savedFile: WorkspaceFileSchema.optional(),
    saveError: z.string().optional(),
    candidateRevision: uint.optional(),
    parentRevision: uint.optional(),
    kind: z.enum(["analysis", "preview", "final", "export"]),
    state: JobStateSchema,
    phaseDetail: z.string().optional(),
    progress: z.object({ completedUnits: uint, totalUnits: uint.optional() }).strict().optional(),
    artifacts: z.array(ArtifactRefSchema),
    error: EditorErrorSchema.optional(),
    analysisAssetId: id.optional(),
    analysisRate: AnalysisRateSchema.optional(),
    trackingAnchorId: id.optional(),
    objectTask: z.object({ workflowId: id, stage: z.enum(["detect", "mask", "prepare_generation"]) }).strict().optional(),
    model: ModelRefSchema.optional(),
  })
  .strict();
export type JobSnapshot = z.infer<typeof JobSnapshotSchema>;

export const EditorEventSchema = z
  .object({
    protocolVersion: z.literal(VIDEO_PROTOCOL_VERSION),
    projectId: id,
    sessionId: id.optional(),
    runId: id.optional(),
    jobId: id.optional(),
    eventId: id,
    seq: uint,
    causationId: id.optional(),
    occurredAt: z.string().datetime(),
    type: z.string().min(1),
    payload: z.unknown(),
  })
  .strict();
export type EditorEvent = z.infer<typeof EditorEventSchema>;

export const ObjectEditStateSchema = z.enum([
  "analyzing",
  "awaiting_target_selection",
  "awaiting_mask_review",
  "awaiting_generation_review",
  "completed",
  "failed",
]);
export type ObjectEditState = z.infer<typeof ObjectEditStateSchema>;

// Bounded summary of object-edit workflows carried in the project snapshot so
// clients see pending HITL selections without a separate call.


export const ObjectEditWorkflowSummarySchema = z
  .object({
    workflowId: id,
    assetId: id,
    state: ObjectEditStateSchema,
    candidateCount: z.number().int().min(0),
    removalCount: z.number().int().min(0),
    workflowRevision: uint,
    createdAt: z.string().datetime(),
  })
  .strict();
export type ObjectEditWorkflowSummary = z.infer<typeof ObjectEditWorkflowSummarySchema>;
export const PlanningScopeSchema = z.object({
  assetId: id, expectedRevision: uint, sourceRange: TimeRangeSchema,
}).strict();
export const PlanningRunStateSchema = z.enum(["running", "awaiting_input", "settled", "interrupted", "failed"]);
// Restorable request history, derived by the daemon from durable lifecycle events.
// Missing prompt/scope identifies legacy records, never an inferred user request.
export const PlanningRunSummarySchema = z.object({
  runId: id,
  projectId: id,
  conversationId: id.optional(),
  kind: z.enum(["planning", "manual", "object"]),
  state: PlanningRunStateSchema,
  createdAt: z.string().datetime(),
  requestId: requestId.optional(),
  prompt: z.string().optional(),
  scope: PlanningScopeSchema.optional(),
  editing: PlanningEditingContextSchema.optional(),
  model: ModelRefSchema.optional(),
  detail: z.string().optional(),
  error: EditorErrorSchema.optional(),
  objectWorkflowId: id.optional(),
  executionError: z.string().optional(),
  instructions: z.array(z.object({ kind: z.enum(["steer", "follow_up"]), text: z.string(), seq: uint.optional() }).strict()).optional(),
  commentary: z.array(z.object({ eventId: id, seq: uint, text: z.string() }).strict()).optional(),
}).strict();
export type PlanningRunSummary = z.infer<typeof PlanningRunSummarySchema>;
/** A public planner update has the same identity in a live push and a restored turn. */
export function planningCommentary(event: EditorEvent) {
  if (event.type !== "agent.message") return;
  const payload = event.payload as { text?: unknown; phase?: unknown } | null;
  if (payload?.phase !== undefined && payload.phase !== "commentary") return;
  if (typeof payload?.text === "string" && payload.text.trim())
    return { eventId: event.eventId, seq: event.seq, text: payload.text };
}
export const ProjectSnapshotSchema = z
  .object({
    protocolVersion: z.literal(VIDEO_PROTOCOL_VERSION),
    projectId: id,
    title: z.string(),
    revision: uint,
    baseAssetManifestHash: sha256,
    assets: z.array(SourceAssetSchema),
    plans: z.array(AcceptedEditPlanSchema),
    approvals: z.array(ApprovalRequestSchema),
    jobs: z.array(JobSnapshotSchema),
    objectEdits: z.array(ObjectEditWorkflowSummarySchema).max(8),
    planningRuns: z.array(PlanningRunSummarySchema).optional(),
    conversations: z.array(ConversationSummarySchema).optional(),
    workspace: z.object({ directory: z.string().optional(), automaticExecution: z.boolean(), error: z.string().optional() }).strict().optional(),
    latestSeq: uint,
  })
  .strict();
export type ProjectSnapshot = z.infer<typeof ProjectSnapshotSchema>;

export const WorkerProfileSchema = z
  .object({
    profileId: id,
    engine: z.string(),
    modelDigest: sha256.optional(),
    maxFrames: uint.optional(),
    maxWidth: z.number().int().positive().optional(),
    maxHeight: z.number().int().positive().optional(),
    colorSpaces: z.array(z.string()),
  })
  .strict();

export const CapabilitySetSchema = z
  .object({
    protocolVersion: z.literal(VIDEO_PROTOCOL_VERSION),
    features: z.array(z.string()),
    operations: z.array(z.string()),
    deterministicBackends: z.array(
      z
        .object({
          id: z.enum(["ffmpeg", "filmcraft"]),
          available: z.boolean(),
          reason: z.string().optional(),
          version: z.string().optional(),
        })
        .strict(),
    ),
    workerProfiles: z.array(WorkerProfileSchema),
    visualEditing: z.object({
      // Configuration evidence only; it is never a successful inference probe.
      maskTracking: z.enum(["configured", "unavailable", "unknown"]),
      generation: z.enum(["configured", "unavailable", "unknown"]),
      maxFrames: uint,
      maxTargets: uint,
      inferenceVerified: z.literal(false),
    }).strict().optional(),
  })
  .strict();
export type CapabilitySet = z.infer<typeof CapabilitySetSchema>;

export const CreateProjectInputSchema = z
  .object({ requestId, title: z.string().min(1).max(256).regex(/\S/).trim(), automaticExecution: z.boolean().optional() })
  .strict();
export const ProjectRequestSchema = z.object({ projectId: id }).strict();
// Trusted desktop-to-daemon IPC only. No wire RPC or planner tool accepts host paths.
export const DesktopWorkspaceProjectInputSchema = z.object({
  requestId, title: z.string().trim().min(1).max(256), directory: z.string().min(1),
}).strict();
// The daemon binds the principal, project and run to the worker channel. They
// are never selected by a model-supplied envelope.
const savedPlanArgs = z.object({ planId: id }).strict();
// Model providers require one object at the root of function parameters. The wire
// union below enforces the two mutually exclusive shapes before invoking the daemon.
export const EstimateTimelineModelParameters = EditPlanDraftV1Schema.partial().extend(savedPlanArgs.partial().shape);

const observationRange = TimeRangeSchema.extend({
  start: RationalSchema.extend({ num: uint }),
  duration: RationalSchema.extend({ num: z.string().regex(/^[1-9][0-9]*$/) }),
});
export const VIDEO_OBSERVATION_MAX_FRAMES = 8;
const observationFields = {
  streamUid: id,
  maxFrames: z.number().int().min(1).max(VIDEO_OBSERVATION_MAX_FRAMES).optional(),
};
export const VideoObservationRequestSchema = z.union([
  z.object({
    ...observationFields,
    mode: z.literal("overview"),
    sourceRange: observationRange.optional(),
  }).strict(),
  z.object({
    ...observationFields,
    mode: z.literal("inspect"),
    sourceRange: observationRange,
    cursor: z.string().min(1).max(1024).optional(),
  }).strict(),
]);
export type VideoObservationRequest = z.infer<typeof VideoObservationRequestSchema>;

const toolEnvelope = z.object({ protocolVersion: z.literal("1"), toolCallId: id }).strict();
export const VideoToolCallSchema = z.discriminatedUnion("tool", [
  toolEnvelope.extend({ tool: z.literal("get_project_snapshot"), args: ProjectRequestSchema }),
  toolEnvelope.extend({
    tool: z.literal("get_asset_metadata"),
    args: z.object({ assetId: id, contentHash: sha256 }).strict(),
  }),
  toolEnvelope.extend({
    tool: z.literal("get_job_status"),
    args: z.object({ jobId: id }).strict(),
  }),
  toolEnvelope.extend({
    tool: z.literal("list_artifacts"),
    args: z.object({ jobId: id }).strict(),
  }),
  toolEnvelope.extend({
    tool: z.literal("get_object_edits"),
    args: z.object({ projectId: id, assetId: id.optional() }).strict(),
  }),
  toolEnvelope.extend({ tool: z.literal("validate_edit_plan"), args: EditPlanDraftV1Schema }),
  toolEnvelope.extend({ tool: z.literal("estimate_timeline"), args: z.union([savedPlanArgs, EditPlanDraftV1Schema]) }),
  toolEnvelope.extend({ tool: z.literal("submit_edit_plan"), args: EditPlanDraftV1Schema }),
  toolEnvelope.extend({
    tool: z.literal("get_contact_sheet"),
    args: z.object({ assetId: id, contentHash: sha256, observation: VideoObservationRequestSchema.optional() }).strict(),
  }),
  toolEnvelope.extend({ tool: z.literal("get_qa_report"), args: z.object({ jobId: id }).strict() }),
  toolEnvelope.extend({
    tool: z.literal("get_analysis"),
    args: z.object({ assetId: id, contentHash: sha256 }).strict(),
  }),
  toolEnvelope.extend({ tool: z.literal("get_plan"), args: z.object({ planId: id }).strict() }),
  toolEnvelope.extend({
    tool: z.literal("get_scene_cuts"),
    args: z.object({ assetId: id, contentHash: sha256 }).strict(),
  }),
  toolEnvelope.extend({
    tool: z.literal("get_waveform"),
    args: z.object({ assetId: id, contentHash: sha256 }).strict(),
  }),
  toolEnvelope.extend({ tool: z.literal("get_planning_run"), args: ProjectRequestSchema }),
  toolEnvelope.extend({
    tool: z.literal("diff_plans"),
    args: z.object({ planId: id, draft: EditPlanDraftV1Schema }).strict(),
  }),
  toolEnvelope.extend({ tool: z.literal("get_qa_summary"), args: z.object({ jobId: id }).strict() }),
]);
export const PlanReviewRequestSchema = z
  .object({
    requestId,
    runId: id,
    toolCallId: id,
    conversationId: id.optional(),
    draft: EditPlanDraftV1Schema,
  })
  .strict();
export const PlanReviewResultSchema = z
  .object({ plan: AcceptedEditPlanSchema, approval: ApprovalRequestSchema })
  .strict();
export const DecideApprovalResultSchema = z
  .object({
    approval: ApprovalRequestSchema,
    grant: ApprovalGrantSchema.optional(),
    job: JobSnapshotSchema.optional(),
  })
  .strict();
export const CreateJobRequestSchema = z
  .object({
    requestId,
    projectId: id,
    approvalId: id,
    grantId: id,
    expectedRevision: uint,
    // Optional model for generation-bearing renders; enforced against model policies.
    model: ModelRefSchema.optional(),
  })
  .strict();
export const CreateJobResultSchema = z
  .object({ job: JobSnapshotSchema, deduplicated: z.boolean() })
  .strict();
export const JobRequestSchema = z.object({ projectId: id, jobId: id }).strict();
export const JobControlRequestSchema = JobRequestSchema.extend({
  requestId,
  action: z.enum(["cancel", "pause", "resume", "retry"]),
}).strict();
export const EventsRequestSchema = z.object({ projectId: id, afterSeq: uint }).strict();
export const EventsResultSchema = z
  .object({ events: z.array(EditorEventSchema), snapshotRequired: z.boolean() })
  .strict();

export const ReadAssetChunkRequestSchema = z
  .object({
    projectId: id,
    assetId: id,
    revision: uint,
    offset: uint,
    length: z.string().regex(/^[1-9][0-9]*$/),
  })
  .strict();
export type ReadAssetChunkRequest = z.infer<typeof ReadAssetChunkRequestSchema>;

export const ReadAssetChunkMetadataSchema = z
  .object({
    offset: uint,
    bytesLength: uint,
    totalBytes: uint,
    revision: uint,
    chunkSha256: sha256,
    assetSha256: sha256,
    protocolVersion: z.literal(VIDEO_PROTOCOL_VERSION),
  })
  .strict();

export const CreateUploadRequestSchema = z
  .object({
    requestId,
    projectId: id,
    displayName: z.string().min(1).max(512),
    expectedSize: uint,
    expectedSha256: sha256,
    mediaType: z.string().min(1).max(128),
  })
  .strict();
export const UploadStatusSchema = z
  .object({ uploadId: id, chunkSize: uint, nextOffset: uint })
  .strict();
export const WriteUploadChunkSchema = z
  .object({ requestId, uploadId: id, offset: uint, length: uint, chunkSha256: sha256 })
  .strict();
export const CommitUploadRequestSchema = z
  .object({ requestId, uploadId: id, finalSha256: sha256 })
  .strict();
export const UploadRequestSchema = z.object({ projectId: id, uploadId: id }).strict();

export const CancelUploadRequestSchema = z
  .object({ requestId, projectId: id, uploadId: id })
  .strict();
export type CancelUploadRequest = z.infer<typeof CancelUploadRequestSchema>;
export const CancelUploadResultSchema = z
  .object({ requestId, projectId: id, uploadId: id, cancelled: z.boolean() })
  .strict();
export type CancelUploadResult = z.infer<typeof CancelUploadResultSchema>;
export const cancelUploadRpc = {
  name: "video.v1.cancel_upload",
  input: CancelUploadRequestSchema,
  output: CancelUploadResultSchema,
};

export const getCapabilitiesRpc = {
  name: "video.v1.get_capabilities",
  input: z.object({}).strict(),
  output: CapabilitySetSchema,
};
export const createProjectRpc = {
  name: "video.v1.create_project",
  input: CreateProjectInputSchema,
  output: ProjectSnapshotSchema,
};
export const getProjectRpc = {
  name: "video.v1.get_project",
  input: ProjectRequestSchema,
  output: ProjectSnapshotSchema,
};
export const listProjectsRpc = {
  name: "video.v1.list_projects",
  input: z.object({}).strict(),
  // Inline output keeps the generated schema bundle unchanged; summaries are not a fixture target.
  output: z
    .object({
      projects: z.array(z.object({ projectId: id, title: z.string(), revision: z.string() }).strict()),
    })
    .strict(),
};
export const submitPlanRpc = {
  name: "video.v1.submit_plan",
  input: PlanReviewRequestSchema,
  output: PlanReviewResultSchema,
};

export const EstimateTimelineRequestSchema = z.union([
  z.object({ requestId, draft: EditPlanDraftV1Schema }).strict(),
  z.object({ requestId, projectId: id, planId: id }).strict(),
]);
export type EstimateTimelineRequest = z.infer<typeof EstimateTimelineRequestSchema>;
export const TimelineSegmentSummarySchema = z
  .object({
    clipId: id,
    trackId: id,
    startSeconds: z.string(),
    durationSeconds: z.string(),
    sourceAssetId: id,
  })
  .strict();
export const EstimateTimelineResultSchema = z
  .object({
    requestId,
    projectId: id,
    planId: id.optional(),
    valid: z.boolean(),
    issue: z.string().nullable(),
    warnings: z.array(z.string()).max(16).optional(),
    mainTrackSegments: z.number().int().min(0),
    overlayTrackSegments: z.number().int().min(0),
    mainDurationSeconds: z.string(),
    overlayDurationSeconds: z.string(),
    transitionCount: z.number().int().min(0),
    transitionOverlapSeconds: z.string(),
    effectiveMainDurationSeconds: z.string(),
    audioOperationCount: z.number().int().min(0),
    transformCount: z.number().int().min(0),
    subtitleCueCount: z.number().int().min(0),
    segments: z.array(TimelineSegmentSummarySchema).max(64),
  })
  .strict();
export type EstimateTimelineResult = z.infer<typeof EstimateTimelineResultSchema>;
export const estimateTimelineRpc = {
  name: "video.v1.estimate_timeline",
  input: EstimateTimelineRequestSchema,
  output: EstimateTimelineResultSchema,
};
export const decideApprovalRpc = {
  name: "video.v1.decide_approval",
  input: ApprovalDecisionSchema,
  output: DecideApprovalResultSchema,
};

export const GetApprovalInputSchema = z
  .object({ requestId, projectId: id, approvalId: id })
  .strict();
export type GetApprovalInput = z.infer<typeof GetApprovalInputSchema>;
export const GetApprovalResultSchema = ApprovalRequestSchema.extend({ requestId }).strict();
export const getApprovalRpc = {
  name: "video.v1.get_approval",
  input: GetApprovalInputSchema,
  output: GetApprovalResultSchema,
};
export const RevokeApprovalRequestSchema = z
  .object({ requestId, projectId: id, approvalId: id })
  .strict();
export type RevokeApprovalRequest = z.infer<typeof RevokeApprovalRequestSchema>;
export const RevokeApprovalResultSchema = ApprovalRequestSchema.extend({ requestId }).strict();
export const revokeApprovalRpc = {
  name: "video.v1.revoke_approval",
  input: RevokeApprovalRequestSchema,
  output: RevokeApprovalResultSchema,
};

export const GetMutationResultInputSchema = z
  .object({ requestId, projectId: id })
  .strict();
export type GetMutationResultInput = z.infer<typeof GetMutationResultInputSchema>;
export const GetMutationResultSchema = z
  .object({
    requestId,
    projectId: id,
    fingerprint: sha256,
    response: z.unknown(),
    createdAt: z.string().datetime(),
  })
  .strict();
export type GetMutationResult = z.infer<typeof GetMutationResultSchema>;
export const GetMutationResultResultSchema = z
  .object({ requestId, projectId: id, mutation: GetMutationResultSchema.nullable() })
  .strict();
export const getMutationResultRpc = {
  name: "video.v1.get_mutation_result",
  input: GetMutationResultInputSchema,
  output: GetMutationResultResultSchema,
};
export const createJobRpc = {
  name: "video.v1.create_job",
  input: CreateJobRequestSchema,
  output: CreateJobResultSchema,
};
export const getJobRpc = {
  name: "video.v1.get_job",
  input: JobRequestSchema,
  output: JobSnapshotSchema,
};
export const controlJobRpc = {
  name: "video.v1.control_job",
  input: JobControlRequestSchema,
  output: JobSnapshotSchema,
};
export const getEventsRpc = {
  name: "video.v1.get_events",
  input: EventsRequestSchema,
  output: EventsResultSchema,
};

export const GetRunEventsInputSchema = z
  .object({ requestId, projectId: id, runId: id, afterSeq: uint.optional() })
  .strict();
export type GetRunEventsInput = z.infer<typeof GetRunEventsInputSchema>;
export const RunEventsResultSchema = z
  .object({
    requestId,
    projectId: id,
    runId: id,
    events: z.array(EditorEventSchema).max(200),
    latestSeq: uint,
    snapshotRequired: z.boolean(),
  })
  .strict();
export type RunEventsResult = z.infer<typeof RunEventsResultSchema>;
export const getRunEventsRpc = {
  name: "video.v1.get_run_events",
  input: GetRunEventsInputSchema,
  output: RunEventsResultSchema,
};

export const ApprovalStatusSchema = z.enum([
  "pending",
  "approved",
  "rejected",
  "superseded",
  "expired",
  "revoked",
]);
export const ListApprovalsInputSchema = z
  .object({ requestId, projectId: id, status: ApprovalStatusSchema.optional() })
  .strict();
export type ListApprovalsInput = z.infer<typeof ListApprovalsInputSchema>;
export const ListApprovalsResultSchema = z
  .object({
    requestId,
    projectId: id,
    status: ApprovalStatusSchema.nullable(),
    approvalCount: z.number().int().min(0),
    approvals: z.array(ApprovalRequestSchema).max(256),
  })
  .strict();
export type ListApprovalsResult = z.infer<typeof ListApprovalsResultSchema>;
export const listApprovalsRpc = {
  name: "video.v1.list_approvals",
  input: ListApprovalsInputSchema,
  output: ListApprovalsResultSchema,
};

export const PlanSummarySchema = z
  .object({
    planId: id,
    revision: uint,
    planHash: sha256,
    intent: z.string().max(200),
    status: z.literal("proposed"),
    deterministicBackendId: z.enum(DETERMINISTIC_BACKENDS),
  })
  .strict();
export type PlanSummary = z.infer<typeof PlanSummarySchema>;
export const ListPlansInputSchema = z
  .object({ requestId, projectId: id, afterPlanId: id.optional() })
  .strict();
export type ListPlansInput = z.infer<typeof ListPlansInputSchema>;
export const ListPlansResultSchema = z
  .object({
    requestId,
    projectId: id,
    planCount: z.number().int().min(0),
    plans: z.array(PlanSummarySchema).max(128),
    hasMore: z.boolean(),
  })
  .strict();
export type ListPlansResult = z.infer<typeof ListPlansResultSchema>;
export const listPlansRpc = {
  name: "video.v1.list_plans",
  input: ListPlansInputSchema,
  output: ListPlansResultSchema,
};

// Structured questions a planning run asks the operator (HITL), read from events.
export const RunQuestionSchema = z
  .object({
    eventId: id,
    seq: uint,
    runId: id,
    questionId: id,
    text: z.string().min(1).max(2000),
    choices: z.array(z.string().min(1).max(200)).max(8),
  })
  .strict();
export type RunQuestion = z.infer<typeof RunQuestionSchema>;
export const GetRunQuestionsInputSchema = z
  .object({ requestId, projectId: id, runId: id })
  .strict();
export const GetRunQuestionsResultSchema = z
  .object({
    requestId,
    projectId: id,
    runId: id,
    questionCount: z.number().int().min(0),
    questions: z.array(RunQuestionSchema).max(64),
  })
  .strict();
export const getRunQuestionsRpc = {
  name: "video.v1.get_run_questions",
  input: GetRunQuestionsInputSchema,
  output: GetRunQuestionsResultSchema,
};

export const AnswerRunQuestionInputSchema = z
  .object({ requestId, projectId: id, runId: id, questionId: id, answer: z.string().min(1).max(2000) })
  .strict();
export type AnswerRunQuestionInput = z.infer<typeof AnswerRunQuestionInputSchema>;
export const AnswerRunQuestionResultSchema = z
  .object({
    requestId,
    projectId: id,
    runId: id,
    questionId: id,
    answer: z.string().min(1).max(2000),
    recorded: z.boolean(),
  })
  .strict();
export const answerRunQuestionRpc = {
  name: "video.v1.answer_run_question",
  input: AnswerRunQuestionInputSchema,
  output: AnswerRunQuestionResultSchema,
};

// ---- Model gateway policies ----
// Which model may act at which pipeline stage, and where it runs. The daemon
// enforces these server-side; workers/planner must not pick models freely.
export const ModelStageSchema = z.enum([
  "planning",
  "detection",
  "segmentation",
  "tracking",
  "inpainting",
  "qa",
]);
export type ModelStage = z.infer<typeof ModelStageSchema>;
export const CHATGPT_PLANNER_ORIGIN = "https://api.openai.com";
export const FramePreviewDestinationSchema = z.string().max(2048).regex(/^https:\/\//).refine(
  (value) => URL.canParse(value) && new URL(value).origin === value,
  { message: "Expected a canonical HTTPS origin without a path, user info, query, or fragment" },
);
export const ModelPolicySchema = z
  .object({
    provider: z.string().min(1).max(128),
    modelId: z.string().min(1).max(256),
    stages: z.array(ModelStageSchema).min(1).max(6),
    location: z.enum(["local", "cloud"]),
    maxFrames: uint.optional(),
    note: z.string().max(512).optional(),
    framePreviewDestination: FramePreviewDestinationSchema.optional(),
    enabled: z.boolean(),
  })
  .strict()
  .refine(
    (p) => p.framePreviewDestination === undefined || (
      p.location === "cloud" && p.stages.includes("planning") &&
      (p.provider !== "chatgpt" || p.framePreviewDestination === CHATGPT_PLANNER_ORIGIN)
    ),
    { message: "Frame previews must be scoped to a cloud planning model and its destination" },
  );
export type ModelPolicy = z.infer<typeof ModelPolicySchema>;
export const SetModelPolicyInputSchema = z
  .object({ requestId, projectId: id, policy: ModelPolicySchema, expectedPolicy: ModelPolicySchema.optional() })
  .strict();
export type SetModelPolicyInput = z.infer<typeof SetModelPolicyInputSchema>;
export const ModelPolicyResultSchema = ModelPolicySchema.safeExtend({ requestId, projectId: id }).strict();
export const setModelPolicyRpc = {
  name: "video.v1.set_model_policy",
  input: SetModelPolicyInputSchema,
  output: ModelPolicyResultSchema,
};
export const GetModelPoliciesInputSchema = z
  .object({ requestId, projectId: id })
  .strict();
export const ModelPolicyListResultSchema = z
  .object({
    requestId,
    projectId: id,
    policyCount: z.number().int().min(0),
    policies: z.array(ModelPolicySchema).max(64),
    allowCloudModels: z.boolean(),
  })
  .strict();
export const getModelPoliciesRpc = {
  name: "video.v1.get_model_policies",
  input: GetModelPoliciesInputSchema,
  output: ModelPolicyListResultSchema,
};
export const RemoveModelPolicyInputSchema = z
  .object({ requestId, projectId: id, provider: z.string().min(1).max(128), modelId: z.string().min(1).max(256) })
  .strict();
export const removeModelPolicyRpc = {
  name: "video.v1.remove_model_policy",
  input: RemoveModelPolicyInputSchema,
  output: z.object({ requestId, projectId: id, removed: z.boolean() }).strict(),
};

export const SetProjectCloudPolicyInputSchema = z
  .object({ requestId, projectId: id, allowCloudModels: z.boolean() })
  .strict();
export const ProjectCloudPolicyResultSchema = z
  .object({ requestId, projectId: id, allowCloudModels: z.boolean() })
  .strict();
export const setProjectCloudPolicyRpc = {
  name: "video.v1.set_project_cloud_policy",
  input: SetProjectCloudPolicyInputSchema,
  output: ProjectCloudPolicyResultSchema,
};

export const createUploadRpc = {
  name: "video.v1.create_upload",
  input: CreateUploadRequestSchema,
  output: UploadStatusSchema,
};
export const writeUploadChunkRpc = {
  name: "video.v1.write_upload_chunk",
  // The JSON schema describes the frame header; the RPC takes the complete binary frame.
  input: z.instanceof(Uint8Array),
  output: z.instanceof(Uint8Array),
};
export const getUploadStatusRpc = {
  name: "video.v1.get_upload_status",
  input: UploadRequestSchema,
  output: UploadStatusSchema,
};
export const commitUploadRpc = {
  name: "video.v1.commit_upload",
  input: CommitUploadRequestSchema,
  output: SourceAssetSchema,
};
export const AnalyzeAssetInputSchema = z
  .object({
    requestId,
    projectId: id,
    assetId: id,
    rate: AnalysisRateSchema.optional(),
    // Optional detector model for the detection stage; enforced against model policies.
    model: ModelRefSchema.optional(),
  })
  .strict();
export type AnalyzeAssetInput = z.infer<typeof AnalyzeAssetInputSchema>;

export const readAssetChunkRpc = {
  name: "video.v1.read_asset_chunk",
  input: ReadAssetChunkRequestSchema,
  output: z.instanceof(Uint8Array),
};

export const PlanningRunRequestSchema = z
  .object({ projectId: id, runId: id })
  .strict();
export type PlanningRunRequest = z.infer<typeof PlanningRunRequestSchema>;

export const StartPlanningRunInputSchema = z
  .object({
    requestId,
    projectId: id,
    prompt: z.string().min(1).max(64_000),
    conversationId: id.optional(),
    objectEditScope: PlanningScopeSchema.optional(),
    editing: PlanningEditingContextSchema.optional(),
    model: z
      .object({ provider: z.string().min(1), id: z.string().min(1) })
      .strict()
      .optional(),
  })
  .strict();
export type StartPlanningRunInput = z.infer<typeof StartPlanningRunInputSchema>;

export const SteerPlanningRunInputSchema = z
  .object({ requestId, projectId: id, runId: id, text: z.string().min(1).max(64_000) })
  .strict();
export type SteerPlanningRunInput = z.infer<typeof SteerPlanningRunInputSchema>;

export const PlanningRunStatusSchema = z
  .object({
    runId: id,
    projectId: id,
    sessionId: id.optional(),
    state: PlanningRunStateSchema,
    workerPid: z.number().int().optional(),
    objectWorkflowId: id.optional(),
  })
  .strict();
export type PlanningRunStatus = z.infer<typeof PlanningRunStatusSchema>;

export const startPlanningRunRpc = {
  name: "video.v1.start_planning_run",
  input: StartPlanningRunInputSchema,
  output: PlanningRunStatusSchema,
};
export const SteerPlanningRunWithEditingInputSchema = SteerPlanningRunInputSchema.extend({
  editing: PlanningEditingContextSchema.optional(),
});
export type SteerPlanningRunWithEditingInput = z.infer<typeof SteerPlanningRunWithEditingInputSchema>;

export const steerPlanningRunRpc = {
  name: "video.v1.steer_planning_run",
  input: SteerPlanningRunWithEditingInputSchema,
  output: PlanningRunStatusSchema,
};
export const followUpPlanningRunRpc = {
  name: "video.v1.follow_up_planning_run",
  input: SteerPlanningRunInputSchema,
  output: PlanningRunStatusSchema,
};
export const stopPlanningRunRpc = {
  name: "video.v1.stop_planning_run",
  input: PlanningRunRequestSchema,
  output: PlanningRunStatusSchema,
};
export const InspectFrameRequestSchema = z.object({
  projectId: id, assetId: id, streamUid: id, sourcePresentationIndexHash: sha256,
  frame: z.number().int().min(0).max(2_147_483_647),
  points: z.array(z.object({
    x: z.number().int().nonnegative(), y: z.number().int().nonnegative(), foreground: z.boolean(),
  }).strict()).max(32),
}).strict();
export type InspectFrameRequest = z.infer<typeof InspectFrameRequestSchema>;

export const InspectFrameHeaderSchema = InspectFrameRequestSchema.extend({
  inputStartTime: RationalSchema.optional(),
  sourceSha256: sha256, pts: z.string().regex(/^-?[0-9]+$/), timeBase: RationalSchema,
  frameCount: z.number().int().positive(),
  width: z.number().int().positive(), height: z.number().int().positive(),
  previewWidth: z.number().int().positive().max(640), previewHeight: z.number().int().positive().max(640),
  previewSha256: sha256,
  mask: z.object({
    engine: z.literal("sam2.1-tiny"), weightsSha256: sha256, labelSha256: sha256,
    foregroundPixels: z.number().int().nonnegative(),
  }).strict().optional(),
});
export type InspectFrameHeader = z.infer<typeof InspectFrameHeaderSchema>;
export const CreateMaskRevisionRequestSchema = z.object({
  requestId, expectedRevision: uint, anchor: InspectFrameRequestSchema,
  expectedLabelSha256: sha256, expectedPreviewSha256: sha256,
}).strict();
export type CreateMaskRevisionRequest = z.infer<typeof CreateMaskRevisionRequestSchema>;
export const MaskAnchorRevisionSchema = z.object({
  schemaVersion: z.literal("video.mask-anchor/v1"), maskRevisionId: id, projectId: id,
  baseTimelineRevision: uint, anchor: InspectFrameHeaderSchema.required({ mask: true }),
  rotation: z.string(), sampleAspectRatio: z.string(),
  rawLabelMask: BlobRefSchema, reviewImage: BlobRefSchema,
}).strict();
export type MaskAnchorRevision = z.infer<typeof MaskAnchorRevisionSchema>;
export const MaskRevisionReviewRequestSchema = z.object({ projectId: id, maskRevisionId: id }).strict();
export const TrackMaskRequestSchema = z.object({
  projectId: id, requestId, expectedRevision: uint, anchorApprovalId: id, anchorHash: sha256,
  firstFrame: z.number().int().nonnegative(), frameCount: z.number().int().min(2).max(81),
}).strict();
export type TrackMaskRequest = z.infer<typeof TrackMaskRequestSchema>;
export const TrackedMaskManifestSchema = z.object({
  schemaVersion: z.literal("video.tracked-mask/v1"), projectId: id, jobId: id,
  anchorApprovalId: id, anchorHash: sha256, maskRevisionId: id,
  sourceSha256: sha256, sourcePresentationIndexHash: sha256, assetId: id, streamUid: id,
  engine: z.literal("sam2.1-tiny"), weightsSha256: sha256, anchorFrame: z.number().int().nonnegative(),
  width: z.number().int().positive(), height: z.number().int().positive(), timeBase: RationalSchema,
  frames: z.array(z.object({ sourceFrame: z.number().int().nonnegative(), pts: z.string().regex(/^-?[0-9]+$/),
    foregroundPixels: z.number().int().nonnegative(), label: BlobRefSchema }).strict()).min(2).max(81),
  reviewImageRate: z.literal(9), reviewVideo: BlobRefSchema,
}).strict();
export const ProposeVacePreviewSchema = z.object({
  projectId: id, requestId, expectedRevision: uint, maskApprovalId: id, manifestHash: sha256,
  prompt:z.string().trim().min(1).max(2048), negativePrompt:z.string().max(2048), seed:z.number().int().min(0).max(4294967295),
}).strict();
export type ProposeVacePreview = z.infer<typeof ProposeVacePreviewSchema>;
export const proposeVacePreviewRpc = {name:"video.v1.propose_vace_preview",input:ProposeVacePreviewSchema,output:PlanReviewResultSchema};

export const RequestTrackedMaskReviewSchema = z.object({
  projectId: id, requestId, jobId: id, expectedRevision: uint, manifestHash: sha256, reviewHash: sha256,
}).strict();
export type RequestTrackedMaskReview = z.infer<typeof RequestTrackedMaskReviewSchema>;
export const requestTrackedMaskReviewRpc = {
  name: "video.v1.request_tracked_mask_review", input: RequestTrackedMaskReviewSchema, output: ApprovalRequestSchema,
};
export const trackMaskRpc = { name: "video.v1.track_mask", input: TrackMaskRequestSchema, output: CreateJobResultSchema };

export const createMaskRevisionRpc = {
  name: "video.v1.create_mask_revision", input: CreateMaskRevisionRequestSchema, output: ApprovalRequestSchema,
};
export const getMaskRevisionRpc = {
  name: "video.v1.get_mask_revision", input: MaskRevisionReviewRequestSchema, output: z.instanceof(Uint8Array),
};

export const inspectFrameRpc = {
  name: "video.v1.inspect_frame", input: InspectFrameRequestSchema, output: z.instanceof(Uint8Array),
};

export const ContactSheetRequestSchema = z
  .object({
    requestId,
    projectId: id,
    assetId: id,
    maxTiles: z
      .string()
      .regex(/^(0|[1-9][0-9]{0,2})$/)
      .optional(),
  })
  .strict();
export type ContactSheetRequest = z.infer<typeof ContactSheetRequestSchema>;

export const ContactSheetResultSchema = z
  .object({
    artifactId: id,
    projectId: id,
    assetId: id,
    sourceSha256: sha256,
    columns: z.number().int().positive(),
    rows: z.number().int().positive(),
    tiles: z.number().int().nonnegative(),
    tileWidth: z.number().int().positive(),
    tileHeight: z.number().int().positive(),
    tileSourceSeconds: z.array(z.string()),
    blob: BlobRefSchema,
  })
  .strict();
export type ContactSheetResult = z.infer<typeof ContactSheetResultSchema>;

export const analyzeAssetRpc = {
  name: "video.v1.analyze_asset",
  input: AnalyzeAssetInputSchema,
  output: CreateJobResultSchema,
};

export const GetAnalysisInputSchema = z
  .object({ requestId, projectId: id, assetId: id })
  .strict();
export type GetAnalysisInput = z.infer<typeof GetAnalysisInputSchema>;
export const AnalysisSummarySchema = z
  .object({
    projectId: id,
    assetId: id,
    contentHash: sha256,
    jobId: id,
    state: JobStateSchema,
    revision: uint,
    analysisRate: AnalysisRateSchema.nullable(),
    artifacts: z.array(ArtifactRefSchema),
    error: EditorErrorSchema.nullable(),
    note: z.string(),
  })
  .strict();
export type AnalysisSummary = z.infer<typeof AnalysisSummarySchema>;
export const GetAnalysisResultSchema = AnalysisSummarySchema.extend({ requestId }).strict();
export const getAnalysisRpc = {
  name: "video.v1.get_analysis",
  input: GetAnalysisInputSchema,
  output: GetAnalysisResultSchema,
};

export const GetQaSummaryInputSchema = z
  .object({ requestId, projectId: id, jobId: id })
  .strict();
export type GetQaSummaryInput = z.infer<typeof GetQaSummaryInputSchema>;
export const QaSummarySchema = z
  .object({
    jobId: id,
    kind: z.enum(["analysis", "preview", "final", "export"]),
    state: JobStateSchema,
    revision: uint,
    qaArtifactId: id,
    qaSha256: sha256,
    subjectHash: sha256.nullable(),
    planHash: sha256.nullable(),
    ffmpegBuildHash: z.string().nullable(),
    renderRecipeHash: sha256.nullable(),
    audioLoudness: z
      .object({ meanVolumeDb: z.string(), maxVolumeDb: z.string() })
      .strict()
      .nullable(),
    durationSeconds: z.string().nullable(),
    streams: z.array(
      z
        .object({
          codecType: z.string().optional(),
          codecName: z.string().optional(),
          width: z.number().optional(),
          height: z.number().optional(),
          sampleRate: z.union([z.string(), z.number()]).optional(),
          channels: z.number().optional(),
        })
        .loose(),
    ),
    gates: z.array(
      z
        .object({
          gate: z.string(),
          status: z.string(),
          checks: z.array(z.object({ name: z.string(), status: z.string() }).strict()),
        })
        .strict(),
    ),
  })
  .strict();
export type QaSummary = z.infer<typeof QaSummarySchema>;
export const GetQaSummaryResultSchema = QaSummarySchema.extend({ requestId, projectId: id }).strict();
export const getQaSummaryRpc = {
  name: "video.v1.get_qa_summary",
  input: GetQaSummaryInputSchema,
  output: GetQaSummaryResultSchema,
};

export const SceneCutsSchema = z
  .object({
    assetId: id,
    contentHash: sha256,
    jobId: id,
    state: JobStateSchema,
    revision: uint,
    scenecutsArtifactId: id,
    scenecutsSha256: sha256,
    threshold: z.string().nullable(),
    minGapSeconds: z.string().nullable(),
    rate: RationalSchema.nullable(),
    frameCount: z.number().int().min(0).nullable(),
    truncated: z.boolean(),
    cutCount: z.number().int().min(0),
    cuts: z
      .array(
        z
          .object({
            frameIndex: z.number().int().min(0),
            ptsTime: z.string(),
            score: z.string(),
            aligned: RationalSchema,
          })
          .strict(),
      )
      .max(64),
    note: z.string(),
  })
  .strict();
export type SceneCuts = z.infer<typeof SceneCutsSchema>;
export const GetSceneCutsInputSchema = z
  .object({ requestId, projectId: id, assetId: id })
  .strict();
export const GetSceneCutsResultSchema = SceneCutsSchema.extend({ requestId }).strict();
export const getSceneCutsRpc = {
  name: "video.v1.get_scene_cuts",
  input: GetSceneCutsInputSchema,
  output: GetSceneCutsResultSchema,
};
export const WaveformSummarySchema = z
  .object({
    assetId: id,
    contentHash: sha256,
    jobId: id,
    state: JobStateSchema,
    revision: uint,
    waveformArtifactId: id,
    waveformSha256: sha256,
    streamUid: z.string().nullable(),
    sampleRate: z.number().nullable(),
    bucketMs: z.number().nullable(),
    durationAnalyzedMs: z.string().nullable(),
    truncated: z.boolean(),
    bucketCount: z.number().int().min(0),
    buckets: z.array(z.string()).max(1200),
    note: z.string(),
  })
  .strict();
export type WaveformSummary = z.infer<typeof WaveformSummarySchema>;
export const GetWaveformInputSchema = z
  .object({ requestId, projectId: id, assetId: id })
  .strict();
export const GetWaveformResultSchema = WaveformSummarySchema.extend({ requestId }).strict();
export const getWaveformRpc = {
  name: "video.v1.get_waveform",
  input: GetWaveformInputSchema,
  output: GetWaveformResultSchema,
};

export const GetPlanInputSchema = z
  .object({ requestId, projectId: id, planId: id })
  .strict();
export type GetPlanInput = z.infer<typeof GetPlanInputSchema>;
export const GetPlanResultSchema = AcceptedEditPlanSchema.extend({ requestId }).strict();
export type GetPlanResult = z.infer<typeof GetPlanResultSchema>;
export const getPlanRpc = {
  name: "video.v1.get_plan",
  input: GetPlanInputSchema,
  output: GetPlanResultSchema,
};

export const ListArtifactsInputSchema = z
  .object({ requestId, projectId: id, jobId: id })
  .strict();
export type ListArtifactsInput = z.infer<typeof ListArtifactsInputSchema>;
export const ArtifactInfoSchema = z
  .object({
    artifactId: id,
    jobId: id,
    revision: uint,
    kind: ArtifactKindSchema,
    sizeBytes: uint,
    sha256,
    mediaType: z.string().min(1).max(128),
  })
  .strict();
export type ArtifactInfo = z.infer<typeof ArtifactInfoSchema>;
export const ListArtifactsResultSchema = z
  .object({
    requestId,
    projectId: id,
    jobId: id,
    kind: z.enum(["analysis", "preview", "final", "export"]),
    state: JobStateSchema,
    revision: uint,
    artifactCount: z.number().int().min(0),
    artifacts: z.array(ArtifactInfoSchema).max(256),
  })
  .strict();
export type ListArtifactsResult = z.infer<typeof ListArtifactsResultSchema>;
export const listArtifactsRpc = {
  name: "video.v1.list_artifacts",
  input: ListArtifactsInputSchema,
  output: ListArtifactsResultSchema,
};

export const GetExportSummaryInputSchema = z
  .object({ requestId, projectId: id, jobId: id })
  .strict();
export type GetExportSummaryInput = z.infer<typeof GetExportSummaryInputSchema>;
export const ExportSummarySchema = z
  .object({
    jobId: id,
    state: JobStateSchema,
    revision: uint,
    manifestArtifactId: id,
    manifestSha256: sha256,
    exportId: z.string().nullable(),
    output: BlobRefSchema.nullable(),
    sourceManifestHash: sha256.nullable(),
    planHash: sha256.nullable(),
    ffmpegBuildHash: z.string().nullable(),
    renderRecipeHash: sha256.nullable(),
    approvalId: z.string().nullable(),
    segmentCount: z.number().int().min(0),
    transitionCount: z.number().int().min(0),
    transformCount: z.number().int().min(0),
    subtitleCueCount: z.number().int().min(0),
    audioOperationCount: z.number().int().min(0),
    audioLoudness: z
      .object({ meanVolumeDb: z.string(), maxVolumeDb: z.string() })
      .strict()
      .nullable(),
  })
  .strict();
export type ExportSummary = z.infer<typeof ExportSummarySchema>;
export const GetExportSummaryResultSchema = ExportSummarySchema.extend({ requestId }).strict();
export const getExportSummaryRpc = {
  name: "video.v1.get_export_summary",
  input: GetExportSummaryInputSchema,
  output: GetExportSummaryResultSchema,
};

export const VerifyExportInputSchema = z
  .object({ requestId, projectId: id, jobId: id })
  .strict();
export type VerifyExportInput = z.infer<typeof VerifyExportInputSchema>;
export const VerifyExportResultSchema = z
  .object({
    requestId,
    projectId: id,
    jobId: id,
    state: JobStateSchema,
    verified: z.boolean(),
    outputSha256: sha256.nullable(),
    manifestSha256: sha256,
    renderRecipeHash: sha256.nullable(),
    planHash: sha256.nullable(),
    detail: z.string(),
  })
  .strict();
export type VerifyExportResult = z.infer<typeof VerifyExportResultSchema>;
export const verifyExportRpc = {
  name: "video.v1.verify_export",
  input: VerifyExportInputSchema,
  output: VerifyExportResultSchema,
};

export const AssetMetadataSchema = z
  .object({
    assetId: id,
    contentHash: sha256,
    durationSeconds: z.string().nullable(),
    frameCount: z.number().int().min(0).nullable(),
    streams: z.array(StreamDescriptorSchema),
    resolvedTrimRange: TimeRangeSchema.optional(),
  })
  .strict();
export type AssetMetadata = z.infer<typeof AssetMetadataSchema>;
export const GetAssetMetadataInputSchema = z
  .object({ requestId, projectId: id, assetId: id, requestedTrimRange: TimeRangeSchema.optional() })
  .strict();
export const GetAssetMetadataResultSchema = AssetMetadataSchema.extend({ requestId }).strict();
export const getAssetMetadataRpc = {
  name: "video.v1.get_asset_metadata",
  input: GetAssetMetadataInputSchema,
  output: GetAssetMetadataResultSchema,
};

export const contactSheetRpc = {
  name: "video.v1.contact_sheet",
  input: ContactSheetRequestSchema,
  output: ContactSheetResultSchema,
};

export const PreviewFramesRequestSchema = z
  .object({
    requestId,
    projectId: id,
    jobId: id,
    maxTiles: z
      .string()
      .regex(/^(0|[1-9][0-9]{0,2})$/)
      .optional(),
  })
  .strict();
export type PreviewFramesRequest = z.infer<typeof PreviewFramesRequestSchema>;

export const previewFramesRpc = {
  name: "video.v1.preview_frames",
  input: PreviewFramesRequestSchema,
  output: ContactSheetResultSchema,
};
export const getPlanningRunRpc = {
  name: "video.v1.get_planning_run",
  input: PlanningRunRequestSchema,
  output: PlanningRunStatusSchema,
};

// --- Copilot object edit (P0-A) ---------------------------------------------
// A workflow pins the asset bytes, the source range and the timeline revision it
// was opened against. If any of them moves, the recorded target decision is stale
// and the editor must reopen; the store refuses stale decisions instead of
// silently retargeting a generation.


export const PersonRoleSchema = z.enum(["protagonist", "background", "uncertain"]);
export type PersonRole = z.infer<typeof PersonRoleSchema>;

export const PersonRiskSchema = z
  .object({
    areaRatio: z.number().min(0).max(1),
    occlusion: z.number().min(0).max(1),
    motion: z.number().min(0).max(1),
    overlapProtected: z.boolean(),
  })
  .strict();
export type PersonRisk = z.infer<typeof PersonRiskSchema>;

export const ObjectCandidateSchema = z
  .object({
    objectId: id,
    trackId: id,
    role: PersonRoleSchema,
    confidence: z.number().min(0).max(1),
    evidenceFrames: z.array(uint).min(1).max(12),
    box: z
      .object({
        x: z.number().min(0).max(1),
        y: z.number().min(0).max(1),
        width: z.number().min(0).max(1),
        height: z.number().min(0).max(1),
      })
      .strict(),
    risk: PersonRiskSchema,
  })
  .strict();
export type ObjectCandidate = z.infer<typeof ObjectCandidateSchema>;

export const ObjectDecisionSchema = z
  .object({ objectId: id, decision: z.enum(["remove", "keep", "skip"]) })
  .strict();
export type ObjectDecision = z.infer<typeof ObjectDecisionSchema>;

export const OBJECT_EDIT_QA_LIMITS = {
  residualRatioMax: 0.02,
  completeRatioMin: 0.98,
  flickerRatioMax: 0.05,
} as const;

export const ObjectQaReportSchema = z
  .object({
    frames: uint,
    residualRatio: z.number().min(0).max(1),
    completeRatio: z.number().min(0).max(1),
    flickerRatio: z.number().min(0).max(1),
  })
  .strict();
export type ObjectQaReport = z.infer<typeof ObjectQaReportSchema>;

export const ObjectEditWorkflowSchema = z
  .object({
    workflowId: id,
    projectId: id,
    assetId: id,
    assetContentHash: sha256,
    sourceRange: TimeRangeSchema,
    baseTimelineRevision: uint,
    candidateManifestHash: sha256,
    candidates: z.array(ObjectCandidateSchema).max(32),
    decisions: z.array(ObjectDecisionSchema).max(32),
    maskRevisionId: id.optional(),
    maskApprovalId: id.optional(),
    anchorFrame: z.number().int().nonnegative().optional(),
    workerJobId: id.optional(),
    automatic: z.literal(true).optional(),
    trackingJobId: id.optional(),
    planId: id.optional(),
    exportJobId: id.optional(),
    sourceFrames: z.object({
      streamUid: id, firstFrame: z.number().int().nonnegative(), frameCount: z.number().int().positive(),
    }).strict().optional(),
    error: EditorErrorSchema.optional(),
    qa: ObjectQaReportSchema.optional(),
    state: ObjectEditStateSchema,
    workflowRevision: uint,
    createdAt: z.string().datetime(),
  })
  .strict();
export type ObjectEditWorkflow = z.infer<typeof ObjectEditWorkflowSchema>;

export const OpenObjectEditRequestSchema = z
  .object({
    requestId,
    projectId: id,
    assetId: id,
    expectedRevision: uint,
    sourceRange: TimeRangeSchema,
  })
  .strict();
export type OpenObjectEditRequest = z.infer<typeof OpenObjectEditRequestSchema>;

export const ObjectEditResultSchema = z.object({ workflow: ObjectEditWorkflowSchema }).strict();
export type ObjectEditResult = z.infer<typeof ObjectEditResultSchema>;

export const RecordObjectCandidatesRequestSchema = z
  .object({
    requestId,
    projectId: id,
    workflowId: id,
    expectedWorkflowRevision: uint,
    candidates: z.array(ObjectCandidateSchema).min(1).max(32),
  })
  .strict();
export type RecordObjectCandidatesRequest = z.infer<typeof RecordObjectCandidatesRequestSchema>;

export const DecideObjectTargetRequestSchema = z
  .object({
    requestId,
    projectId: id,
    workflowId: id,
    expectedWorkflowRevision: uint,
    decisions: z.array(ObjectDecisionSchema).min(1).max(32),
  })
  .strict();
export type DecideObjectTargetRequest = z.infer<typeof DecideObjectTargetRequestSchema>;

export const ObjectEditRequestSchema = z.object({ projectId: id, workflowId: id }).strict();
export type ObjectEditRequest = z.infer<typeof ObjectEditRequestSchema>;

export const openObjectEditRpc = {
  name: "video.v1.open_object_edit",
  input: OpenObjectEditRequestSchema,
  output: ObjectEditResultSchema,
};
export const recordObjectCandidatesRpc = {
  name: "video.v1.record_object_candidates",
  input: RecordObjectCandidatesRequestSchema,
  output: ObjectEditResultSchema,
};
export const decideObjectTargetRpc = {
  name: "video.v1.decide_object_target",
  input: DecideObjectTargetRequestSchema,
  output: ObjectEditResultSchema,
};
export const getObjectEditRpc = {
  name: "video.v1.get_object_edit",
  input: ObjectEditRequestSchema,
  output: ObjectEditResultSchema,
};

// --- Copilot object edit (P0-C): mask review and removal QA -----------------
// The server owns the pass/fail thresholds; worker-supplied ratios are only
// evidence. A workflow cannot complete until every threshold holds.
export const ReviewObjectMaskRequestSchema = z
  .object({
    requestId,
    projectId: id,
    workflowId: id,
    expectedWorkflowRevision: uint,
    maskRevisionId: id,
    approved: z.boolean(),
  })
  .strict();
export type ReviewObjectMaskRequest = z.infer<typeof ReviewObjectMaskRequestSchema>;

export const RecordObjectQaRequestSchema = z
  .object({
    requestId,
    projectId: id,
    workflowId: id,
    expectedWorkflowRevision: uint,
    qa: ObjectQaReportSchema,
  })
  .strict();
export type RecordObjectQaRequest = z.infer<typeof RecordObjectQaRequestSchema>;

export const reviewObjectMaskRpc = {
  name: "video.v1.review_object_mask",
  input: ReviewObjectMaskRequestSchema,
  output: ObjectEditResultSchema,
};
export const recordObjectQaRpc = {
  name: "video.v1.record_object_qa",
  input: RecordObjectQaRequestSchema,
  output: ObjectEditResultSchema,
};

export const ListObjectEditsRequestSchema = z
  .object({ projectId: id, assetId: id.optional() })
  .strict();
export type ListObjectEditsRequest = z.infer<typeof ListObjectEditsRequestSchema>;

export const ObjectEditListResultSchema = z
  .object({ workflows: z.array(ObjectEditWorkflowSchema).max(64) })
  .strict();
export type ObjectEditListResult = z.infer<typeof ObjectEditListResultSchema>;

export const listObjectEditsRpc = {
  name: "video.v1.list_object_edits",
  input: ListObjectEditsRequestSchema,
  output: ObjectEditListResultSchema,
};
