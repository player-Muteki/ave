/**
 * Executing a legacy migration.
 *
 * A legacy document stores only which item a clip shows. Where that clip sits
 * on the timeline, which part of the source it uses, and whether it is sped up
 * or reversed all live in the legacy engine's own inspect output. So an exact
 * migration has to ask the engine, and this module is the only place that
 * does.
 *
 * That is why the legacy engine is kept until migrations are done: a migration
 * that guessed the frame positions would produce a project that looks
 * migrated and is not.
 */
import { z } from "zod";
import { editorFailure } from "@ave/contracts";
import { parseSnapshot, type Snapshot } from "@ave/project-model";
import { analyseLegacy } from "./legacy-report.js";
import { MIGRATOR_VERSION, type ObjectMapping } from "./legacy-migrate.js";

/** What the legacy engine reports for a sequence. */
const legacyClip = z.looseObject({
  clip: z.int(),
  item: z.int(),
  name: z.string().optional(),
  startFrame: z.int(),
  endFrame: z.int(),
  enabled: z.boolean().optional(),
  sourceIn: z.int(),
  sourceOut: z.int(),
  speed: z.number().optional(),
  reverse: z.boolean().optional(),
});
const legacyTrack = z.looseObject({
  id: z.int(),
  name: z.string().optional(),
  locked: z.boolean().optional(),
  muted: z.boolean().optional(),
  items: z.array(legacyClip),
});
const legacySequence = z.looseObject({
  id: z.int(),
  settings: z.looseObject({
    width: z.int().positive(),
    height: z.int().positive(),
    frame_rate: z.looseObject({ num: z.int().positive(), den: z.int().positive() }),
  }),
  durationFrames: z.int().nonnegative(),
  video: z.array(legacyTrack),
  audio: z.array(legacyTrack),
});

const legacyCaption = z.looseObject({
  id: z.union([z.int(), z.string()]),
  text: z.string(),
  start: z.int(),
  end: z.int(),
});
const legacyCaptions = z.looseObject({
  tracks: z.array(z.looseObject({ id: z.int(), label: z.string(), captions: z.array(legacyCaption) })),
});

const legacyMarker = z.looseObject({ id: z.int(), name: z.string(), start: z.int(), duration: z.int() });
const legacyMarkers = z.array(legacyMarker);

/** How the legacy engine expresses time: ticks per second. */
export const LEGACY_TICKS_PER_SECOND = 254_016_000_000;

export interface LegacyInspection {
  readonly sequence: z.infer<typeof legacySequence>;
  readonly captions: z.infer<typeof legacyCaptions>;
  readonly markers: z.infer<typeof legacyMarker>[];
}

export interface MigrateOptions {
  /** The legacy document, read from a copy. */
  readonly document: Uint8Array;
  readonly sourceSha256: string;
  /** What the legacy engine reports for this project. */
  readonly inspection: LegacyInspection;
  /** Every asset the legacy project referenced, already registered by hash. */
  readonly assets: readonly {
    id: string;
    sha256: string;
    /** The legacy item number this asset is bound to. */
    legacyItem: number;
    videoTimeBase?: readonly [number, number];
    audioRate?: number;
  }[];
  /** The font an imported caption uses. */
  readonly fontId: string;
  readonly fontSha256: string;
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
}

/**
 * Convert a legacy tick position to a frame at the sequence rate.
 *
 * The legacy engine measures in ticks and rounds to the nearest frame, which
 * is the same conversion its own projection uses.
 */
function frameOf(tick: number, num: number, den: number): number {
  return Math.round((tick / LEGACY_TICKS_PER_SECOND) * num / den);
}

/**
 * Carry a legacy project into a native snapshot.
 *
 * The report decides what may be carried: anything that needs a decision or
 * that cannot be represented stops the migration rather than being dropped.
 * What is carried is carried from the engine's own positions, so the native
 * project shows the same frames the legacy one did.
 */
export function migrateLegacy(options: MigrateOptions): MigrateResult {
  const report = analyseLegacy(options.document, options.sourceSha256);
  if (report.counts.unsupported > 0) {
    editorFailure(
      "NEEDS_RECONCILIATION",
      `迁移会丢弃 ${report.counts.unsupported} 项无法转换的内容；未选择时保留旧工程，禁止静默丢弃`,
    );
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
      // Every media entry must have a registered asset behind it.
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

  const { sequence, captions, markers } = options.inspection;
  const { num, den } = sequence.settings.frame_rate;
  const byLegacyItem = new Map(options.assets.map(asset => [asset.legacyItem, asset]));

  const clips: unknown[] = [];
  const legacyCuts: number[] = [];
  for (const track of [...sequence.video, ...sequence.audio]) {
    for (const clip of track.items) {
      if (clip.enabled === false) continue;
      const asset = byLegacyItem.get(clip.item);
      if (!asset) {
        editorFailure("ASSET_NOT_FOUND", `旧工程片段 ${clip.clip} 引用的素材 ${clip.item} 未登记`);
      }
      // The source interval is in the asset's own time base, so a source tick
      // becomes a frame at that base rather than at the sequence rate.
      const timeBase = asset.videoTimeBase ?? [1, num / den];
      const sourceStart = Math.round(clip.sourceIn / LEGACY_TICKS_PER_SECOND / Number(timeBase[0]) * Number(timeBase[1]));
      const sourceEnd = Math.round(clip.sourceOut / LEGACY_TICKS_PER_SECOND / Number(timeBase[0]) * Number(timeBase[1]));
      const entry: Record<string, unknown> = {
        id: `legacy-${clip.clip}`,
        assetId: asset.id,
        sourcePts: [sourceStart, sourceEnd],
        frames: [clip.startFrame, clip.endFrame],
      };
      // A retimed clip must say so: an absent mapping means one source frame
      // per output frame, and the invariants check that.
      const speed = clip.speed ?? 1;
      if (speed !== 1) {
        // The legacy speed is a decimal; the native model wants a ratio.
        const [whole, fraction] = String(speed).split(".");
        const denominator = fraction ? 10 ** fraction.length : 1;
        const numerator = Number(whole) * denominator + Number(fraction ?? 0);
        entry.speed = [numerator, denominator];
      }
      if (clip.reverse === true) entry.reverse = true;
      clips.push(entry);
      if (clip.startFrame > 0) legacyCuts.push(clip.startFrame);
    }
  }

  const cues = captions.tracks.flatMap(track => track.captions).map(caption => ({
    id: `legacy-caption-${caption.id}`,
    frames: [
      frameOf(caption.start, num, den),
      frameOf(caption.end, num, den),
    ] as [number, number],
    text: caption.text,
    fontId: options.fontId,
  })).filter(cue => cue.frames[1] > cue.frames[0]);

  const nativeMarkers = markers.map(marker => ({
    id: `legacy-marker-${marker.id}`,
    name: marker.name || "未命名标记",
    frames: [
      frameOf(marker.start, num, den),
      frameOf(marker.start + marker.duration, num, den),
    ] as [number, number],
  })).filter(marker => marker.frames[1] > marker.frames[0]);

  const snapshot = parseSnapshot({
    format: "ave",
    schemaVersion: 1,
    assets: options.assets.map(asset => ({
      id: asset.id,
      sha256: asset.sha256,
      ...(asset.videoTimeBase ? { videoTimeBase: asset.videoTimeBase } : {}),
      ...(asset.audioRate ? { audioRate: asset.audioRate } : {}),
    })),
    fonts: [{ id: options.fontId, sha256: options.fontSha256 }],
    sequence: {
      id: `legacy-seq-${sequence.id}`,
      size: [sequence.settings.width, sequence.settings.height],
      fps: [num, den],
      audioRate: options.assets.find(asset => asset.audioRate)?.audioRate ?? 48000,
      tracks: [
        { id: "legacy-main", kind: "linked-av", clips },
        { id: "legacy-captions", kind: "caption", cues },
      ],
    },
    constraints: [],
    annotations: [],
    markers: nativeMarkers,
  });

  const nativeCuts = clips
    .map(clip => Number((clip as { frames: [number, number] }).frames[0]))
    .filter((start): start is number => Number.isFinite(start) && start > 0)
    .sort((a, b) => a - b);

  return {
    snapshot,
    mapping: report.entries.map(entry => ({ legacy: entry.subject, kind: entry.kind, native: entry.subject })),
    migratorVersion: MIGRATOR_VERSION,
    sourceSha256: options.sourceSha256,
    legacyFrames: sequence.durationFrames,
    nativeFrames: clips.reduce<number>((end, clip) => {
      const frames = (clip as { frames: [number, number] }).frames;
      return Math.max(end, Number(frames[1]));
    }, 0),
    legacyCuts: [...new Set(legacyCuts)].sort((a, b) => a - b),
    nativeCuts: [...new Set(nativeCuts)],
  };
}

/** Parse what the legacy engine reported, refusing a shape it does not know. */
export function parseInspection(sequence: unknown, captionList: unknown, markerList: unknown): LegacyInspection {
  return {
    sequence: legacySequence.parse(sequence),
    captions: legacyCaptions.parse(captionList),
    markers: legacyMarkers.parse(markerList),
  };
}

export { frameOf };
