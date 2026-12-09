import { compilePixelProgram, editorFailure, type AcceptedEditPlan, type Rational, type SourceAsset, type StreamDescriptor } from "@ave/contracts";

const QUALITY_CRF: Record<"high" | "standard" | "light", number> = {
  high: 18,
  standard: 23,
  light: 28,
};
import { minimumH264Level, rationalAdd, rationalCompare, rationalSub } from "@ave/domain";
import { deliveredCue as sharedDeliveredCue, rationalSeconds } from "../caption-text.js";
import { ffmpegOutputTimingArgs } from "../media-flags.js";
import { rationalSecondsPrecise } from "./ffmpeg-parse.js";

export function deliveredCues(plan: AcceptedEditPlan) {
  const start = plan.outputRange?.start ?? { num: "0", den: "1" };
  return plan.subtitleOperations.map(cue => sharedDeliveredCue(cue, start, plan.outputRange?.duration))
    .filter(cue => cue !== null);
}


export async function videoEncoderArgs(input: {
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

export function audioProgram(input: {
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

export function pictureGraph(input: {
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
  const trRate = gridRate ?? assets.get(ops[indices[0]!]!.source.assetId)?.streams.find((s) => s.streamUid === ops[indices[0]!]!.source.streamUid)?.averageRate;
  filters.push(trRate ? `[${vAcc}]settb=${sourceTimeBase},setpts=N*${trRate.den}/(${trRate.num}*TB)[vcat_${tag}]` : `[${vAcc}]null[vcat_${tag}]`);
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
export function programDurationOf(
  ops: AcceptedEditPlan["trimOperations"],
  transitions: AcceptedEditPlan["transitionOperations"],
): Rational {
  let total: Rational = { num: "0", den: "1" };
  for (const op of ops) {
    if (op.trackId === "v1") total = rationalAdd(total, op.recordRange.duration);
  }
  for (const tr of transitions) {
    const left = ops.find((op) => op.clipId === tr.leftClipId);
    if (left?.trackId === "v1") total = rationalSub(total, tr.duration);
  }
  return total;
}


export type TransformOp = AcceptedEditPlan["transformOperations"][number];

export function segmentGeometry(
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
export function freezeChain(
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
export function deliveryScalingFilter(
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

export function transformFilterChain(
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

/** The clip clock has already been retimed. Geometry operations still see the original source grid. */
export function applyPixelProgram(
  filters: string[],
  inputChain: string,
  op: AcceptedEditPlan["trimOperations"][number],
  index: number,
): string {
  const program = op.pixelProgram;
  if (!program) return inputChain;
  const start = op.recordRange.start;
  const end = rationalAdd(start, op.recordRange.duration);
  let enable = "";
  if (program.activeRange) {
    const window = program.activeRange;
    const windowEnd = rationalAdd(window.start, window.duration);
    if (rationalCompare(window.start, end) >= 0 || rationalCompare(windowEnd, start) <= 0) return inputChain;
    const gates: string[] = [];
    if (rationalCompare(window.start, start) > 0) {
      const offset = rationalSub(window.start, start);
      gates.push(`gte(t,${offset.num}/${offset.den})`);
    }
    if (rationalCompare(windowEnd, end) < 0) {
      const offset = rationalSub(windowEnd, start);
      gates.push(`lt(t,${offset.num}/${offset.den})`);
    }
    enable = gates.join("*");
  }
  const overlay = op.trackId !== "v1";
  const rgb = overlay ? "gbrap" : "gbrp";
  const { red, green, blue } = compilePixelProgram(program, Number(start.num) / Number(start.den));
  const equation = `geq=r='${red}':g='${green}':b='${blue}':interpolation=nearest` +
    (overlay ? ":a='alpha(X,Y)'" : "");
  if (!enable) return `${inputChain},format=${rgb},${equation}`;

  // Give the blend the original samples on its first input. A same-size scaler
  // lets the processed input negotiate that format (including chroma and bit depth).
  filters.push(`${inputChain},split[pixel_orig${index}][pixel_input${index}]`);
  filters.push(`[pixel_input${index}]format=${rgb},${equation}:enable='${enable}',scale=iw:ih[pixel_edit${index}]`);
  return `[pixel_orig${index}][pixel_edit${index}]blend=all_expr=B:shortest=1:enable='${enable}'`;
}

