import type { SourceAsset } from "@ave/contracts";
import {
  playbackDurationSeconds,
  presentationSpans,
  probeStartTime,
  type FrameIndex,
  type FrameSpan,
} from "@ave/domain";

export interface ProbeDocumentLike {
  format?: { start_time?: string; duration?: string };
  streams: Array<{
    index: number;
    codec_type?: string;
    time_base?: string;
    start_pts?: number;
    duration_ts?: number;
  }>;
}

/** Resolve original stream clocks once, falling back to the verified presentation index. */
export function assetTiming(
  asset: SourceAsset,
  probe: ProbeDocumentLike,
  readIndex: () => FrameIndex,
) {
  const byIndex = new Map(
    probe.streams.map((stream) => [stream.index, stream]),
  );
  const withoutDuration = asset.streams.filter(
    ({ streamIndex, kind }) =>
      (kind === "audio" || kind === "video") &&
      byIndex.get(streamIndex)?.duration_ts === undefined,
  );
  const spans = withoutDuration.length
    ? presentationSpans(readIndex(), asset, withoutDuration)
    : new Map<number, FrameSpan>();
  const streams = asset.streams.map(
    ({
      streamIndex,
      streamUid,
      kind,
      codec,
      timeBase,
      averageRate,
      width,
      height,
      sampleRate,
      still,
    }) => {
      const stream = byIndex.get(streamIndex);
      const sameClock =
        stream?.codec_type === kind &&
        stream.time_base === `${timeBase.num}/${timeBase.den}`;
      const start = sameClock ? stream.start_pts : undefined;
      const duration = sameClock ? stream.duration_ts : undefined;
      const span = sameClock ? spans.get(streamIndex) : undefined;
      const measured =
        span &&
        (start === undefined ||
          (Number.isSafeInteger(start) && BigInt(start) === span.first))
          ? span
          : undefined;
      return {
        streamUid,
        kind,
        codec,
        timeBase,
        averageRate,
        width,
        height,
        sampleRate,
        ...(still && { still }),
        startPts: Number.isSafeInteger(start)
          ? String(start)
          : measured?.first.toString(),
        durationTicks:
          duration !== undefined &&
          duration >= 0 &&
          Number.isSafeInteger(duration)
            ? String(duration)
            : measured && (measured.end - measured.first).toString(),
      };
    },
  );
  const inputStartTime = probeStartTime(probe.format?.start_time);
  const durationSeconds = playbackDurationSeconds(
    probe.format?.duration,
    inputStartTime,
    streams,
  );
  return { streams, durationSeconds, inputStartTime };
}
