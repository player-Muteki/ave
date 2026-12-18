import { lstat, rm, link, readFile } from "node:fs/promises";
import type { Staging } from "./staging.js";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  BatchSchema, CreateProjectSchema, DescriptorSchema, TimelineSchema, editorFailure, ticksPerSecond, type Cursor,
  type Asset, type CreateProject, type Descriptor, type FilmCommand, type Revision, type Timeline,
} from "@ave/contracts";
import { annotations, timelineChanges } from "./diff.js";
import { assetItems, bindAssets, editDetails, parseDocument, renderHash } from "./document.js";
import { authorizeBatch, describeCommand } from "./command-policy.js";
import { ensureDirectory, sealFile, sha256File, sha256Json, syncDirectory, type ContentAddressedStore } from "@ave/cas";
import { runFilmCraft } from "./process.js";
import { guardMemory, renderMemory } from "./resource-budget.js";
import { verifyMedia } from "./media.js";
import { checkSubtitles, stageSubtitles } from "./subtitles.js";

const clip = z.looseObject({
  clip: z.int(), item: z.int(), name: z.string(),
  startFrame: z.int(), endFrame: z.int(), enabled: z.boolean(),
  sourceIn: z.int(), sourceOut: z.int(), speed: z.number(), reverse: z.boolean(),
  effects: z.array(z.looseObject({
    effect: z.string(), enabled: z.boolean(), params: z.looseObject({
      speed: z.looseObject({ keyframes: z.int() }).optional(),
    }),
  })),
});
const tracks = z.array(z.object({
  id: z.int(), name: z.string(), locked: z.boolean(), muted: z.boolean(), items: z.array(clip),
}));
const sequence = z.object({
  id: z.int(), settings: z.object({
    width: z.int(), height: z.int(), frame_rate: z.object({ num: z.int(), den: z.int() }),
  }),
  durationFrames: z.int(), video: tracks, audio: tracks,
  selection: z.array(z.int().positive()), playhead: z.number().nullable(),
});

function timeline(s: z.infer<typeof sequence>, detail: ReturnType<typeof editDetails>): Timeline {
  return TimelineSchema.parse({
    sequence: s.id, width: s.settings.width, height: s.settings.height,
    fps: s.settings.frame_rate, frames: s.durationFrames,
    tracks: (["video", "audio"] as const).flatMap(kind => s[kind].map(track => ({
      kind, id: track.id, name: track.name, locked: track.locked, muted: track.muted,
      ...detail.tracks.get(track.id),
      clips: track.items.map(item => ({
        id: item.clip, item: item.item, name: item.name, start: item.startFrame,
        end: item.endFrame, enabled: item.enabled, signature: sha256Json([item, detail.clips.get(item.clip)]),
        ...(detail.parent(item.item) ? { sourceItem: detail.parent(item.item) } : {}),
        sourceIn: item.sourceIn, sourceOut: item.sourceOut, speed: item.speed, reverse: item.reverse,
        variable: item.effects.some(fx => fx.enabled && fx.effect === "time_remap" && fx.params.speed?.keyframes),
      })),
    }))),
  });
}

function position(cursor: Cursor): FilmCommand[] {
  const commands: FilmCommand[] = [{ id: "playhead.set", params: { frame: cursor.frame } }];
  if (cursor.selection.length) commands.push({ id: "timeline.select", params: {
    clips: cursor.selection, add: false, linked: false, toggle: false,
  } });
  return commands;
}

export function repliesFor(batch: FilmCommand[], output: Buffer): { id: string; result: unknown }[] {
  const replies = output.toString().trim().split("\n").map(line => JSON.parse(line));
  if (replies.length !== batch.length || replies.some((reply, i) =>
    reply.ok !== true || reply.id !== batch[i].id || reply.result?.errors?.length)) {
    editorFailure("WORKER_FAILED", "FilmCraft 未完成整组命令");
  }
  return replies.map(({ id, result }) => ({ id, result }));
}

function publicValue(key: string, value: unknown) {
  if (typeof value !== "string") return value;
  if (/(?:path|file|dir|folder|url|destination)$/i.test(key) ||
      /^(?:[\\/]|[a-z]:[\\/]|file:)/i.test(value)) return "[本机路径已隐藏]";
  return value;
}

export class FilmCraft {
  private catalog?: Descriptor[];

  constructor(readonly root: string, private readonly cas: ContentAddressedStore, readonly staging: Staging) {}

  async commands() {
    if (!this.catalog) {
      const cwd = await this.staging.create("catalog");
      try {
        const raw = await runFilmCraft(["--compact", "commands", "--json"], { cwd });
        const list = z.array(DescriptorSchema.omit({ policy: true })).parse(JSON.parse(raw.toString()));
        this.catalog = list.map(describeCommand);
      } finally { await this.staging.release(cwd); }
    }
    return this.catalog;
  }

  async inspect(project: string, parent: Revision, cursor: Cursor, commands: FilmCommand[], signal?: AbortSignal) {
    const input = BatchSchema.parse(commands);
    authorizeBatch(input, await this.commands(), true);
    const dir = await this.staging.create("inspect");
    try {
      const prefix = position(cursor);
      const batch = [...prefix, ...input];
      const raw = await runFilmCraft([
        "--compact", "--data-dir", dir, "--project", await this.verified(project, parent), "run", "-",
      ], { signal, cwd: dir, inputs: [this.mediaRoot(project)], input: batch.map(c => JSON.stringify(c)).join("\n") + "\n" });
      const results = repliesFor(batch, raw).slice(prefix.length);
      return JSON.parse(JSON.stringify(results, publicValue)) as typeof results;
    } finally {
      await this.staging.release(dir);
    }
  }

  async edit(project: string, parent: Revision, cursor: Cursor, commands: FilmCommand[], label: string) {
    const input = BatchSchema.parse(commands);
    authorizeBatch(input, await this.commands());
    return this.stage(project, parent, label, [...position(cursor), ...input]);
  }

  path(project: string, revision: string) {
    return join(this.root, "projects", project, "versions", revision, "project.fcproj");
  }

  async create(project: string, request: CreateProject): Promise<Revision> {
    const input = CreateProjectSchema.parse(request);
    return this.stage(project, null, "新建工程", [
      { id: "file.newProject", params: { name: input.name } },
      { id: "file.newSequence", params: input },
    ]);
  }

  async verified(project: string, revision: Revision) {
    const file = this.path(project, revision.id);
    const info = await lstat(file).catch(() => null);
    if (!info?.isFile() || (info.mode & 0o222) || await sha256File(file) !== revision.hash)
      editorFailure("ARTIFACT_HASH_MISMATCH", "工程文件已丢失或被外部修改");
    for (const asset of revision.assets) {
      if (!await verifyMedia(this.cas, asset, this.assetPath(project, asset)))
        editorFailure("ARTIFACT_HASH_MISMATCH", "工程素材已丢失、被修改或指向其他文件");
    }
    return file;
  }

  async captureFrame(project: string, revision: Revision, dir: string, frame: number, depth: 8 | 16, signal: AbortSignal) {
    const { frames, width, height, fps } = revision.timeline;
    if (!Number.isSafeInteger(frame) || frame < 0 || frame >= frames)
      editorFailure("INVALID_ARGUMENT", "帧编号不在当前序列内");
    // FilmCraft snaps down to the start of the requested frame. Ceil the
    // request to a whole tick, preserving integer precision even on long cuts.
    const num = BigInt(frame) * BigInt(ticksPerSecond) * BigInt(fps.den);
    const den = BigInt(fps.num);
    const time = (num + den - 1n) / den;
    const path = join(dir, "frame.png");
    const params = '{"format":"png","target":"program","path":' + JSON.stringify(path) +
      ',"depth":' + depth + ',"time":' + time + '}';
    const result = await runFilmCraft([
      "--compact", "--project", await this.verified(project, revision), "--data-dir", dir,
      "exec", "file.exportFrame", params,
    ], { signal, cwd: dir, inputs: [this.mediaRoot(project)] });
    const status = z.object({
      path: z.literal(path), target: z.literal("program"), width: z.literal(width), height: z.literal(height),
      depth: z.literal(depth), time: z.literal(Number(num / den)), offlineMedia: z.array(z.unknown()).max(0).optional(),
    }).safeParse(JSON.parse(result.toString()));
    if (!status.success) editorFailure("QA_FAILED", "素材离线或导出的帧与工程不符");
    return path;
  }

  async frame(project: string, revision: Revision, frame: number, signal?: AbortSignal) {
    const tmp = await this.staging.create("frame");
    try {
      const bytes = renderMemory(revision, { kind: "frame", frame });
      return await guardMemory(bytes, signal ?? new AbortController().signal, async child => {
        const out = await this.captureFrame(project, revision, tmp, frame, 8, child);
        return readFile(out, { signal: child });
      });
    } finally {
      await this.staging.release(tmp);
    }
  }

  mediaRoot(project: string) { return join(this.root, "projects", project, "media"); }

  assetPath(project: string, asset: Pick<Asset, "id" | "name" | "editSource">) {
    const name = asset.editSource ? asset.name.replace(/\.[^.]+$/, "") + ".png" : asset.name;
    return join(this.mediaRoot(project), asset.id, name);
  }

  // Retain source IDs for existing chat links and annotations when rebuilding a composition.
  async reuse(project: string, parent: Revision, source: Asset) {
    const path = this.assetPath(project, source);
    if (!await verifyMedia(this.cas, source, path))
      editorFailure("ARTIFACT_HASH_MISMATCH", "原片校验失败");
    const { item, aliases, ...asset } = source;
    return this.stage(project, parent, "导入 " + asset.name, [], { asset, place: false, path });
  }

  async add(project: string, parent: Revision, asset: Omit<Asset, "item">, place: boolean) {
    const path = this.assetPath(project, asset);
    const dir = join(path, "..");
    await ensureDirectory(dir);
    try {
      await link(this.cas.pathFor(asset.editSource ?? asset.source), path);
      await syncDirectory(dir);
      if (!await verifyMedia(this.cas, asset, path))
        editorFailure("ARTIFACT_HASH_MISMATCH", "导入素材未通过完整性校验");
      return await this.stage(project, parent, "导入 " + asset.name, [], { asset, place, path });
    } catch (e) {
      await rm(dir, { recursive: true, force: true });
      throw e;
    }
  }

  async resume(project: string, parent: Revision, document: string, assets: Asset[]) {
    const commands = assets.flatMap(asset => assetItems(asset).map(item => ({
      id: "media.relink", params: {
        item, path: this.assetPath(project, asset), relinkOthers: false, force: true,
      },
    })));
    return this.stage(project, parent, "FilmCraft 精剪", commands, undefined, { document, assets });
  }

  private async stage(
    project: string, parent: Revision | null, label: string, commands: FilmCommand[],
    media?: { asset: Omit<Asset, "item">; path: string; place: boolean },
    editor?: { document: string; assets: Asset[] },
  ): Promise<Revision> {
    const id = randomUUID();
    const output = this.path(project, id);
    const dir = join(output, "..");
    await ensureDirectory(dir);
    try {
      const args = ["--compact", "--data-dir", join(dir, "settings")];
      const inputs = [this.mediaRoot(project)];
      if (editor) inputs.push(resolve(editor.document, "../../files"));
      const assets = [...(editor?.assets ?? parent?.assets ?? [])];
      if (parent) {
        let previous = await this.verified(project, parent);
        if (editor) previous = editor.document;
        if (media) {
          const imported = join(dir, "import.fcproj");
          const raw = await runFilmCraft([
            ...args, "--project", previous, "--save-as", imported, "exec", "file.import",
            JSON.stringify({ paths: [media.path] }),
          ], { cwd: dir, inputs });
          const result = z.object({ items: z.array(z.int()), errors: z.array(z.unknown()) }).parse(JSON.parse(raw.toString()));
          if (result.errors.length || result.items.length !== 1) editorFailure("WORKER_FAILED", "FilmCraft 素材导入失败");
          const [item] = result.items;
          assets.push({ ...media.asset, item });
          if (media.place) commands.push({ id: "timeline.place", params: {
            item, frame: parent.timeline.frames, matchSequence: parent.timeline.frames === 0 && media.asset.info.video,
            track: media.asset.info.video ? "V1" : "A1",
          } });
          previous = imported;
        }
        args.push("--project", previous);
      }
      args.push("--save-as", output, "run", "-");
      const batch = [...commands, { id: "captions.list" }, { id: "sequence.inspect" }];
      const subtitles = await stageSubtitles(dir, batch);
      const result = await runFilmCraft(args, {
        input: batch.map(command => JSON.stringify(command)).join("\n") + "\n", cwd: dir, inputs,
      });
      const replies = repliesFor(batch, result);
      checkSubtitles(replies);
      for (const file of subtitles) await rm(file);
      if (media) await rm(join(dir, "import.fcproj"), { force: true });
      await sealFile(output);
      await syncDirectory(dir);
      const snapshot = replies.at(-1)!.result;
      const inspected = sequence.parse(snapshot);
      const document = parseDocument(await readFile(output)).project;
      const byPath = new Map(assets.map(a => [this.assetPath(project, a), a]));
      const retained = bindAssets(document, assets, (path, fallback) => {
        const target = resolve(dir, path);
        if (fallback && resolve(dir, fallback) !== target) return;
        return byPath.get(target);
      });
      const current = timeline(inspected, editDetails(document, inspected.id));
      const elements = annotations(current, snapshot, replies.at(-2)!.result);
      const frame = Math.round((inspected.playhead ?? 0) / ticksPerSecond * current.fps.num / current.fps.den);
      const cursor = { frame: Math.min(current.frames, Math.max(0, frame)), selection: inspected.selection };
      return { id, assets: retained, parent: parent?.id ?? null, hash: await sha256File(output), createdAt: Date.now(),
        renderHash: renderHash(document, inspected.id), label, timeline: current, annotations: elements, cursor,
        changes: parent ? timelineChanges(parent, current, elements, label) : [] };
    } catch (error) {
      await rm(dir, { force: true, recursive: true });
      throw error;
    }
  }
}
