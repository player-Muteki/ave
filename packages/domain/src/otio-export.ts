import type {
  EditPlanDraftV1,
  EditingDocument,
  Rational,
  SourceAsset,
} from "@ave/contracts";
import { rationalAdd, rationalCompare, rationalSub } from "./rational.js";

export interface OtioRationalTime {
  OTIO_SCHEMA: "RationalTime.1";
  rate: number;
  value: number;
}

export interface OtioTimeRange {
  OTIO_SCHEMA: "TimeRange.1";
  start_time: OtioRationalTime;
  duration: OtioRationalTime;
}

export interface OtioMarker {
  OTIO_SCHEMA: "Marker.1";
  name: string;
  color: string;
  marked_range: OtioTimeRange;
  metadata: Record<string, unknown>;
}

export interface OtioEffect {
  OTIO_SCHEMA: "LinearTimeWarp.1" | "Effect.1";
  name: string;
  effect_name: string;
  time_scalar?: number;
  metadata: Record<string, unknown>;
}

export interface OtioExternalReference {
  OTIO_SCHEMA: "ExternalReference.1";
  name: string;
  target_url: string;
  available_range: OtioTimeRange | null;
  metadata: Record<string, unknown>;
}

export interface OtioClip {
  OTIO_SCHEMA: "Clip.1";
  name: string;
  source_range: OtioTimeRange;
  media_reference: OtioExternalReference;
  effects: OtioEffect[];
  markers: OtioMarker[];
  metadata: Record<string, unknown>;
}

export interface OtioTransition {
  OTIO_SCHEMA: "Transition.1";
  name: string;
  transition_type: string;
  in_offset: OtioRationalTime;
  out_offset: OtioRationalTime;
  metadata: Record<string, unknown>;
}

export interface OtioGap {
  OTIO_SCHEMA: "Gap.1";
  name: string;
  source_range: OtioTimeRange;
  effects: OtioEffect[];
  markers: OtioMarker[];
  metadata: Record<string, unknown>;
}

export type OtioTrackChild = OtioClip | OtioTransition | OtioGap;

export interface OtioTrack {
  OTIO_SCHEMA: "Track.1";
  name: string;
  kind: "Video" | "Audio";
  children: OtioTrackChild[];
  effects: OtioEffect[];
  markers: OtioMarker[];
  metadata: Record<string, unknown>;
}

export interface OtioTimeline {
  OTIO_SCHEMA: "Timeline.1";
  name: string;
  global_start_time: OtioRationalTime;
  tracks: {
    OTIO_SCHEMA: "Stack.1";
    name: string;
    children: OtioTrack[];
    effects: OtioEffect[];
    markers: OtioMarker[];
    metadata: Record<string, unknown>;
  };
  metadata: Record<string, unknown>;
}

export interface OtioExportOptions {
  name?: string;
  rate?: number;
  assets?: ReadonlyMap<string, SourceAsset> | readonly SourceAsset[];
  resolveMediaUrl?: (assetId: string, asset?: SourceAsset) => string;
}

function rationalToNumber(r: Rational): number {
  return Number(r.num) / Number(r.den);
}

function toOtioTime(r: Rational, rate: number): OtioRationalTime {
  const value = (Number(r.num) * rate) / Number(r.den);
  const rounded = Math.abs(value - Math.round(value)) < 1e-6 ? Math.round(value) : Number(value.toFixed(6));
  return {
    OTIO_SCHEMA: "RationalTime.1",
    rate,
    value: rounded,
  };
}

function toOtioRange(
  range: { start: Rational; duration: Rational },
  rate: number,
): OtioTimeRange {
  return {
    OTIO_SCHEMA: "TimeRange.1",
    start_time: toOtioTime(range.start, rate),
    duration: toOtioTime(range.duration, rate),
  };
}

function normalizeAssetMap(
  assets?: ReadonlyMap<string, SourceAsset> | readonly SourceAsset[],
): Map<string, SourceAsset> {
  if (!assets) return new Map();
  if (assets instanceof Map) return new Map(assets);
  return new Map((assets as readonly SourceAsset[]).map((a) => [a.assetId, a]));
}

function inferSequenceRate(
  draft: EditPlanDraftV1,
  assets: Map<string, SourceAsset>,
  explicitRate?: number,
): number {
  if (explicitRate && explicitRate > 0) return explicitRate;
  for (const trim of draft.trimOperations) {
    const asset = assets.get(trim.source.assetId);
    const video = asset?.streams.find((s) => s.kind === "video" && s.averageRate);
    if (video?.averageRate) {
      const fps = rationalToNumber(video.averageRate);
      if (Number.isFinite(fps) && fps > 0) return Number(fps.toFixed(6));
    }
  }
  return 25;
}

/**
 * Exports an AVE EditPlanDraftV1 to a standards-compliant OpenTimelineIO (OTIO)
 * JSON object (`Timeline.1`) for interchange with DaVinci Resolve, Premiere Pro,
 * Kdenlive, and other OTIO-capable NLEs.
 */
export function exportPlanToOtio(
  draft: EditPlanDraftV1,
  options: OtioExportOptions = {},
): OtioTimeline {
  const assets = normalizeAssetMap(options.assets);
  const rate = inferSequenceRate(draft, assets, options.rate);

  const audioByClip = new Map(draft.audioOperations.map((a) => [a.clipId, a]));
  const transformByClip = new Map(draft.transformOperations.map((t) => [t.clipId, t]));
  const transitionAfterLeft = new Map(
    draft.transitionOperations.map((tr) => [tr.leftClipId, tr]),
  );

  // Group trims by trackId, preserving order
  const trimsByTrack = new Map<string, EditPlanDraftV1["trimOperations"]>();
  const sortedTrims = [...draft.trimOperations].sort(
    (a, b) => Number(a.order) - Number(b.order),
  );
  for (const trim of sortedTrims) {
    const list = trimsByTrack.get(trim.trackId) ?? [];
    list.push(trim);
    trimsByTrack.set(trim.trackId, list);
  }

  const videoTracks: OtioTrack[] = [];
  const audioChildren: OtioTrackChild[] = [];

  for (const [trackId, trims] of trimsByTrack.entries()) {
    const children: OtioTrackChild[] = [];
    let cursor: Rational = { num: "0", den: "1" };

    for (const trim of trims) {
      const gapDelta = rationalSub(trim.recordRange.start, cursor);
      if (rationalCompare(gapDelta, { num: "0", den: "1" }) > 0) {
        children.push({
          OTIO_SCHEMA: "Gap.1",
          name: `${trackId}-gap`,
          source_range: toOtioRange(
            { start: { num: "0", den: "1" }, duration: gapDelta },
            rate,
          ),
          effects: [],
          markers: [],
          metadata: {},
        });
      }

      const asset = assets.get(trim.source.assetId);
      const targetUrl =
        options.resolveMediaUrl?.(trim.source.assetId, asset) ??
        asset?.displayName ??
        `${trim.source.assetId}.mp4`;

      const effects: OtioEffect[] = [];
      if (trim.speed) {
        const scalar = rationalToNumber(trim.speed);
        if (Math.abs(scalar - 1) > 1e-6) {
          effects.push({
            OTIO_SCHEMA: "LinearTimeWarp.1",
            name: "Speed",
            effect_name: "LinearTimeWarp",
            time_scalar: scalar,
            metadata: { aveSpeed: trim.speed },
          });
        }
      }

      const transform = transformByClip.get(trim.clipId);
      const audio = audioByClip.get(trim.clipId);
      const clip: OtioClip = {
        OTIO_SCHEMA: "Clip.1",
        name: trim.clipId,
        source_range: toOtioRange(trim.sourceRange, rate),
        media_reference: {
          OTIO_SCHEMA: "ExternalReference.1",
          name: asset?.displayName ?? trim.source.assetId,
          target_url: targetUrl,
          available_range: null,
          metadata: {
            ave: {
              assetId: trim.source.assetId,
              assetContentHash: trim.source.assetContentHash,
              streamUid: trim.source.streamUid,
              probeRevision: trim.source.probeRevision,
            },
          },
        },
        effects,
        markers: [],
        metadata: {
          ave: {
            opId: trim.opId,
            order: trim.order,
            recordRange: trim.recordRange,
            ...(transform ? { transform } : {}),
          },
        },
      };
      children.push(clip);

      if (trackId === "v1") {
        audioChildren.push({
          ...clip,
          name: `${trim.clipId}-audio`,
          metadata: {
            ave: {
              clipId: trim.clipId,
              ...(audio ? { audio } : {}),
            },
          },
        });
      }

      const transition = transitionAfterLeft.get(trim.clipId);
      if (transition && transition.trackId === trackId) {
        const halfDur: Rational = {
          num: transition.duration.num,
          den: (BigInt(transition.duration.den) * 2n).toString(),
        };
        const otioTransition: OtioTransition = {
          OTIO_SCHEMA: "Transition.1",
          name: transition.opId,
          transition_type: "SMPTE_Dissolve",
          in_offset: toOtioTime(halfDur, rate),
          out_offset: toOtioTime(halfDur, rate),
          metadata: {
            ave: {
              kind: transition.kind,
              leftClipId: transition.leftClipId,
              rightClipId: transition.rightClipId,
              duration: transition.duration,
            },
          },
        };
        children.push(otioTransition);
        if (trackId === "v1") {
          audioChildren.push({ ...otioTransition, name: `${transition.opId}-audio` });
        }
      }

      cursor = rationalAdd(trim.recordRange.start, trim.recordRange.duration);
    }

    const markers: OtioMarker[] =
      trackId === "v1"
        ? draft.subtitleOperations.map((cue) => ({
            OTIO_SCHEMA: "Marker.1",
            name: cue.text,
            color: "CYAN",
            marked_range: toOtioRange(cue.range, rate),
            metadata: {
              ave: {
                cueId: cue.cueId,
                opId: cue.opId,
                mode: cue.mode,
                style: cue.style,
              },
            },
          }))
        : [];

    videoTracks.push({
      OTIO_SCHEMA: "Track.1",
      name: trackId.toUpperCase(),
      kind: "Video",
      children,
      effects: [],
      markers,
      metadata: { aveTrackId: trackId },
    });
  }

  const tracks: OtioTrack[] = [...videoTracks];
  if (audioChildren.length > 0) {
    tracks.push({
      OTIO_SCHEMA: "Track.1",
      name: "A1",
      kind: "Audio",
      children: audioChildren,
      effects: [],
      markers: [],
      metadata: {
        aveTrackId: "a1",
        ...(draft.audioTrackOperations?.length ? { audioTrackOperations: draft.audioTrackOperations } : {}),
      },
    });
  }

  return {
    OTIO_SCHEMA: "Timeline.1",
    name: options.name ?? (draft.intent || `AVE ${draft.projectId}`),
    global_start_time: { OTIO_SCHEMA: "RationalTime.1", rate, value: 0 },
    tracks: {
      OTIO_SCHEMA: "Stack.1",
      name: "tracks",
      children: tracks,
      effects: [],
      markers: [],
      metadata: {},
    },
    metadata: {
      ave: {
        schemaVersion: draft.schemaVersion,
        projectId: draft.projectId,
        baseTimelineRevision: draft.baseTimelineRevision,
        baseAssetManifestHash: draft.baseAssetManifestHash,
        ...(draft.outputRange ? { outputRange: draft.outputRange } : {}),
      },
    },
  };
}

export function exportEditingDocumentToOtio(
  document: EditingDocument,
  options: OtioExportOptions = {},
): OtioTimeline {
  const timeline = exportPlanToOtio(document.draft, options);
  const aveMeta = (timeline.metadata.ave ?? {}) as Record<string, unknown>;
  timeline.metadata.ave = {
    ...aveMeta,
    editingSchemaVersion: document.schemaVersion,
    sequenceId: document.sequenceId,
    protectedClips: document.protectedClips,
    lockedTrackIds: document.lockedTrackIds,
    manualClipIds: document.manualClipIds,
  };
  return timeline;
}

export function serializeOtio(timeline: OtioTimeline): string {
  return `${JSON.stringify(timeline, null, 2)}\n`;
}
