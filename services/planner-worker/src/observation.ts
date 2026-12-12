import { createHash } from "node:crypto";
import {
  editorFailure,
  RationalSchema,
  TimeRangeSchema,
  VIDEO_OBSERVATION_MAX_FRAMES,
} from "@ave/contracts";
import { z } from "zod";
import type { VideoToolCall } from "./ipc.js";

// Only these source-frame fields may be copied into a durable delivery event.
// The complete bounded manifest (including paging information) goes to the model.
const receiptSchema = z.object({
  assetId: z.string().max(128),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  streamUid: z.string().max(128),
  sourcePresentationIndexHash: z.string().regex(/^[a-f0-9]{64}$/),
  previewSha256: z.string().regex(/^[a-f0-9]{64}$/),
  mode: z.enum(["overview", "inspect"]),
  sourceRange: TimeRangeSchema,
  timeBase: RationalSchema,
  columns: z.number().int().positive(),
  rows: z.number().int().positive(),
  labelsPrinted: z.boolean().optional(),
  frames: z.array(z.object({
    frame: z.number().int().nonnegative(),
    tile: z.number().int().positive(),
    pts: z.string().regex(/^-?\d+$/),
    sourceTime: RationalSchema,
  })).min(1).max(VIDEO_OBSERVATION_MAX_FRAMES),
});
export type ObservationReceipt = z.infer<typeof receiptSchema>;
const MAX_SHEET_BYTES = 1024 * 1024;
export const MAX_OBSERVATION_BYTES_PER_TURN = 2 * MAX_SHEET_BYTES;

const sheetSchema = z.object({
  manifest: receiptSchema,
  image: z.object({
    mediaType: z.literal("image/jpeg"),
    data: z.string().min(4).max(4 * Math.ceil(MAX_SHEET_BYTES / 3)),
  }).strict(),
}).strict();

export function readObservationSheet(
  call: Extract<VideoToolCall, { tool: "get_contact_sheet" }>,
  output: unknown,
  byteBudget: number,
  manifestBudget: number,
) {
  if (!output || typeof output !== "object" || !("image" in output)) return;
  const sheet = sheetSchema.safeParse(output);
  if (!sheet.success || !("manifest" in output) || !call.args.observation)
    editorFailure("SCHEMA_UNSUPPORTED", "Unexpected video observation result");
  const { manifest, image } = sheet.data;
  if (manifest.assetId !== call.args.assetId || manifest.contentHash !== call.args.contentHash ||
      manifest.streamUid !== call.args.observation.streamUid || manifest.mode !== call.args.observation.mode) {
    editorFailure("ARTIFACT_HASH_MISMATCH", "Video observation did not match the requested source");
  }
  const bytes = Buffer.from(image.data, "base64");
  if (bytes.byteLength > Math.min(MAX_SHEET_BYTES, byteBudget))
    editorFailure("RESOURCE_EXHAUSTED", "Observation image budget exceeded; request fewer frames in a separate turn");
  if (bytes.toString("base64") !== image.data || bytes[0] !== 0xff || bytes[1] !== 0xd8 ||
      bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9)
    editorFailure("SCHEMA_UNSUPPORTED", "Invalid observation JPEG");
  if (createHash("sha256").update(bytes).digest("hex") !== manifest.previewSha256)
    editorFailure("ARTIFACT_HASH_MISMATCH", "Observation image did not match its manifest");
  const content = JSON.stringify(output.manifest);
  if (content.length > manifestBudget)
    editorFailure("RESOURCE_EXHAUSTED", "Observation manifest exceeds the context budget");
  return { content, receipt: manifest, image, byteLength: bytes.byteLength };
}
