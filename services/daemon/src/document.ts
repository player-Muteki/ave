import { z } from "zod";
import { editorFailure, type Asset } from "@ave/contracts";
import { sha256Json } from "@ave/cas";

// Read-only view of the pinned FilmCraft serializer. Only FilmCraft writes
// documents. It retains animation data that sequence.inspect summarizes.
export const maxDocument = 128 * 1024 * 1024;
const track = z.looseObject({
  id: z.int(), enabled: z.boolean(), solo: z.boolean(), transitions: z.array(z.unknown()),
  items: z.array(z.looseObject({ id: z.int(), item: z.int().optional() })),
});
const projectInput = z.looseObject({
  format: z.literal("filmcraft.project"), generator: z.literal("FilmCraft 0.21.1"), schema_version: z.literal(19),
  project: z.looseObject({
    items: z.record(z.string(), z.looseObject({
      id: z.int(), kind: z.looseObject({
        Media: z.looseObject({ media: z.looseObject({ File: z.object({ path: z.string() }).optional() }),
          proxy: z.null().optional() }).optional(),
        Subclip: z.looseObject({ parent: z.int() }).optional(),
        Sequence: z.looseObject({ video_tracks: z.array(track), audio_tracks: z.array(track),
          caption_tracks: z.array(z.looseObject({ captions: z.array(z.unknown()) })).optional(),
        }).optional(),
      }),
    })),
    settings: z.looseObject({
      ingest: z.looseObject({ enabled: z.literal(false), destination: z.null().optional() }),
      scratch: z.record(z.string(), z.null()),
    }),
    saved_media_paths: z.record(z.string(), z.strictObject({ media: z.string().optional(), proxy: z.null().optional() })).optional(),
  }),
});

export function parseDocument(bytes: Uint8Array) {
  if (!bytes.length || bytes.length > maxDocument) editorFailure("RESOURCE_EXHAUSTED", "工程文件过大");
  let raw: unknown;
  try { raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { editorFailure("INVALID_ARGUMENT", "无效的 FilmCraft 文档"); }
  const result = projectInput.safeParse(raw);
  if (!result.success) editorFailure("SCHEMA_UNSUPPORTED", "工程版本或文件设置不受支持");
  return { raw, project: result.data.project };
}
type Document = ReturnType<typeof parseDocument>["project"];
const refuse = () => editorFailure("PERMISSION_DENIED", "工程含有未经授权的文件引用，请从审片页导入素材");

export const assetItems = (asset: Asset) => [asset.item, ...(asset.aliases ?? [])];

/** A duplicated bin item shares its original media. Removing the original
 * should keep the remaining items reachable without mounting a second copy. */
export function bindAssets(project: Document, assets: Asset[],
  resolveAsset: (path: string, fallback?: string) => Asset | undefined): Asset[] {
  const { items, saved_media_paths: saved = {} } = project;
  const bound = new Map<string, number[]>();
  const prior = new Map(assets.flatMap(a => assetItems(a).map(id => [id, a.id] as const)));
  for (const [id, item] of Object.entries(items)) {
    if (String(item.id) !== id) return refuse();
    const file = item.kind.Media?.media.File;
    if (!file) continue;
    const asset = resolveAsset(file.path, saved[id]?.media);
    if (!asset || (prior.has(item.id) && prior.get(item.id) !== asset.id)) return refuse();
    const group = bound.get(asset.id) ?? [];
    group.push(item.id);
    bound.set(asset.id, group);
  }
  if (Object.keys(saved).some(key => !items[key]?.kind.Media?.media.File)) return refuse();
  return assets.flatMap(asset => {
    const ids = bound.get(asset.id);
    if (!ids?.length) return [];
    const { aliases: _, ...base } = asset;
    const item = ids.includes(asset.item) ? asset.item : ids[0];
    return [{ ...base, item, ...(ids.length > 1 ? { aliases: ids.filter(id => id !== item) } : {}) }];
  });
}

// Fingerprint the active edit and reachable source items, including nested
// sequences. Bin changes, markers and the editing cursor cannot fix a shot.
export function renderHash(project: Document, active: number) {
  const used = new Set([active]);
  const parts: unknown[] = [];
  const contents = (tracks: z.infer<typeof track>[]) => tracks
    .filter(t => t.items.length || t.transitions.length || t.solo)
    .map(({ name, locked, sync_lock, items, ...track }) => ({
      ...track,
      items: items.map(({ label, name, link, group, markers, ...clip }) => {
        if (clip.item !== undefined) used.add(clip.item);
        return clip;
      }),
    }));
  for (const id of used) {
    const kind = project.items[id]?.kind;
    if (!kind) continue;
    if (kind.Sequence) {
      const { video_tracks, audio_tracks, caption_tracks, markers, mark_in, mark_out, work_area, ...rest } = kind.Sequence;
      const captions = caption_tracks?.filter(t => t.captions.length).map(({ name, locked, sync_lock, ...t }) => t);
      parts.push([id, rest, contents(video_tracks), contents(audio_tracks), captions]);
    } else if (kind.Media) {
      const { markers, mark_in, mark_out, ...source } = kind.Media;
      parts.push([id, source]);
    } else {
      if (kind.Subclip) used.add(kind.Subclip.parent);
      parts.push([id, kind]);
    }
  }
  return sha256Json(parts);
}

export function editDetails(project: Document, active: number) {
  const sequence = project.items[active]?.kind.Sequence;
  if (!sequence) editorFailure("SCHEMA_UNSUPPORTED", "找不到当前 FilmCraft 序列");
  const tracks = new Map<number, { signature: string; enabled: boolean; solo: boolean }>();
  const clips = new Map<number, string>();
  for (const { items, transitions: _, ...t } of [...sequence.video_tracks, ...sequence.audio_tracks]) {
    tracks.set(t.id, { signature: sha256Json(t), enabled: t.enabled, solo: t.solo });
    for (const item of items) clips.set(item.id, sha256Json(item));
  }
  return { tracks, clips, parent: (item: number) => project.items[item]?.kind.Subclip?.parent };
}
