import { link, lstat, mkdir, readFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
  documentFormat, documentTypes, editorFailure, EditorError, linkedDocument, MediaNameSchema,
  type DocumentCommand, type FilmCommand, type JobResult, type Revision,
} from "@ave/contracts";
import type { ContentAddressedStore } from "@ave/cas";
import { assetItems } from "./document.js";
import { repliesFor, type FilmCraft } from "./filmcraft.js";
import { seconds } from "./media.js";
import { runFilmCraft } from "./process.js";
import { validateSidecar } from "./subtitles.js";
import { checkDocument } from "./validate-document.js";

const resultSchema = z.object({
  path: z.string(), bytes: z.int().positive().optional(),
  markers: z.int().nonnegative().optional(), captions: z.int().nonnegative().optional(), clips: z.int().nonnegative().optional(),
  mediaFiles: z.array(z.unknown()).max(0).optional(),
  report: z.array(z.string()).optional(), warnings: z.array(z.string()).optional(), leftOut: z.array(z.string()).optional(),
});

function privatePaths(root: string) {
  return [...new Set([root, root.replaceAll("\\", "/"), pathToFileURL(root).href.slice(7)])]
    .flatMap(value => [Buffer.from(value), Buffer.from(value, "utf16le")]);
}

// Give the engine readable links outside its writable directory. Relinking
// and exporting run in one unsaved CLI session, leaving the revision intact.
async function relativeLinks(film: FilmCraft, project: string, revision: Revision, dir: string, signal: AbortSignal, notes: string[]) {
  const commands: FilmCommand[] = [];
  const used = new Set<string>();
  for (const asset of revision.assets) {
    signal.throwIfAborted();
    const source = film.assetPath(project, asset);
    const name = MediaNameSchema.parse(basename(source));
    let file = name;
    const key = (value: string) => value.normalize("NFC").toLowerCase();
    if (used.has(key(name)) || /[#%]/.test(name)) {
      file = asset.id + extname(name);
      while (used.has(key(file))) file = "_" + file;
      notes.push("重连素材 " + name + " → " + file);
    }
    used.add(key(file));
    await link(source, join(dir, file));
    for (const item of assetItems(asset)) commands.push({
      id: "media.relink", params: { item, path: "../media/" + file, relinkOthers: false, force: true },
    });
  }
  return commands;
}

export async function deliverDocument(film: FilmCraft, cas: ContentAddressedStore, project: string,
  revision: Revision, command: DocumentCommand, signal: AbortSignal, step: (value: string) => void): Promise<JobResult> {
  const format = documentFormat(command);
  const folder = await film.staging.create("document");
  try {
    const cwd = join(folder, "edits"), media = join(folder, "media");
    await mkdir(cwd, { mode: 0o700 });
    await mkdir(media, { mode: 0o700 });
    const source = await film.verified(project, revision);
    const path = join(cwd, "sequence." + format);
    const notes: string[] = [];
    const commands = linkedDocument(format) ? await relativeLinks(film, project, revision, media, signal, notes) : [];
    // The interchange engine emits linked AAF/OMF. Their mixdown dialogs
    // can also produce additional unapproved media, so do not use those.
    if (command.id === "file.exportAaf" || command.id === "file.exportOmf")
      commands.push({ id: "file.exportInterchange", params: { format, sequence: command.params.sequence, path } });
    else commands.push({ id: command.id, params: { ...command.params, path } });
    step("FilmCraft 导出 " + format.toUpperCase());
    const output = await runFilmCraft([
      "--compact", "--project", source, "--data-dir", join(cwd, "settings"), "run", "-",
    ], { cwd, inputs: [film.mediaRoot(project), media], signal, input: commands.map(c => JSON.stringify(c)).join("\n") + "\n" });
    const result = resultSchema.parse(repliesFor(commands, output).at(-1)!.result);
    step("检查文件结构与媒体引用");
    const stat = await lstat(path);
    if (result.path !== path || !stat.isFile() || !stat.size || stat.nlink !== 1 ||
        (result.bytes !== undefined && result.bytes !== stat.size))
      editorFailure("QA_FAILED", "导出结果与文件不一致");
    if (stat.size > 32 * 1024 ** 2) editorFailure("RESOURCE_EXHAUSTED", "导出文档超过 32 MiB，请分段交付");
    const bytes = await readFile(path, { signal });
    const paths = privatePaths(film.root);
    if (paths.some(value => bytes.includes(value))) editorFailure("QA_FAILED", "导出文件含有本机工作站路径，已阻止交付");
    notes.push(...(result.report ?? []), ...(result.warnings ?? []));
    if (result.leftOut?.length) notes.push("查找表无法保存的效果 " + result.leftOut.join("、"));
    const warnings = notes.slice(0, 50).map(note => paths.some(p => Buffer.from(note).includes(p))
      ? "FilmCraft 报告了涉及本机路径的转换限制" : note.slice(0, 512));
    if (notes.length > 50) warnings[49] = "另有 " + (notes.length - 49) + " 条转换提示，请检查接收端工程";
    if (format === "srt" || format === "vtt") {
      const { frames, fps } = revision.timeline;
      const checked = await validateSidecar(cas, path, format, seconds(frames, fps), signal);
      if (checked.cues !== result.captions) editorFailure("QA_FAILED", "导出的字幕条数不一致");
      return { blob: checked.blob, document: { format, warnings, records: checked.cues } };
    }
    const records = checkDocument(bytes, format, result.captions ?? result.markers ?? result.clips);
    return { blob: await cas.importFile(path, documentTypes[format]), document: { format, warnings, records } };
  } catch (error) {
    if (signal.aborted || error instanceof EditorError) throw error;
    editorFailure("QA_FAILED", "文件未通过交付检查");
  } finally {
    await film.staging.release(folder);
  }
}
