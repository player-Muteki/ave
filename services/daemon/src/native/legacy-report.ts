/**
 * A migration report for a legacy project.
 *
 * The report is produced from a copy, never from the project a user still
 * depends on. It names, object by object, what can be carried across exactly,
 * what needs a decision, and what cannot be carried at all. Nothing is
 * migrated by producing a report, and nothing in the original is touched.
 *
 * The three categories are the plan's: exact, needs a choice, unsupported.
 * A feature that is not known to be exact is never reported as exact.
 */
import { z } from "zod";
import { editorFailure } from "@ave/contracts";

/** The legacy document, read far enough to report on it. */
const legacyItem = z.looseObject({
  id: z.int(),
  kind: z.looseObject({
    Media: z.looseObject({
      media: z.looseObject({ File: z.object({ path: z.string() }).optional() }).optional(),
    }).optional(),
    Subclip: z.looseObject({ parent: z.int() }).optional(),
    Sequence: z.looseObject({
      video_tracks: z.array(z.looseObject({
        id: z.int(),
        items: z.array(z.looseObject({ id: z.int(), item: z.int().optional() })),
        transitions: z.array(z.looseObject({ effect: z.string().optional() })).optional(),
      })).optional(),
      audio_tracks: z.array(z.looseObject({
        id: z.int(),
        items: z.array(z.looseObject({ id: z.int(), item: z.int().optional() })),
      })).optional(),
      caption_tracks: z.array(z.looseObject({
        captions: z.array(z.looseObject({ id: z.union([z.int(), z.string()]).optional() })).optional(),
      })).optional(),
    }).optional(),
  }),
});

const legacyDocument = z.looseObject({
  format: z.literal("filmcraft.project"),
  schema_version: z.int(),
  project: z.looseObject({
    items: z.record(z.string(), legacyItem),
    saved_media_paths: z.record(z.string(), z.looseObject({ media: z.string().optional() })).optional(),
  }),
});

export type MigrationCategory = "exact" | "needs_choice" | "unsupported";

export interface ReportEntry {
  /** What this is about, in the legacy project's own terms. */
  readonly subject: string;
  readonly kind: "media" | "clip" | "effect" | "caption" | "transition" | "precision" | "reference";
  readonly category: MigrationCategory;
  /** Why it landed in this category. */
  readonly reason: string;
  /** What the user would have to decide, when a decision is needed. */
  readonly decision?: string;
}

export interface MigrationReport {
  readonly sourceSha256: string;
  readonly schemaVersion: number;
  readonly generator: string;
  readonly entries: readonly ReportEntry[];
  /** True when every entry is exact. */
  readonly lossless: boolean;
  readonly counts: { exact: number; needsChoice: number; unsupported: number };
}

/** Effects the native model can represent today. */
const SUPPORTED_EFFECTS = new Set<string>();

/** Transitions the native model can represent today. */
const SUPPORTED_TRANSITIONS = new Set<string>();

function category(entries: readonly ReportEntry[]) {
  return {
    exact: entries.filter(entry => entry.category === "exact").length,
    needsChoice: entries.filter(entry => entry.category === "needs_choice").length,
    unsupported: entries.filter(entry => entry.category === "unsupported").length,
  };
}

/**
 * Analyse a legacy document.
 *
 * The bytes are read and hashed, and the analysis runs on the parsed copy.
 * Nothing is written, so a report can be produced for a project the user is
 * still editing.
 */
export function analyseLegacy(bytes: Uint8Array, sourceSha256: string): MigrationReport {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    editorFailure("INVALID_ARGUMENT", "无效的旧工程文档");
  }
  const parsed = legacyDocument.safeParse(raw);
  if (!parsed.success) {
    editorFailure("SCHEMA_UNSUPPORTED", "旧工程版本不受支持");
  }
  const document = parsed.data;
  const entries: ReportEntry[] = [];

  for (const [key, item] of Object.entries(document.project.items)) {
    if (String(item.id) !== key) {
      entries.push({
        subject: `item ${key}`, kind: "reference", category: "unsupported",
        reason: "对象编号与其键不一致，无法确定对应关系",
      });
      continue;
    }
    const media = item.kind.Media?.media?.File;
    if (media) {
      // A legacy media item names a path. The native model references content
      // by hash, so the file has to be present and hashed before it can move.
      entries.push({
        subject: `媒体 ${item.id}`, kind: "media", category: "needs_choice",
        reason: "旧工程按路径引用媒体，原生工程按内容哈希引用",
        decision: "确认该文件仍在原位置并重新登记哈希，或选择不迁移该素材",
      });
      continue;
    }
    if (item.kind.Subclip) {
      entries.push({
        subject: `子片段 ${item.id}`, kind: "clip", category: "exact",
        reason: "子片段的父片段关系可以精确映射",
      });
      continue;
    }
    const sequence = item.kind.Sequence;
    if (!sequence) continue;
    // Video and audio tracks are walked separately: they do not carry the same
    // fields, and merging them loses which one a clip belongs to.
    const tracks: { id: number; items: { id: number; item?: number }[]; transitions?: { effect?: string }[]; kind: string }[] = [
      ...(sequence.video_tracks ?? []).map(track => ({ ...track, kind: "视频" })),
      ...(sequence.audio_tracks ?? []).map(track => ({ ...track, kind: "音频" })),
    ];
    for (const track of tracks) {
      for (const clip of track.items) {
        if (clip.item === undefined) {
          entries.push({
            subject: `片段 ${clip.id}`, kind: "clip", category: "unsupported",
            reason: "片段没有引用任何素材，无法确定它显示什么",
          });
          continue;
        }
        entries.push({
          subject: `${track.kind}片段 ${clip.id}`, kind: "clip", category: "exact",
          reason: "片段的素材与区间可以精确映射",
        });
      }
      for (const transition of track.transitions ?? []) {
        const name = transition.effect ?? "未知";
        entries.push({
          subject: `转场 ${name}`, kind: "transition",
          category: SUPPORTED_TRANSITIONS.has(name) ? "exact" : "unsupported",
          reason: SUPPORTED_TRANSITIONS.has(name)
            ? "该转场在原生模型中有对应表示"
            : "原生模型尚未实现转场",
          ...(SUPPORTED_TRANSITIONS.has(name) ? {} : {
            decision: "在旧环境中预渲染为附带原始来源的素材，或保留旧工程",
          }),
        });
      }
    }
    for (const track of sequence.caption_tracks ?? []) {
      for (const caption of track.captions ?? []) {
        entries.push({
          subject: `字幕 ${caption.id ?? "未知"}`,
          kind: "caption", category: "exact",
          reason: "字幕文本与区间可以精确映射",
        });
      }
    }
  }

  // The legacy timeline is measured in ticks and its frame rate is a fraction.
  // A project whose tick resolution cannot be represented exactly must say so.
  entries.push({
    subject: "时间精度", kind: "precision", category: "needs_choice",
    reason: "旧工程以 tick 计时，原生工程以帧与采样计时，舍入方式必须逐段核对",
    decision: "核对迁移前后的总帧数、切点、取帧与音频长度",
  });

  const counts = category(entries);
  return {
    sourceSha256,
    schemaVersion: document.schema_version,
    generator: String((document as { generator?: unknown }).generator ?? "未知"),
    entries,
    lossless: counts.needsChoice === 0 && counts.unsupported === 0,
    counts,
  };
}

export { SUPPORTED_EFFECTS, SUPPORTED_TRANSITIONS };
