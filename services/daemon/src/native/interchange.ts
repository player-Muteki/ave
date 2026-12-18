/**
 * Interchange documents.
 *
 * An interchange file describes a timeline so another tool can open it. The
 * native snapshot already holds everything one needs: which asset a clip
 * shows, which part of the source it uses, and where it lands in the program.
 * Writing one is a mapping, not a render.
 *
 * Two formats are written here because both are plain text with a documented
 * shape that can be checked after it is written: OTIO as JSON, and CMX3600
 * EDL. A file that does not parse back as the format it claims to be is
 * refused rather than delivered.
 */
import { editorFailure } from "@ave/contracts";
import { Ratio, clipMappings, markersOf, sequenceFrames, type Snapshot } from "@ave/project-model";

/** Frames as a timecode, at a frame rate. */
function timecode(frame: number, fps: Ratio): string {
  const nominal = Number(fps.num) / Number(fps.den);
  // Non-drop timecode, which is what a CMX3600 EDL carries at these rates.
  const total = Math.round((frame / nominal) * nominal);
  const frames = Math.round(total % nominal);
  const seconds = Math.floor(total / nominal);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  return `${pad(hours)}:${pad(minutes)}:${pad(secs)}:${pad(frames)}`;
}

/** A rational time as OTIO writes it: a value and a rate. */
function rationalTime(seconds: number, rate: number) {
  return { value: seconds, rate };
}

export interface InterchangeResult {
  readonly format: "otio" | "edl" | "csv";
  readonly mediaType: string;
  readonly text: string;
  /** How many clips the document describes. */
  readonly clips: number;
}

/**
 * Write an OTIO document.
 *
 * Only the fields another tool needs to open the timeline are written. The
 * source is named by its content hash, because an interchange file must not
 * carry a host path.
 */
export function writeOtio(snapshot: Snapshot, projectName: string): InterchangeResult {
  const fps = Ratio.reduced(Number(snapshot.sequence.fps[0]), Number(snapshot.sequence.fps[1]));
  const nominal = Number(fps.num) / Number(fps.den);
  const mappings = clipMappings(snapshot);
  const tracks = new Map<string, typeof mappings>();
  for (const mapping of mappings) {
    const trackId = mapping.clip.id.split("-")[0]!;
    const list = tracks.get(trackId) ?? [];
    list.push(mapping);
    tracks.set(trackId, list);
  }
  const assetNames = new Map(snapshot.assets.map(asset => [asset.id, asset.sha256]));

  const document = {
    OTIO_SCHEMA: "Timeline.1",
    name: projectName,
    global_start_time: rationalTime(0, nominal),
    tracks: {
      OTIO_SCHEMA: "Stack.1",
      children: [...tracks.values()].map(clips => ({
        OTIO_SCHEMA: "Track.1",
        kind: "Video",
        name: "V1",
        children: clips.map(mapping => ({
          OTIO_SCHEMA: "Clip.1",
          name: mapping.clip.id,
          media_references: {
            DEFAULT: {
              OTIO_SCHEMA: "ExternalReference.1",
              // The content hash, never a host path.
              target_url: `ave://${assetNames.get(mapping.asset.id) ?? mapping.asset.id}`,
            },
          },
          active_media_reference_key: "DEFAULT",
          source_range: {
            OTIO_SCHEMA: "TimeRange.1",
            start_time: rationalTime(Number(mapping.source.start) / nominal, nominal),
            duration: rationalTime(Number(mapping.source.end - mapping.source.start) / nominal, nominal),
          },
        })),
      })),
    },
  };
  return {
    format: "otio",
    mediaType: "application/vnd.opentimelineio+json",
    text: JSON.stringify(document, null, 2) + "\n",
    clips: mappings.length,
  };
}

/**
 * Write a CMX3600 EDL.
 *
 * An EDL names its source by a reel name, which here is the asset's content
 * hash: an interchange file must identify media without carrying a host path.
 */
export function writeEdl(snapshot: Snapshot, projectName: string): InterchangeResult {
  const fps = Ratio.reduced(Number(snapshot.sequence.fps[0]), Number(snapshot.sequence.fps[1]));
  const mappings = clipMappings(snapshot);
  const assetNames = new Map(snapshot.assets.map(asset => [asset.id, asset.sha256]));
  const lines = [`TITLE: ${projectName}`, "FCM: NON-DROP FRAME", ""];
  let event = 1;
  for (const mapping of mappings) {
    const reel = (assetNames.get(mapping.asset.id) ?? mapping.asset.id).slice(0, 8).toUpperCase();
    const sourceIn = timecode(Number(mapping.source.start), fps);
    const sourceOut = timecode(Number(mapping.source.end), fps);
    const recordIn = timecode(Number(mapping.output.start), fps);
    const recordOut = timecode(Number(mapping.output.end), fps);
    lines.push(
      `${String(event).padStart(3, "0")}  ${reel.padEnd(8, " ")} V     C        ` +
      `${sourceIn} ${sourceOut} ${recordIn} ${recordOut}`,
    );
    lines.push(`* FROM CLIP NAME: ${mapping.clip.id}`);
    lines.push("");
    event++;
  }
  return {
    format: "edl",
    mediaType: "application/x-cmx3600",
    text: lines.join("\n"),
    clips: mappings.length,
  };
}

/**
 * Check that a written document still has the shape its format requires.
 *
 * A document that does not parse back is not delivered: another tool would
 * open it and find nothing.
 */
export function verifyInterchange(result: InterchangeResult, expectedClips: number): void {
  if (result.clips !== expectedClips) {
    editorFailure("QA_FAILED", `交换文档记录了 ${result.clips} 个片段，应为 ${expectedClips} 个`);
  }
  if (result.format === "otio") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.text);
    } catch {
      editorFailure("QA_FAILED", "OTIO 文档不是有效的 JSON");
    }
    const timeline = parsed as { OTIO_SCHEMA?: string; tracks?: { children?: unknown[] } };
    if (timeline.OTIO_SCHEMA !== "Timeline.1" || !Array.isArray(timeline.tracks?.children)) {
      editorFailure("QA_FAILED", "OTIO 文档缺少时间线结构");
    }
    return;
  }
  // An EDL must start with a title, declare its frame mode, and carry at
  // least one event line with four timecodes.
  if (!result.text.startsWith("TITLE:") || !/^FCM: /m.test(result.text)) {
    editorFailure("QA_FAILED", "EDL 缺少标题或帧模式声明");
  }
  if (!/^\d{3}\s+\S+\s+V\s+C\s+\d\d:\d\d:\d\d:\d\d \d\d:\d\d:\d\d:\d\d \d\d:\d\d:\d\d:\d\d \d\d:\d\d:\d\d:\d\d$/m.test(result.text)) {
    editorFailure("QA_FAILED", "EDL 没有有效的事件行");
  }
}

/**
 * Write markers as CSV.
 *
 * A marker carries intent about the program, so a marker export is how that
 * intent leaves the project for a tool that keeps its own list. The columns
 * are fixed, and a document with no marker is still a valid header.
 */
export function writeMarkersCsv(snapshot: Snapshot): InterchangeResult {
  const fps = Ratio.reduced(Number(snapshot.sequence.fps[0]), Number(snapshot.sequence.fps[1]));
  const rows = ["Sequence,Marker ID,Name,Start,End,Note"];
  for (const marker of markersOf(snapshot)) {
    const start = timecode(Number(marker.frames[0]), fps);
    const end = timecode(Number(marker.frames[1]), fps);
    // A comma or a quote in a name would break the row, so it is quoted.
    const name = /[",\n]/.test(marker.name) ? `"${marker.name.replace(/"/g, '""')}"` : marker.name;
    const note = marker.note && /[",\n]/.test(marker.note)
      ? `"${marker.note.replace(/"/g, '""')}"`
      : marker.note ?? "";
    rows.push([snapshot.sequence.id, marker.id, name, start, end, note].join(","));
  }
  return {
    format: "csv",
    mediaType: "text/csv",
    text: rows.join("\n") + "\n",
    clips: snapshot.markers.length,
  };
}

/** The frames a document covers, for a caller that reports the range. */
export function coveredFrames(snapshot: Snapshot): number {
  return Number(sequenceFrames(snapshot));
}
