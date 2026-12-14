import { XMLValidator } from "fast-xml-parser";
import { z } from "zod";
import { editorFailure, type DocumentFormat } from "@ave/contracts";
import { parseDocument } from "./document.js";

function invalid(): never {
  return editorFailure("QA_FAILED", "导出文件格式、条数或媒体引用检查失败");
}

function checkLut(source: string, cube: boolean) {
  let size = 0, entries = 0;
  for (const row of source.split(/\r?\n/)) {
    const line = row.trim();
    if (!line || line.startsWith("#") || /^(?:TITLE|DOMAIN_MIN|DOMAIN_MAX)\s/.test(line)) continue;
    if (!size) {
      if (cube) size = Number(/^LUT_3D_SIZE\s+(\d+)$/.exec(line)?.[1]);
      else if (/^\d+(?:\s+\d+)+$/.test(line)) size = line.split(/\s+/).length;
      if (!(size >= 2 && size <= 65)) invalid();
      continue;
    }
    const values = line.split(/\s+/);
    if (values.length !== 3 || !values.every(n => Number.isFinite(Number(n)))) invalid();
    entries++;
  }
  if (!size || entries !== size ** 3) invalid();
  return entries;
}

// Metadata deliveries do not have an audio/video decode report. Verify each
// container separately. SRT and WebVTT go through the FFmpeg cue check.
export function checkDocument(bytes: Buffer, format: Exclude<DocumentFormat, "srt" | "vtt">, count?: number) {
  if (format === "aaf") {
    if (bytes.length < 512 || !bytes.subarray(0, 8).equals(Buffer.from("d0cf11e0a1b11ae1", "hex"))) invalid();
    const sector = 2 ** bytes.readUInt16LE(30);
    if (![512, 4096].includes(sector) || bytes.length % sector || !bytes.includes(Buffer.from("Root Entry", "utf16le"))) invalid();
    return;
  }
  if (format === "omf") {
    const label = bytes.subarray(-24);
    if (!bytes.includes("OMFI:OOBJ:ObjClass") || !label.subarray(0, 8).equals(Buffer.from("a4434da5486472d7", "hex")) ||
      label.readUInt32BE(16) + label.readUInt32BE(20) !== bytes.length - 24) invalid();
    return;
  }
  if (format === "stl") {
    if (!count || bytes.length < 1152 || bytes.length % 128 || !/^\d{3}STL/.test(bytes.subarray(0, 6).toString())) invalid();
    return count;
  }
  if (format === "fcproj") {
    const { project } = parseDocument(bytes);
    for (const entry of Object.values(project.items)) {
      const file = entry.kind.Media?.media.File;
      if (file && !/^\.\.\/media\/[^/\\]+$/.test(file.path.replaceAll("\\", "/"))) invalid();
    }
    if (Object.keys(project.saved_media_paths ?? {}).length || !Object.keys(project.items).length) invalid();
    return Object.keys(project.items).length;
  }

  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  switch (format) {
    case "cube": case "3dl":
      return checkLut(text, format === "cube");
    case "fcgt":
      z.object({ format: z.literal("filmcraft.graphicsTemplate"), version: z.literal(1), name: z.string().min(1) }).parse(JSON.parse(text));
      return;
    case "otio":
      z.object({ OTIO_SCHEMA: z.literal("Timeline.1"), tracks: z.object({ children: z.array(z.unknown()) }) }).parse(JSON.parse(text));
      return;
    case "xml": case "fcpxml": case "ttml": case "dfxp": {
      const timeline = format === "xml" || format === "fcpxml";
      const root = timeline ? (format === "xml" ? "xmeml" : "fcpxml") : "tt";
      if (/<!ENTITY/i.test(text) || !text.trimEnd().endsWith("</" + root + ">") || XMLValidator.validate(text) !== true) invalid();
      if (timeline && !/<sequence[\s>]/.test(text)) invalid();
      if (!timeline && (!count || [...text.matchAll(/<p\s/g)].length !== count)) invalid();
      return count;
    }
    case "edl":
      if (!text.startsWith("TITLE:") || !/^FCM: /m.test(text) || !/^\d{3,}\s+.+\d\d:\d\d:\d\d[:;]\d\d/m.test(text)) invalid();
      return;
    case "ale":
      if (!count || !text.startsWith("Heading") || !/^Column\r?\nName\t/m.test(text) || !/^Data\r?\n./m.test(text)) invalid();
      return count;
    case "csv":
      if (!count || !text.startsWith("Sequence,Marker ID,Name,") || !/\n".+/.test(text)) invalid();
      return count;
    case "scc": case "mcc":
      if (!count || !text.startsWith(format === "scc" ? "Scenarist_SCC V" : "File Format=MacCaption_MCC V") ||
          !/^\d\d:\d\d:\d\d[:;]\d\d\t\S/m.test(text)) invalid();
      return count;
  }
}
