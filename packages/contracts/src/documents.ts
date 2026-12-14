import { z } from "zod";
import { NameSchema } from "./project.js";

const item = z.int().positive();
const items = z.array(item).min(1).max(4096);
const interchange = z.enum(["edl", "xml", "fcpxml", "otio", "aaf", "omf"]);
const caption = z.enum(["srt", "vtt", "ttml", "dfxp", "scc", "mcc", "stl"]);

// Only single-file deliveries. FilmCraft never receives a client-supplied
// destination, an instruction to copy source media, or a font to embed.
export const DocumentCommandSchema = z.discriminatedUnion("id", [
  z.strictObject({ id: z.literal("file.exportInterchange"), params: z.strictObject({
    format: interchange.default("xml"), sequence: item.optional(),
  }) }),
  z.strictObject({
    id: z.literal(["file.exportEdl", "file.exportFcp7Xml", "file.exportFcpxml", "file.exportOtio", "markers.exportCsv"]),
    params: z.strictObject({}),
  }),
  z.strictObject({
    id: z.literal(["file.exportAaf", "file.exportOmf"]),
    params: z.strictObject({ sequence: item.optional() }),
  }),
  z.strictObject({
    id: z.literal(["file.exportAle", "file.exportSelectionProject"]), params: z.strictObject({ items }),
  }),
  z.strictObject({ id: z.literal("captions.export"), params: z.strictObject({
    format: caption.default("srt"), track: z.union([item, z.string().regex(/^C[1-9]\d{0,5}$/)]).default("C1"),
    dropFrame: z.boolean().default(true),
  }) }),
  z.strictObject({ id: z.literal("lut.export"), params: z.strictObject({
    lut: z.string().regex(/^(?:builtin|lib):[A-Za-z0-9_.-]{1,128}$/), format: z.enum(["cube", "3dl"]).default("cube"),
  }) }),
  z.strictObject({ id: z.literal("lumetri.exportCube"), params: z.strictObject({
    clip: item, size: z.literal([17, 33, 65]).default(33),
  }) }),
  z.strictObject({
    id: z.literal(["graphics.template.export", "file.exportGraphicsTemplate"]),
    params: z.strictObject({ clip: item, name: NameSchema, category: NameSchema.optional(), description: NameSchema.optional() }),
  }),
]);
export type DocumentCommand = z.infer<typeof DocumentCommandSchema>;

export const documentTypes = {
  edl: "application/x-cmx3600", xml: "application/xml", fcpxml: "application/x-fcpxml",
  otio: "application/vnd.opentimelineio+json", aaf: "application/x-aaf", omf: "application/x-omf",
  ale: "application/x-avid-ale", fcproj: "application/x-filmcraft-project",
  csv: "text/csv", srt: "application/x-subrip", vtt: "text/vtt", ttml: "application/ttml+xml",
  dfxp: "application/ttaf+xml", scc: "application/x-scc", mcc: "application/x-mcc", stl: "application/x-ebu-stl",
  cube: "application/x-cube", "3dl": "application/x-3dl", fcgt: "application/x-filmcraft-template",
} as const;

export type DocumentFormat = keyof typeof documentTypes;
export const DocumentReportSchema = z.strictObject({
  format: z.enum(Object.keys(documentTypes) as [DocumentFormat, ...DocumentFormat[]]),
  warnings: z.array(z.string().max(512)).max(50), records: z.int().positive().optional(),
});

const suffix = {
  "file.exportEdl": "edl", "file.exportFcp7Xml": "xml", "file.exportFcpxml": "fcpxml", "file.exportOtio": "otio",
  "file.exportAaf": "aaf", "file.exportOmf": "omf", "file.exportAle": "ale", "file.exportSelectionProject": "fcproj",
  "markers.exportCsv": "csv", "lumetri.exportCube": "cube", "graphics.template.export": "fcgt", "file.exportGraphicsTemplate": "fcgt",
} as const;

export function documentFormat(command: DocumentCommand): DocumentFormat {
  switch (command.id) {
    case "file.exportInterchange":
    case "captions.export":
    case "lut.export": return command.params.format;
    default: return suffix[command.id];
  }
}

export function linkedDocument(format: DocumentFormat) {
  return format === "ale" || format === "fcproj" || interchange.safeParse(format).success;
}

export function documentSubject(command: DocumentCommand) {
  const format = documentFormat(command);
  const params = command.params;
  let detail: string;
  if ("track" in params) detail = "字幕轨 " + params.track + (params.dropFrame ? " · 丢帧时间码（适用时）" : " · 非丢帧时间码");
  else if ("items" in params) {
    const sample = params.items.slice(0, 8).join("、");
    detail = "素材箱项目 " + sample + (params.items.length > 8 ? " 等 " + params.items.length + " 项" : "");
  } else if ("lut" in params) detail = "查找表 " + params.lut;
  else if ("size" in params) detail = "片段 " + params.clip + " · " + params.size + "³";
  else if ("name" in params) detail = "图形 " + params.name + " · 片段 " + params.clip;
  else if ("sequence" in params && params.sequence !== undefined) detail = "序列 " + params.sequence;
  else detail = format === "csv" ? "当前序列标记" : "当前序列";
  return [format.toUpperCase(), detail, linkedDocument(format) ? "仅引用 · 不含素材" : ""].filter(Boolean).join(" · ");
}
