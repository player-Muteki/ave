import { DocumentCommandSchema, ExportOptionsSchema, type ExportOptions } from "@ave/contracts";

export const interchangeFormats = ["edl", "xml", "fcpxml", "otio", "aaf", "omf"];
export const subtitleFormats = ["srt", "vtt", "ttml", "dfxp", "stl", "scc", "mcc"];

export function documentOptions(data: FormData) {
  const format = String(data.get("format"));
  if (format === "csv") return DocumentCommandSchema.parse({ id: "markers.exportCsv", params: {} });
  if (interchangeFormats.includes(format))
    return DocumentCommandSchema.parse({ id: "file.exportInterchange", params: { format } });
  if (subtitleFormats.includes(format)) {
    const track = "C" + String(data.get("track") ?? "1");
    const result = DocumentCommandSchema.safeParse({ id: "captions.export", params: { format, track } });
    if (!result.success) throw new Error("请填写字幕轨编号，从 1 开始");
    return result.data;
  }
}

export function exportOptions(data: FormData, frames: number): ExportOptions {
  const options: ExportOptions = { format: data.get("format") as ExportOptions["format"] };
  if (options.format === "png") {
    const frame = Number(data.get("frame"));
    if (!data.get("frame") || !Number.isSafeInteger(frame) || frame < 0 || frame >= frames)
      throw new Error("请选择当前序列中的有效帧号。");
    return ExportOptionsSchema.parse({ ...options, frame, depth: Number(data.get("depth")) });
  }
  if (data.get("lufs")) options.loudnessLufs = Number(data.get("lufs"));
  if (data.get("quality")) options.quality = Number(data.get("quality"));
  if (data.has("burnCaptions")) options.burnCaptions = data.get("burnCaptions") === "yes";
  const sidecar = data.get("captionSidecar");
  if (sidecar === "srt" || sidecar === "vtt") options.captionSidecar = sidecar;

  const first = Number(data.get("first") || 0);
  const last = Number(data.get("last") || frames - 1);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 0 || last >= frames || first > last)
    throw new Error("请核对起始帧和结束帧，两者都须在当前序列内，起始帧不能晚于结束帧。");
  if (first || last !== frames - 1) options.range = { start: first, end: last + 1 };
  const result = ExportOptionsSchema.safeParse(options);
  if (!result.success) throw new Error("请核对导出格式、画质、响度和字幕选项。");
  return result.data;
}
