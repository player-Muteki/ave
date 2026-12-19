/**
 * Executing a legacy migration.
 *
 * A legacy document stores where each clip sits, which part of its source it
 * uses and whether it is retimed or reversed. The legacy engine's inspect
 * output is not a second source of that information: it is the same numbers
 * projected to frames by a documented conversion. So this module reads the
 * document and applies that conversion itself, and the engine is not needed to
 * migrate a project.
 *
 * The conversion is the one the legacy engine uses, not an approximation of
 * it: a frame index is the floor of `tick * fps / TICKS_PER_SECOND`, and a
 * source position is the same tick expressed in the asset's own time base. A
 * migration that rounded instead of flooring would place a cut one frame away
 * from where the legacy project had it.
 *
 * `compareWithEngine` exists so that claim is checked against a real engine
 * rather than asserted: given what the engine reported for the same document,
 * it reports every position the two disagree on.
 */
import { z } from "zod";
import { editorFailure } from "@ave/contracts";
import { gcd, parseSnapshot, formatExactInteger, type Snapshot } from "@ave/project-model";
import { analyseLegacy } from "./legacy-report.js";
import { LEGACY_TICKS_PER_SECOND, frameOf } from "./legacy-time.js";

export { LEGACY_TICKS_PER_SECOND, frameOf };
import { MIGRATOR_VERSION, type ObjectMapping } from "./legacy-migrate.js";


/** The clips and markers this module reads out of a legacy document. */
const legacyClip = z.looseObject({
  id: z.int(),
  item: z.int(),
  start: z.int(),
  duration: z.int(),
  source_in: z.int(),
  speed: z.number(),
  reverse: z.boolean().optional(),
  enabled: z.boolean().optional(),
  link: z.number().nullable().optional(),
});
const legacyTrack = z.looseObject({
  id: z.int(),
  kind: z.string().optional(),
  items: z.array(legacyClip),
});
const legacySequence = z.looseObject({
  settings: z.looseObject({
    width: z.int().positive(),
    height: z.int().positive(),
    frame_rate: z.looseObject({ num: z.int().positive(), den: z.int().positive() }),
    sample_rate: z.int().positive().optional(),
  }),
  video_tracks: z.array(legacyTrack).optional(),
  audio_tracks: z.array(legacyTrack).optional(),
  markers: z.array(z.looseObject({
    id: z.union([z.int(), z.string()]),
    name: z.string().optional(),
    start: z.int(),
    duration: z.int().optional(),
  })).nullable().optional(),
});
const legacyDocument = z.looseObject({
  format: z.literal("filmcraft.project"),
  project: z.looseObject({
    items: z.record(z.string(), z.looseObject({
      id: z.int(),
      kind: z.looseObject({ Sequence: legacySequence.optional() }).optional(),
    })),
  }),
});

export type LegacySequence = z.infer<typeof legacySequence> & { readonly id: number };
export type LegacyClip = z.infer<typeof legacyClip>;

/** What the legacy engine reports for a sequence, when a caller has it. */
const engineClip = z.looseObject({
  clip: z.int(),
  item: z.int(),
  startFrame: z.int(),
  endFrame: z.int(),
  sourceIn: z.int(),
  sourceOut: z.int(),
  speed: z.number().optional(),
  reverse: z.boolean().optional(),
});
const engineTrack = z.looseObject({ id: z.int(), items: z.array(engineClip) });
const engineSequence = z.looseObject({
  settings: z.looseObject({ frame_rate: z.looseObject({ num: z.int(), den: z.int() }) }),
  duration: z.int(),
  durationFrames: z.int(),
  video: z.array(engineTrack),
  audio: z.array(engineTrack),
});

/**
 * A clip the user had rendered in the legacy environment because it could not
 * be carried across.
 *
 * The plan allows this: an effect that cannot be converted losslessly may be
 * rendered in the old environment into media that carries its original source.
 * The rendering is the user's decision and happens there; what this migration
 * does is place the result and record, per clip, what became uneditable.
 */
export interface PrerenderedClip {
  /** The legacy clip this stands in for. */
  readonly legacyClip: number;
  /**
   * The report subject this decision answers, exactly as the report named it.
   *
   * A transition is reported against the track it sits on, not against a clip,
   * so which clip a rendering stands in for cannot be inferred from the subject.
   * Naming the subject here keeps the decision tied to what the report said
   * cannot be carried, rather than to a clip number that happened to be nearby.
   */
  readonly subject: string;
  /** The registered asset that shows the rendered result. */
  readonly assetId: string;
  /** Source interval in the asset's own time base. */
  readonly sourcePts: readonly [number, number];
  /** Output interval in sequence frames. */
  readonly frames: readonly [number, number];
  /** What was lost, in the user's terms. */
  readonly lostEditability: string;
}

export interface MigrateOptions {
  /** The legacy document, read from a copy. */
  readonly document: Uint8Array;
  readonly sourceSha256: string;
  /** Every asset the legacy project referenced, already registered by hash. */
  readonly assets: readonly {
    id: string;
    sha256: string;
    /** The legacy item number this asset is bound to. */
    legacyItem: number;
    videoTimeBase: readonly [number, number];
    audioRate?: number;
    /** How many channels the sound carries, so the native mix keeps its sides. */
    audioChannels?: number;
  }[];
  /**
   * Clips the user had rendered in the legacy environment, keyed by the
   * subject the report named. An entry here is the user's decision for that
   * subject; a subject the report calls unsupported and that has no entry here
   * still stops the migration.
   */
  readonly prerendered?: readonly PrerenderedClip[];
}

export interface MigrateResult {
  readonly snapshot: Snapshot;
  readonly mapping: readonly ObjectMapping[];
  readonly migratorVersion: string;
  readonly sourceSha256: string;
  /** Frames the legacy project had, for the comparison the plan requires. */
  readonly legacyFrames: number;
  /** Frames the native project has. */
  readonly nativeFrames: number;
  /** Cut positions, for the same comparison. */
  readonly legacyCuts: readonly number[];
  readonly nativeCuts: readonly number[];
  /**
   * The audio length on each side, in samples at the sequence's own rate.
   * The plan requires a migration to compare audio length as well as frames.
   */
  readonly legacySamples: number;
  readonly nativeSamples: number;
  /**
   * What each clip the user rendered in the legacy environment can no longer
   * do. The plan requires the lost editability to be stated, not hidden.
   */
  readonly lostEditability: readonly { subject: string; lost: string }[];
}


/**
 * A tick expressed in an asset's own time base.
 *
 * The source interval has to be exact: a position that does not land on a
 * whole number of asset ticks is refused rather than rounded, because rounding
 * would move the source frame the clip shows.
 */
export function assetTicks(
  tick: bigint | number,
  timeBase: readonly [number, number],
  what: string,
): bigint {
  const value = BigInt(tick) * BigInt(timeBase[1]);
  const divisor = LEGACY_TICKS_PER_SECOND * BigInt(timeBase[0]);
  const quotient = value / divisor;
  if (quotient * divisor !== value) {
    editorFailure(
      "NEEDS_RECONCILIATION",
      `${what} 无法精确换算到素材时基 ${timeBase[0]}/${timeBase[1]}；` +
      "原生工程按素材时基记录源位置，舍入会改变取帧",
    );
  }
  return quotient;
}

/** The media tick a legacy clip consumes from its source, as the engine counts it. */
function sourceOutOf(clip: LegacyClip): number {
  // The engine rounds the scaled duration, so a retimed clip consumes a whole
  // number of source ticks.
  return clip.source_in + Math.round(clip.duration * Math.abs(clip.speed));
}

/**
 * Read the one sequence a legacy document is migrated from.
 *
 * A sequence's identifier is the project item that holds it, not a field
 * inside the sequence itself, so the two are read together.
 */
export function readSequence(document: Uint8Array): LegacySequence {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(document));
  } catch {
    editorFailure("INVALID_ARGUMENT", "无效的旧工程文档");
  }
  const parsed = legacyDocument.safeParse(raw);
  if (!parsed.success) editorFailure("SCHEMA_UNSUPPORTED", "旧工程版本不受支持");
  const sequences = Object.values(parsed.data.project.items)
    .flatMap(item => (item.kind?.Sequence ? [{ ...item.kind.Sequence, id: item.id }] : []));
  if (sequences.length !== 1) {
    editorFailure(
      "NEEDS_RECONCILIATION",
      `旧工程含 ${sequences.length} 个序列；迁移一次只处理一个序列`,
    );
  }
  return sequences[0]!;
}

/** The picture clips of a sequence, and the sound clips paired with each. */
function pairClips(sequence: LegacySequence): { video: LegacyClip; audio?: LegacyClip }[] {
  const video = (sequence.video_tracks ?? []).flatMap(track => track.items);
  const audio = (sequence.audio_tracks ?? []).flatMap(track => track.items);
  const byLink = new Map<number, LegacyClip>();
  for (const clip of audio) {
    if (clip.link === null || clip.link === undefined) continue;
    if (byLink.has(clip.link)) {
      editorFailure("NEEDS_RECONCILIATION", `音频轨道存在重复的 link=${clip.link}，无法确定配对关系`);
    }
    byLink.set(clip.link, clip);
  }
  return video.map(clip => {
    const partner = clip.link === null || clip.link === undefined ? undefined : byLink.get(clip.link);
    if (!partner) return { video: clip };
    // A paired sound must sit exactly where its picture does, or merging the
    // two would move one of them. The report refuses a mismatch; this is the
    // same check, made where the merge actually happens.
    if (partner.item !== clip.item || partner.start !== clip.start ||
        partner.duration !== clip.duration || partner.source_in !== clip.source_in ||
        partner.speed !== clip.speed || (partner.reverse ?? false) !== (clip.reverse ?? false)) {
      editorFailure("NEEDS_RECONCILIATION", `片段 ${clip.id} 与 ${partner.id} 的位置或取帧不一致，无法合并`);
    }
    return { video: clip, audio: partner };
  });
}

/**
 * Carry a legacy project into a native snapshot.
 *
 * The report decides what may be carried: anything that needs a decision or
 * that cannot be represented stops the migration rather than being dropped.
 * What is carried is carried exactly, so the native project shows the same
 * frames the legacy one did.
 */
export function migrateLegacy(options: MigrateOptions): MigrateResult {
  const report = analyseLegacy(options.document, options.sourceSha256);
  // A subject the user rendered in the legacy environment is their decision for
  // that subject. Everything the report still calls unsupported has no decision
  // behind it and stops the migration, because dropping it would be silent.
  const decided = new Set((options.prerendered ?? []).map(clip => clip.subject));
  const undecided = report.entries.filter(entry =>
    entry.category === "unsupported" && !decided.has(entry.subject));
  if (undecided.length) {
    editorFailure(
      "NEEDS_RECONCILIATION",
      `迁移会丢弃 ${undecided.length} 项无法转换的内容；未选择时保留旧工程，禁止静默丢弃：` +
        undecided.map(entry => entry.subject).join("、"),
    );
  }
  // A decision that answers a subject the report never raised is refused rather
  // than applied: it would replace a clip nothing said was a problem. So is a
  // decision for a subject the report was able to carry: replacing a clip that
  // migrates exactly would change the work for no reason the report gave.
  const unsupported = new Set(
    report.entries.filter(entry => entry.category === "unsupported").map(entry => entry.subject),
  );
  for (const clip of options.prerendered ?? []) {
    if (!unsupported.has(clip.subject)) {
      editorFailure(
        "NEEDS_RECONCILIATION",
        `预渲染决定指向的报告项「${clip.subject}」${report.entries.some(entry => entry.subject === clip.subject)
          ? "不是无法转换的内容；替换能精确迁移的片段会改变成片"
          : "不存在；没有依据的替换会改变成片"}`,
      );
    }
  }
  // One decision per clip, and one per subject: two decisions for the same
  // clip would silently drop one of them, and two for one subject would
  // answer the same report line twice.
  const byClip = new Map<number, number>();
  const bySubject = new Map<string, number>();
  for (const clip of options.prerendered ?? []) {
    if (byClip.has(clip.legacyClip)) {
      editorFailure("NEEDS_RECONCILIATION", `片段 ${clip.legacyClip} 有多条预渲染决定；一条决定只替换一个片段`);
    }
    if (bySubject.has(clip.subject)) {
      editorFailure("NEEDS_RECONCILIATION", `报告项「${clip.subject}」有多条预渲染决定；一项决定只回答一条报告`);
    }
    byClip.set(clip.legacyClip, 1);
    bySubject.set(clip.subject, 1);
  }
  // Two kinds of entry the report calls "needs a decision" are resolved by
  // this migration itself rather than by the user:
  //
  // - Media has to be re-registered by hash. The caller supplies the
  //   registered assets, so the decision has been made.
  // - Time precision has to be checked. The result carries the legacy and
  //   native frame counts and cut points, which is that check.
  //
  // Anything else that needs a decision still stops the migration.
  const registered = new Set(options.assets.map(asset => asset.legacyItem));
  const unresolved = report.entries.filter(entry => {
    if (entry.category !== "needs_choice") return false;
    if (entry.kind === "precision") return false;
    if (entry.kind === "media") {
      const id = Number(/媒体 (\d+)/.exec(entry.subject)?.[1] ?? Number.NaN);
      return !registered.has(id);
    }
    return true;
  });
  if (unresolved.length) {
    editorFailure(
      "NEEDS_RECONCILIATION",
      `迁移需要 ${unresolved.length} 项决定：` + unresolved.map(entry => entry.subject).join("、"),
    );
  }

  const sequence = readSequence(options.document);
  const { num, den } = sequence.settings.frame_rate;
  const byLegacyItem = new Map(options.assets.map(asset => [asset.legacyItem, asset]));
  const pairs = pairClips(sequence);

  // A boundary that is not on a whole frame is refused by the report, which
  // reads every clip this migration would write and uses the same frame
  // arithmetic. The positions below are floored because that is the engine's
  // own conversion, and flooring is only exact for a boundary the report has
  // already checked is on a frame.

  // A decision names a clip, and a clip that the document does not have cannot
  // be replaced: the decision would silently apply to nothing while the
  // subject it answered stayed undecided.
  const videoClipIds = new Set(pairs.map(({ video }) => video.id));
  for (const clip of options.prerendered ?? []) {
    if (!videoClipIds.has(clip.legacyClip)) {
      editorFailure(
        "NEEDS_RECONCILIATION",
        `预渲染决定指向的片段 ${clip.legacyClip} 不在旧工程的画面轨上；替换不存在的片段不会解决任何问题`,
      );
    }
  }

  const clips: unknown[] = [];
  // The legacy side of the comparison is computed from the legacy document
  // alone. Deriving it from the clips this migration writes would compare the
  // native project with itself, and a migration that shortened the work would
  // report that nothing changed.
  const legacyCuts: number[] = [];
  for (const { video } of pairs) {
    const start = frameOf(video.start, num, den);
    if (start > 0) legacyCuts.push(start);
  }
  const legacyEnds = pairs.map(({ video }) => video.start + video.duration);
  const legacyDuration = legacyEnds.length ? Math.max(...legacyEnds) : 0;
  // The engine counts the frames a range covers, so a partial last frame still
  // counts as one.
  const legacyFrameCount = legacyDuration > 0
    ? frameOf(legacyDuration - 1, num, den) + 1
    : 0;
  const prerendered = new Map((options.prerendered ?? []).map(clip => [clip.legacyClip, clip]));
  /** What each prerendered clip can no longer do, so a reviewer can see it. */
  const losses: { subject: string; lost: string }[] = [];
  for (const { video } of pairs) {
    const stand = prerendered.get(video.id);
    if (stand) {
      // The user rendered this clip in the legacy environment. Its picture and
      // sound come from that rendering, so the native clip shows the asset
      // instead of the legacy source, and what became uneditable is recorded.
      const asset = options.assets.find(candidate => candidate.id === stand.assetId);
      if (!asset) {
        editorFailure("ASSET_NOT_FOUND", `预渲染片段 ${video.id} 引用的素材 ${stand.assetId} 未登记`);
      }
      // A rendering replaces where this clip's picture and sound come from. It
      // does not move the clip: the frames it covers are the frames the legacy
      // document gave the clip. Anything else would let a migration lengthen
      // or reorder the work under the name of a replacement.
      const outputStart = frameOf(video.start, num, den);
      const outputEnd = frameOf(video.start + video.duration, num, den);
      const [start, end] = stand.frames;
      if (start !== outputStart || end !== outputEnd) {
        editorFailure(
          "NEEDS_RECONCILIATION",
          `预渲染片段 ${video.id} 的输出区间 [${start},${end}) 与旧工程中该片段的位置 ` +
            `[${outputStart},${outputEnd}) 不一致；预渲染只替换画面来源，不移动片段`,
        );
      }
      // The source interval is in the rendered asset's own time base, exactly
      // as it is for any other clip: a rendering is a piece of media, not a
      // count of frames. What it has to cover is the same span of time the
      // clip occupies in the program, so the two durations are compared in
      // seconds, cross-multiplied on integers. A rendering that covers a
      // different span would silently retime the clip, and an interval that
      // covers only a tick or two of a frame would freeze the picture on one
      // source frame for the whole clip.
      const [from, to] = stand.sourcePts;
      const sourceLength = BigInt(to) - BigInt(from);
      const outputLength = BigInt(outputEnd - outputStart);
      if (sourceLength <= 0n || outputLength <= 0n) {
        editorFailure("INVALID_ARGUMENT", `预渲染片段 ${video.id} 的源区间或输出区间为空`);
      }
      const [tbNum, tbDen] = asset.videoTimeBase;
      // sourceLength * tbNum / tbDen seconds must equal outputLength * den / num seconds.
      const sourceSpan = sourceLength * BigInt(tbNum) * BigInt(num);
      const outputSpan = outputLength * BigInt(den) * BigInt(tbDen);
      if (sourceSpan !== outputSpan) {
        editorFailure(
          "NEEDS_RECONCILIATION",
          `预渲染片段 ${video.id} 的源区间 ${sourceLength.toString()} tick（素材时基 ${tbNum}/${tbDen}）` +
            `与它在成片中的 ${outputLength.toString()} 帧（${num}/${den}）时长不同；` +
            "预渲染只替换画面来源，不改变片段的时长",
        );
      }
      // The native model requires a clip to consume its source interval
      // exactly, so the step is the source length over the output length. The
      // two are in different units, which is exactly why it is a ratio.
      const rendered: Record<string, unknown> = {
        id: `legacy-${video.id}`,
        assetId: asset.id,
        sourcePts: [formatExactInteger(BigInt(from)), formatExactInteger(BigInt(to))],
        frames: [outputStart, outputEnd],
      };
      if (sourceLength !== outputLength) {
        const divisor = gcd(sourceLength, outputLength);
        rendered.speed = [Number(sourceLength / divisor), Number(outputLength / divisor)];
      }
      clips.push(rendered);
      losses.push({ subject: `片段 ${video.id}`, lost: stand.lostEditability });
      continue;
    }
    const asset = byLegacyItem.get(video.item);
    if (!asset) {
      editorFailure("ASSET_NOT_FOUND", `旧工程片段 ${video.id} 引用的素材 ${video.item} 未登记`);
    }
    const what = `片段 ${video.id} 的源区间`;
    const sourceStart = assetTicks(video.source_in, asset.videoTimeBase, `${what}起点`);
    const sourceEnd = assetTicks(sourceOutOf(video), asset.videoTimeBase, `${what}终点`);
    const outputStart = frameOf(video.start, num, den);
    const outputEnd = frameOf(video.start + video.duration, num, den);
    // The native model requires a retimed clip to consume its source interval
    // exactly. The legacy engine rounds a scaled duration to whole source
    // ticks, so the real step is the source length over the output length,
    // which is an exact ratio and needs no decimal conversion.
    const sourceLength = sourceEnd - sourceStart;
    const outputLength = BigInt(outputEnd - outputStart);
    const entry: Record<string, unknown> = {
      id: `legacy-${video.id}`,
      assetId: asset.id,
      sourcePts: [formatExactInteger(sourceStart), formatExactInteger(sourceEnd)],
      frames: [outputStart, outputEnd],
    };
    if (sourceLength !== outputLength) {
      const divisor = gcd(sourceLength, outputLength);
      entry.speed = [Number(sourceLength / divisor), Number(outputLength / divisor)];
    }
    if (video.reverse === true) entry.reverse = true;
    clips.push(entry);
  }

  const markers = (sequence.markers ?? []).map(marker => ({
    id: `legacy-marker-${marker.id}`,
    name: marker.name || "未命名标记",
    frames: [
      frameOf(marker.start, num, den),
      frameOf(marker.start + (marker.duration ?? 0), num, den),
    ] as [number, number],
  })).filter(marker => marker.frames[1] > marker.frames[0]);

  const nativeFrames = clips.reduce<number>((end, clip) => {
    const frames = (clip as { frames: [number, number] }).frames;
    return Math.max(end, frames[1]);
  }, 0);
  // The legacy sequence runs to the end of its last clip and renders the rest
  // as black. The native model has no such tail, so the two only agree when
  // the clips already reach the sequence end; the report refuses a gap.
  const legacyFrames = Math.max(legacyFrameCount, markers.reduce((end, m) => Math.max(end, m.frames[1]), 0));

  const snapshot = parseSnapshot({
    format: "ave",
    schemaVersion: 1,
    assets: options.assets.map(asset => ({
      id: asset.id,
      sha256: asset.sha256,
      videoTimeBase: asset.videoTimeBase,
      ...(asset.audioRate ? { audioRate: asset.audioRate } : {}),
      // The native mix places a mono source on both sides and keeps a stereo
      // source's sides. Without this the migrated project would fold every
      // source into one channel, which is not the sound the legacy project had.
      ...(asset.audioChannels ? { audioChannels: asset.audioChannels } : {}),
    })),
    fonts: [],
    sequence: {
      id: `legacy-seq-${sequence.id}`,
      size: [sequence.settings.width, sequence.settings.height],
      fps: [num, den],
      // The sequence's own rate decides the output sample grid. Taking it from
      // an asset would resample the mix to the asset's rate, which moves every
      // sample boundary the legacy project produced.
      audioRate: sequence.settings.sample_rate
        ?? options.assets.find(asset => asset.audioRate)?.audioRate
        ?? 48000,
      tracks: [{ id: "legacy-main", kind: "linked-av", clips }],
    },
    constraints: [],
    annotations: [],
    markers,
  });

  const nativeCuts = clips
    .map(clip => (clip as { frames: [number, number] }).frames[0])
    .filter(start => start > 0)
    .sort((a, b) => a - b);

  // Audio length follows the output frames, at the sequence's own rate. A
  // boundary is computed from the absolute frame, never by accumulating a
  // rounded per-frame value, so two adjacent segments meet at exactly one
  // sample and the total is exact.
  // This is the model's own sample grid: samplesPerFrame = audioRate * den / num,
  // and a boundary is that value scaled by the absolute frame.
  const rate = BigInt(snapshot.sequence.audioRate);
  const samplesAt = (frame: number) => Number((rate * BigInt(den) * BigInt(frame)) / BigInt(num));

  const nativeSamples = samplesAt(nativeFrames);
  const legacySamples = samplesAt(legacyFrames);

  return {
    snapshot,
    mapping: report.entries.map(entry => ({ legacy: entry.subject, kind: entry.kind, native: entry.subject })),
    migratorVersion: MIGRATOR_VERSION,
    sourceSha256: options.sourceSha256,
    legacyFrames,
    nativeFrames,
    legacyCuts: [...new Set(legacyCuts)].sort((a, b) => a - b),
    nativeCuts: [...new Set(nativeCuts)],
    legacySamples,
    nativeSamples,
    lostEditability: losses,
  };
}

/**
 * Compare what this module read out of a document with what the legacy engine
 * reported for the same document.
 *
 * An empty list means the two agree on every position. A non-empty list names
 * each disagreement, so the claim that the engine is not needed is checked
 * against the engine rather than believed.
 */
export function compareWithEngine(
  document: Uint8Array,
  inspection: unknown,
): { readonly differences: readonly string[]; readonly clips: number; readonly frames: number } {
  const sequence = readSequence(document);
  const reported = engineSequence.parse(inspection);
  const { num, den } = sequence.settings.frame_rate;
  const differences: string[] = [];

  if (reported.settings.frame_rate.num !== num || reported.settings.frame_rate.den !== den) {
    differences.push(
      `帧率：文档 ${num}/${den}，引擎 ${reported.settings.frame_rate.num}/${reported.settings.frame_rate.den}`,
    );
  }

  const derived = new Map<number, { start: number; end: number; sourceIn: number; sourceOut: number; speed: number; reverse: boolean; item: number }>();
  for (const track of [...(sequence.video_tracks ?? []), ...(sequence.audio_tracks ?? [])]) {
    for (const clip of track.items) {
      derived.set(clip.id, {
        start: frameOf(clip.start, num, den),
        end: frameOf(clip.start + clip.duration, num, den),
        sourceIn: clip.source_in,
        sourceOut: sourceOutOf(clip),
        speed: clip.speed,
        reverse: clip.reverse ?? false,
        item: clip.item,
      });
    }
  }

  let clips = 0;
  for (const track of [...reported.video, ...reported.audio]) {
    for (const clip of track.items) {
      clips++;
      const mine = derived.get(clip.clip);
      if (!mine) {
        differences.push(`引擎报告了文档里没有的片段 ${clip.clip}`);
        continue;
      }
      derived.delete(clip.clip);
      const theirs = {
        start: clip.startFrame, end: clip.endFrame,
        sourceIn: clip.sourceIn, sourceOut: clip.sourceOut,
        speed: clip.speed ?? 1, reverse: clip.reverse ?? false, item: clip.item,
      };
      if (mine.start !== theirs.start || mine.end !== theirs.end) {
        differences.push(`片段 ${clip.clip} 的输出区间：文档 [${mine.start},${mine.end})，引擎 [${theirs.start},${theirs.end})`);
      }
      if (mine.sourceIn !== theirs.sourceIn || mine.sourceOut !== theirs.sourceOut) {
        differences.push(`片段 ${clip.clip} 的源区间：文档 [${mine.sourceIn},${mine.sourceOut})，引擎 [${theirs.sourceIn},${theirs.sourceOut})`);
      }
      if (mine.item !== theirs.item || mine.speed !== theirs.speed || mine.reverse !== theirs.reverse) {
        differences.push(`片段 ${clip.clip} 的素材、变速或倒放不一致`);
      }
    }
  }
  for (const id of derived.keys()) differences.push(`文档里的片段 ${id} 引擎没有报告`);

  const ends = [...(sequence.video_tracks ?? []), ...(sequence.audio_tracks ?? [])]
    .flatMap(track => track.items)
    .map(clip => clip.start + clip.duration);
  const duration = ends.length ? Math.max(...ends) : 0;
  const frames = frameOf(duration > 0 ? duration - 1 : 0, num, den) + (duration > 0 ? 1 : 0);
  if (frames !== reported.durationFrames) {
    differences.push(`序列总帧数：文档 ${frames}，引擎 ${reported.durationFrames}`);
  }
  if (duration !== reported.duration) {
    differences.push(`序列时长：文档 ${duration}，引擎 ${reported.duration}`);
  }

  return { differences, clips, frames };
}
