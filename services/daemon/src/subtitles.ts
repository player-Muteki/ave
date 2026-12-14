import { readFile, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { z } from "zod";
import { editorFailure, NameSchema, type BlobRef, type FilmCommand } from "@ave/contracts";
import type { ContentAddressedStore } from "@ave/cas";
import { binaries, run } from "./process.js";
import { mediaType } from "./media.js";

const limit = 8 * 1024 ** 2;
const input = z.strictObject({
  format: z.enum(["srt", "vtt"]), text: z.string().min(1).max(limit),
  name: NameSchema.optional(), language: z.string().trim().min(1).max(64).optional(),
});

export function subtitleFormat(name: string) {
  const format = extname(name).slice(1).toLowerCase();
  return format === "srt" || format === "vtt" ? format : undefined;
}

export async function subtitleCommand(cas: ContentAddressedStore, name: string, source: BlobRef,
  format: "srt" | "vtt"): Promise<FilmCommand> {
  if (Number(source.bytes) > limit) editorFailure("RESOURCE_EXHAUSTED", "字幕文件超过 8 MiB，请拆分后导入");
  const bytes = await cas.readBytes(source);
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { editorFailure("INVALID_ARGUMENT", "请以 UTF-8 编码保存字幕"); }
  return { id: "captions.import", params: { format, text, name: name.slice(0, -extname(name).length) } };
}

// Only the daemon supplies a path to FilmCraft. Replace commands on a
// private batch so the caller never sees paths and can safely retry.
export async function stageSubtitles(dir: string, batch: FilmCommand[]) {
  const files: string[] = [];
  for (const [index, command] of batch.entries()) {
    if (command.id !== "captions.import") continue;
    const parsed = input.safeParse(command.params);
    if (!parsed.success) editorFailure("INVALID_ARGUMENT", "字幕导入需要 format 和 UTF-8 字幕正文 text");
    const { format, text, name = "字幕", language } = parsed.data;
    const path = join(dir, "subtitles-" + index + "." + format);
    await writeFile(path, text, { flag: "wx", mode: 0o600 });
    files.push(path);
    batch[index] = { id: command.id, params: { path, name, language } };
  }
  return files;
}

export function checkSubtitles(replies: { id: string; result: unknown }[]) {
  for (const reply of replies) {
    if (reply.id !== "captions.import") continue;
    const data = z.object({ captions: z.int().positive(), warnings: z.array(z.unknown()).max(0) }).safeParse(reply.result);
    if (!data.success) editorFailure("INVALID_ARGUMENT", "字幕为空或存在解析警告，已保留原版本，请检查时间码及格式");
  }
}

function* timecodes(text: string) {
  const ms = (h: string, m: string, s: string, n: string) =>
    ((Number(h) * 60 + Number(m)) * 60 + Number(s)) * 1000 + Number(n);
  for (const [, h, m, s, n, h2, m2, s2, n2] of text.matchAll(
    /^(\d+):([0-5]\d):([0-5]\d)[,.](\d{3}) --> (\d+):([0-5]\d):([0-5]\d)[,.](\d{3})/gm,
  )) yield { start: ms(h, m, s, n), end: ms(h2, m2, s2, n2) };
}

export async function validateSidecar(cas: ContentAddressedStore, master: string, format: "srt" | "vtt",
  duration: number, signal: AbortSignal) {
  const path = master.slice(0, -extname(master).length) + "." + format;
  try {
    if ((await stat(path)).size > limit) editorFailure("RESOURCE_EXHAUSTED", "导出字幕超过 8 MiB");
    const source = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(path));
    const normalized = await run(binaries.ffmpeg, [
      "-nostdin", "-v", "error", "-xerror", "-err_detect", "explode", "-copyts",
      "-protocol_whitelist", "file,pipe", "-format_whitelist", "srt,webvtt",
      "-f", format === "srt" ? "srt" : "webvtt", "-i", path, "-map", "0:s:0", "-c:s", "srt", "-f", "srt", "pipe:1",
    ], { signal, limit });
    // Demuxers can silently skip broken cues. Require the same ordered
    // timecodes after an independent decode, including the first offset.
    const decoded = timecodes(normalized.toString("utf8"));
    let cues = 0, previous = 0;
    for (const { start, end } of timecodes(source)) {
      const other = decoded.next().value;
      if (!other || start < previous || end <= start || end > duration * 1000 + 1 || start !== other.start || end !== other.end)
        editorFailure("QA_FAILED", "字幕时间码复查失败");
      previous = start;
      cues++;
    }
    if (!cues || !decoded.next().done) editorFailure("QA_FAILED", "所选区间没有可交付的字幕或条数不一致");
    return { format, cues, blob: await cas.importFile(path, mediaType(path)) };
  } catch (error) {
    if (signal.aborted || (error instanceof Error && "code" in error && ["QA_FAILED", "RESOURCE_EXHAUSTED"].includes(String(error.code)))) throw error;
    editorFailure("QA_FAILED", "无法独立解码导出字幕，已阻止交付");
  }
}
