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
 *
 * "Exact" means the native project shows the same frames the legacy one did.
 * So every field that changes what is on screen or in the mix is read here: a
 * clip's position, source interval, retiming and reversal, every effect, mask
 * and keyframe on it, the track's own state, and the picture geometry. A field
 * is only treated as absent when it holds the value that changes nothing, so a
 * project that actually uses it is never mistaken for a plain one.
 */
import { z } from "zod";
import { editorFailure } from "@ave/contracts";
import { isFrameBoundary } from "./legacy-time.js";

/** A parameter: a value, and the keyframes that animate it. */
const legacyParam = z.looseObject({
  value: z.unknown().optional(),
  keyframes: z.array(z.unknown()).optional(),
});

const legacyEffect = z.looseObject({
  effect: z.string(),
  enabled: z.boolean().optional(),
  params: z.record(z.string(), legacyParam).optional(),
  masks: z.array(z.unknown()).optional(),
});

/** A clip as the legacy document stores it. */
const legacyClip = z.looseObject({
  id: z.int(),
  item: z.int().optional(),
  start: z.int().optional(),
  duration: z.int().optional(),
  source_in: z.int().optional(),
  speed: z.number().optional(),
  reverse: z.boolean().optional(),
  enabled: z.boolean().optional(),
  link: z.number().nullable().optional(),
  group: z.number().nullable().optional(),
  gain_db: z.number().nullable().optional(),
  frame_hold: z.number().nullable().optional(),
  scale_to_frame: z.boolean().nullable().optional(),
  effects: z.array(legacyEffect).optional(),
  markers: z.array(z.unknown()).nullable().optional(),
});

const legacyTrack = z.looseObject({
  id: z.int(),
  kind: z.string().optional(),
  name: z.string().optional(),
  locked: z.boolean().nullable().optional(),
  muted: z.boolean().nullable().optional(),
  solo: z.boolean().nullable().optional(),
  enabled: z.boolean().nullable().optional(),
  sync_lock: z.boolean().nullable().optional(),
  volume_db: z.number().nullable().optional(),
  pan: z.number().nullable().optional(),
  channels: z.string().nullable().optional(),
  effects: z.array(z.unknown()).nullable().optional(),
  mixer: z.unknown().optional(),
  items: z.array(legacyClip).optional(),
  transitions: z.array(z.looseObject({ effect: z.string().optional() })).optional(),
});

const legacyMediaInfo = z.looseObject({
  kind: z.string().optional(),
  duration: z.number().nullable().optional(),
  video: z.looseObject({
    width: z.int().optional(),
    height: z.int().optional(),
    par: z.array(z.number()).nullable().optional(),
  }).nullable().optional(),
  audio_streams: z.array(z.unknown()).nullable().optional(),
});

/** The legacy document, read far enough to report on it. */
const legacyItem = z.looseObject({
  id: z.int(),
  kind: z.looseObject({
    Media: z.looseObject({
      media: z.looseObject({
        File: z.object({ path: z.string() }).optional(),
        Generator: z.unknown().optional(),
      }).optional(),
      info: legacyMediaInfo.optional(),
      /**
       * How the footage is interpreted, overriding what the file says.
       *
       * The overrides that change what the engine renders are read here; the
       * ones that only change how a source is described are not.
       */
      interpret: z.looseObject({
        par: z.array(z.number()).nullable().optional(),
        frame_rate: z.looseObject({ num: z.int(), den: z.int() }).nullable().optional(),
        ignore_alpha: z.boolean().optional(),
        invert_alpha: z.boolean().optional(),
        color_space: z.unknown().optional(),
        audio_channels: z.unknown().optional(),
      }).nullable().optional(),
      offline: z.boolean().nullable().optional(),
      /** An attached proxy. The original is what a render reads. */
      proxy: z.unknown().optional(),
    }).optional(),
    Subclip: z.looseObject({
      parent: z.int().optional(),
      restrict_trims: z.boolean().optional(),
    }).optional(),
    Sequence: z.looseObject({
      settings: z.looseObject({
        width: z.int().optional(),
        height: z.int().optional(),
        frame_rate: z.looseObject({ num: z.int(), den: z.int() }).optional(),
        par: z.array(z.number()).nullable().optional(),
        sample_rate: z.int().nullable().optional(),
        /** The colour pipeline the legacy engine composites in. */
        color: z.looseObject({
          working: z.string().optional(),
          wide_gamut: z.boolean().optional(),
          auto_tone_map: z.boolean().optional(),
        }).nullable().optional(),
        /** How time is counted for display and for interchange documents. */
        drop_frame: z.boolean().optional(),
      }).optional(),
      video_tracks: z.array(legacyTrack).optional(),
      audio_tracks: z.array(legacyTrack).optional(),
      caption_tracks: z.array(z.looseObject({
        id: z.int().optional(),
        name: z.string().optional(),
        captions: z.array(z.looseObject({
          id: z.union([z.int(), z.string()]).optional(),
          text: z.string().optional(),
        })).optional(),
      })).optional(),
      markers: z.array(z.looseObject({
        id: z.union([z.int(), z.string()]).optional(),
        name: z.string().optional(),
        start: z.int().optional(),
        duration: z.int().optional(),
      })).nullable().optional(),
      /** The timecode of the first frame, in frames. */
      start_timecode: z.int().optional(),
      mark_in: z.number().nullable().optional(),
      mark_out: z.number().nullable().optional(),
      work_area: z.unknown().optional(),
      master_volume_db: z.number().nullable().optional(),
      master_effects: z.array(z.unknown()).nullable().optional(),
      master_mixer: z.unknown().optional(),
      submix_tracks: z.array(z.unknown()).nullable().optional(),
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

/**
 * The effects every legacy clip carries, and the parameter values that change
 * nothing. A clip whose effect holds exactly these values renders the same in
 * the native chain; anything else changes the picture or the mix and the
 * native model has no field for it.
 */
const INTRINSIC_NEUTRAL: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  motion: {
    scale: { Float: 100 },
    scale_width: { Float: 100 },
    uniform_scale: { Bool: true },
    rotation: { Float: 0 },
    anti_flicker: { Float: 0 },
  },
  opacity: { opacity: { Float: 100 }, blend: { Choice: 0 } },
  time_remap: { speed: { Float: 100 } },
  volume: { bypass: { Bool: false }, level: { Float: 0 } },
  channel_volume: { bypass: { Bool: false }, left: { Float: 0 }, right: { Float: 0 } },
  panner: { balance: { Float: 0 } },
};

/** A mixer strip that routes nothing and changes nothing. */
const NEUTRAL_MIXER = {
  input_map: "Stereo", mode: "Read", output: null, record_arm: false, solo_safe: false,
};

function category(entries: readonly ReportEntry[]) {
  return {
    exact: entries.filter(entry => entry.category === "exact").length,
    needsChoice: entries.filter(entry => entry.category === "needs_choice").length,
    unsupported: entries.filter(entry => entry.category === "unsupported").length,
  };
}

/** Compare two parsed JSON values structurally, so `100` equals `100.0`. */
function sameValue(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") return a === b;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => sameValue(item, b[i]));
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const left = a as Record<string, unknown>;
    const right = b as Record<string, unknown>;
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    for (const key of keys) if (!sameValue(left[key], right[key])) return false;
    return true;
  }
  return a === b;
}

/** True when a mixer strip is absent or routes nothing. */
function mixerIsNeutral(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value !== "object" || Array.isArray(value)) return false;
  const strip = value as Record<string, unknown>;
  // Lanes and sends are omitted when empty; a strip that has them is not neutral.
  if (strip.lanes !== undefined || strip.sends !== undefined) return false;
  return sameValue(strip, NEUTRAL_MIXER);
}

/** Read a `{ Vec2: { x, y } }` parameter value. */
function vec2(value: unknown): { x: number; y: number } | null {
  if (!value || typeof value !== "object") return null;
  const inner = (value as { Vec2?: { x?: unknown; y?: unknown } }).Vec2;
  if (!inner || typeof inner.x !== "number" || typeof inner.y !== "number") return null;
  return { x: inner.x, y: inner.y };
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
  const items = document.project.items;

  // The picture size a clip is drawn into, and each media item's own size.
  const mediaSize = new Map<number, { width: number; height: number; par: number[] } | null>();
  for (const item of Object.values(items)) {
    const media = item.kind.Media;
    if (!media) continue;
    const video = media.info?.video;
    mediaSize.set(item.id, video && video.width !== undefined && video.height !== undefined
      ? { width: video.width, height: video.height, par: video.par ?? [1, 1] }
      : null);
  }

  for (const [key, item] of Object.entries(items)) {
    if (String(item.id) !== key) {
      entries.push({
        subject: `item ${key}`, kind: "reference", category: "unsupported",
        reason: "对象编号与其键不一致，无法确定对应关系",
      });
      continue;
    }

    const media = item.kind.Media;
    if (media) {
      const file = media.media?.File;
      if (!file) {
        // A generated source has no bytes to register, so the native project
        // cannot reference it by content hash at all.
        entries.push({
          subject: `媒体 ${item.id}`, kind: "media", category: "unsupported",
          reason: media.media?.Generator !== undefined
            ? "该素材由旧引擎内置生成器产生，没有可按内容哈希登记的文件"
            : "该素材没有可登记的文件路径",
          decision: "在旧环境中预渲染为附带原始来源的素材，或保留旧工程",
        });
        continue;
      }
      if (media.offline === true) {
        entries.push({
          subject: `媒体 ${item.id}`, kind: "media", category: "unsupported",
          reason: "该素材在旧工程中标记为离线，文件已不在原位置，无法登记哈希",
          decision: "重新链接该素材，或保留旧工程",
        });
        continue;
      }
      // An interpretation override changes how the engine reads the file, and
      // two of them change the picture it renders. Measured against the engine
      // on a real source: overriding the pixel aspect ratio or the colour
      // space changed every frame of the render, while overriding the frame
      // rate, the alpha handling or the audio channel map changed none.
      const interpret = media.interpret;
      if (interpret) {
        const differences: string[] = [];
        if (interpret.par !== undefined && interpret.par !== null && !sameValue(interpret.par, [1, 1])) {
          differences.push(`素材按 ${interpret.par.join(":")} 的像素宽高比解释；原生执行层不应用素材的像素宽高比`);
        }
        if (interpret.color_space !== undefined && interpret.color_space !== null) {
          differences.push("素材的色彩空间被覆盖；原生链路按素材自身的色彩描述解码");
        }
        if (differences.length) {
          entries.push({
            subject: `媒体 ${item.id} 的解释覆盖`, kind: "media", category: "unsupported",
            reason: differences.join("；") + "；同一文件会渲染出不同的画面",
            decision: "在旧环境中预渲染为附带原始来源的素材，或保留旧工程",
          });
        }
        // The overrides that changed nothing in the render are still a
        // difference in how the source is described, and a reader comparing
        // the two projects needs to see them.
        const described: string[] = [];
        if (interpret.frame_rate !== undefined && interpret.frame_rate !== null) {
          described.push(`帧率按 ${interpret.frame_rate.num}/${interpret.frame_rate.den} 解释`);
        }
        if (interpret.ignore_alpha === true) described.push("忽略透明通道");
        if (interpret.invert_alpha === true) described.push("反转透明通道");
        if (interpret.audio_channels !== undefined && interpret.audio_channels !== null) {
          described.push("按自定义声道映射解释");
        }
        if (described.length) {
          entries.push({
            subject: `媒体 ${item.id} 的解释覆盖`, kind: "media", category: "needs_choice",
            reason: described.join("；") + "；实测不改变渲染结果，原生工程按文件自身解释素材",
            decision: "接受失去该解释设置（成片不变），或保留旧工程",
          });
        }
      }
      // A legacy media item names a path. The native model references content
      // by hash, so the file has to be present and hashed before it can move.
      entries.push({
        subject: `媒体 ${item.id}`, kind: "media", category: "needs_choice",
        reason: "旧工程按路径引用媒体，原生工程按内容哈希引用",
        decision: "确认该文件仍在原位置并重新登记哈希，或选择不迁移该素材",
      });
      if (media.proxy !== null && media.proxy !== undefined) {
        // A proxy is a lower-resolution stand-in the legacy engine may read
        // while editing. An export reads the original either way, so the
        // finished work is unchanged; what is lost is the proxy itself, which
        // the native chain does not have and can regenerate from the original.
        entries.push({
          subject: `媒体 ${item.id} 的代理`, kind: "media", category: "needs_choice",
          reason: "旧工程附带代理素材；原生链路不保留代理，迁移后按原始素材解码",
          decision: "接受失去代理（成片不变，编辑时的解码更慢），或保留旧工程",
        });
      }
      continue;
    }

    const subclip = item.kind.Subclip;
    if (subclip) {
      entries.push({
        subject: `子片段 ${item.id}`, kind: "clip",
        category: subclip.restrict_trims === true ? "needs_choice" : "exact",
        reason: subclip.restrict_trims === true
          ? "子片段限制裁切范围，原生模型没有对应的编辑约束"
          : "子片段的片段自带源区间，父片段关系可以精确映射",
        ...(subclip.restrict_trims === true
          ? { decision: "接受失去裁切范围限制，或保留旧工程" } : {}),
      });
      continue;
    }

    const sequence = item.kind.Sequence;
    if (!sequence) continue;
    const settings = sequence.settings;
    const width = settings?.width;
    const height = settings?.height;
    const rate = settings?.frame_rate;
    if (width === undefined || height === undefined || !rate) {
      entries.push({
        subject: `序列 ${item.id}`, kind: "reference", category: "unsupported",
        reason: "序列缺少尺寸或帧率，无法确定成片的时间与画面",
      });
      continue;
    }
    const label = `序列 ${item.id}`;

    // The colour pipeline decides what the engine writes to every pixel.
    // Measured against it: compositing in a wide gamut or in a different
    // working space produces a different picture from the same source, and the
    // native chain composites in Rec. 709 without tone mapping.
    const colour = settings?.color;
    if (colour) {
      const differences: string[] = [];
      if (colour.working !== undefined && colour.working !== "Rec709") {
        differences.push(`工作色彩空间是 ${colour.working}，原生链路按 Rec. 709 合成`);
      }
      if (colour.wide_gamut === true) {
        differences.push("在广色域中合成，原生链路按 BT. 709 合成");
      }
      if (colour.auto_tone_map === false) {
        differences.push("关闭了自动色调映射，原生链路没有色调映射");
      }
      if (differences.length) {
        entries.push({
          subject: `${label} 色彩设置`, kind: "reference", category: "unsupported",
          reason: differences.join("；") + "；同一素材会渲染出不同的画面",
          decision: "在旧环境中预渲染为附带原始来源的素材，或保留旧工程",
        });
      }
    }
    // A start timecode does not change the picture, but it does change what an
    // interchange document says the program's first frame is called. Measured:
    // the engine writes it into every record timecode of an EDL, and the native
    // chain writes timecodes from zero.
    if (sequence.start_timecode !== undefined && sequence.start_timecode !== 0) {
      entries.push({
        subject: `${label} 起始时间码`, kind: "reference", category: "needs_choice",
        reason: `旧工程的起始时间码是 ${sequence.start_timecode} 帧；原生交换文档从零起算时间码`,
        decision: "接受交换文档中的时间码从零起算（成片不变），或保留旧工程",
      });
    }
    // Drop-frame timecode only renumbers frames for display and for
    // interchange documents; the frames themselves are unchanged. The native
    // chain writes non-drop timecode, so this is the same kind of decision.
    if (settings?.drop_frame === true) {
      entries.push({
        subject: `${label} 丢帧时间码`, kind: "reference", category: "needs_choice",
        reason: "旧工程按丢帧时间码显示与写出交换文档；原生链路一律写非丢帧时间码",
        decision: "接受交换文档使用非丢帧时间码（成片不变），或保留旧工程",
      });
    }

    if (settings?.par && !sameValue(settings.par, [1, 1])) {
      entries.push({
        subject: `${label} 像素宽高比`, kind: "reference", category: "unsupported",
        reason: "原生执行层按输出尺寸等比适配，不应用非方形像素",
      });
    }
    for (const [name, value, neutral] of [
      ["入点标记", sequence.mark_in, null],
      ["出点标记", sequence.mark_out, null],
      ["工作区", sequence.work_area, null],
      ["主音量", sequence.master_volume_db, 0],
      ["主效果", sequence.master_effects, []],
      ["子混音轨", sequence.submix_tracks, []],
    ] as const) {
      if (value === null || value === undefined) continue;
      if (neutral !== null && sameValue(value, neutral)) continue;
      if (neutral === null && value === null) continue;
      entries.push({
        subject: `${label} ${name}`, kind: "reference", category: "unsupported",
        reason: "原生模型没有对应的序列级设置，携带会改变导出范围或混音",
      });
    }
    if (!mixerIsNeutral(sequence.master_mixer)) {
      entries.push({
        subject: `${label} 主混音`, kind: "reference", category: "unsupported",
        reason: "主混音条带有路由或自动化，原生模型没有对应的混音结构",
      });
    }

    // Video and audio tracks are walked separately: they do not carry the same
    // fields, and merging them loses which one a clip belongs to.
    const tracks: { track: z.infer<typeof legacyTrack>; kind: string }[] = [
      ...(sequence.video_tracks ?? []).map(track => ({ track, kind: "视频" })),
      ...(sequence.audio_tracks ?? []).map(track => ({ track, kind: "音频" })),
    ];

    // The native model has one kind of media track: a clip there shows the
    // picture and plays the sound of its asset together. A legacy project can
    // put picture and sound on separate tracks and pair them with `link`, so
    // the pairing is checked before any clip is judged on its own.
    const videoClips = (sequence.video_tracks ?? []).flatMap(t => t.items ?? []);
    const audioClips = (sequence.audio_tracks ?? []).flatMap(t => t.items ?? []);
    const videoByLink = new Map<number, z.infer<typeof legacyClip>[]>();
    const audioByLink = new Map<number, z.infer<typeof legacyClip>[]>();
    for (const clip of videoClips) {
      if (clip.link === null || clip.link === undefined) continue;
      videoByLink.set(clip.link, [...(videoByLink.get(clip.link) ?? []), clip]);
    }
    for (const clip of audioClips) {
      if (clip.link === null || clip.link === undefined) continue;
      audioByLink.set(clip.link, [...(audioByLink.get(clip.link) ?? []), clip]);
    }
    for (const [link, group] of videoByLink) {
      if (group.length > 1) {
        entries.push({
          subject: `${label} 链接 ${link}`, kind: "reference", category: "unsupported",
          reason: `${group.length} 个画面片段共用同一个链接，无法确定它们各自对应的声音`,
        });
      }
    }
    for (const [link, group] of audioByLink) {
      if (group.length > 1) {
        entries.push({
          subject: `${label} 链接 ${link}`, kind: "reference", category: "unsupported",
          reason: `${group.length} 个声音片段共用同一个链接，无法确定它们各自对应的画面`,
        });
      }
    }
    const pairing = new Map<number, number>();
    const unpaired: string[] = [];
    for (const clip of audioClips) {
      const link = clip.link;
      const partner = link === null || link === undefined ? undefined : videoByLink.get(link);
      if (!partner || partner.length !== 1) {
        // A sound with no picture has nowhere to go: a native clip would also
        // draw the picture of its asset, which the legacy project never showed.
        unpaired.push(`声音片段 ${clip.id} 没有配对的画面；原生片段会同时画出素材画面`);
        continue;
      }
      const video = partner[0]!;
      if (video.item !== clip.item ||
          video.start !== clip.start || video.duration !== clip.duration ||
          video.source_in !== clip.source_in || video.speed !== clip.speed ||
          (video.reverse ?? false) !== (clip.reverse ?? false)) {
        unpaired.push(`片段 ${video.id} 与 ${clip.id} 的位置或取帧不一致，无法合并为一个片段`);
        continue;
      }
      pairing.set(clip.id, video.id);
    }
    for (const clip of videoClips) {
      const link = clip.link;
      const partner = link === null || link === undefined ? undefined : audioByLink.get(link);
      if (partner && partner.length === 1) continue;
      // The legacy project shows this picture silently. A native clip plays the
      // asset's sound whenever the asset has any, so the result would not match.
      const media = items[String(clip.item)]?.kind.Media;
      const streams = media?.info?.audio_streams;
      if (streams && streams.length) {
        unpaired.push(`画面片段 ${clip.id} 没有配对的声音，但素材带音轨；原生片段会播出旧工程没有的声音`);
      }
    }
    for (const reason of unpaired) {
      entries.push({
        subject: `${label} 声画配对`, kind: "reference", category: "unsupported",
        reason,
        decision: "在旧环境中预渲染为附带原始来源的素材，或保留旧工程",
      });
    }

    // A native render resolves exactly one clip per output frame and refuses a
    // frame nothing covers, while the legacy engine renders a gap as black.
    // A paired audio clip becomes part of its picture's native clip, so the
    // coverage is measured over the clips the native project would actually
    // hold: the pictures, plus any sound that could not be paired.
    const covered: { id: number; start: number; end: number; kind: string }[] = [];
    for (const clip of videoClips) {
      if (clip.start === undefined || clip.duration === undefined) continue;
      covered.push({ id: clip.id, start: clip.start, end: clip.start + clip.duration, kind: "视频" });
    }
    for (const clip of audioClips) {
      if (clip.start === undefined || clip.duration === undefined) continue;
      if (pairing.has(clip.id)) continue;
      covered.push({ id: clip.id, start: clip.start, end: clip.start + clip.duration, kind: "音频" });
    }
    covered.sort((a, b) => a.start - b.start);
    // The engine renders everything before the first clip as black too, so a
    // project whose first clip starts late has the same hole at its head as
    // one with a hole in the middle. Measured: ten frames of leading black
    // made the engine's sequence fifty frames long, and a native project
    // cannot render a frame nothing covers at all.
    let gap = 0;
    for (const current of covered) {
      if (current.start > gap) {
        entries.push({
          subject: `${label} 区间 [${gap}, ${current.start})`, kind: "reference", category: "unsupported",
          reason: "旧工程在这里渲染黑场；原生渲染计划遇到没有片段覆盖的帧会拒绝执行",
          decision: "在旧环境中预渲染为附带原始来源的素材，或保留旧工程",
        });
      }
      if (current.start < gap) {
        entries.push({
          subject: `${label} ${current.kind}片段 ${current.id}`, kind: "reference", category: "unsupported",
          reason: "片段与前面的片段在时间上重叠；原生渲染每个输出帧只取一个片段，叠放会被静默丢弃",
          decision: "在旧环境中预渲染为附带原始来源的素材，或保留旧工程",
        });
      }
      if (current.end > gap) gap = current.end;
    }

    // A native project identifies every object by a name derived from the
    // legacy number, so two legacy objects sharing a number would collide into
    // one native object. The legacy engine accepts duplicate clip numbers and
    // renders both; a migration has to say so rather than fail later with a
    // message about the native model.
    const clipNumbers = new Map<number, number>();
    for (const clip of [...videoClips, ...audioClips]) {
      clipNumbers.set(clip.id, (clipNumbers.get(clip.id) ?? 0) + 1);
    }
    for (const [id, count] of clipNumbers) {
      if (count > 1) {
        entries.push({
          subject: `${label} 片段编号 ${id}`, kind: "reference", category: "unsupported",
          reason: `旧工程有 ${count} 个片段共用编号 ${id}；原生工程按编号命名片段，重号会合并或丢失其中一个`,
          decision: "在旧环境中预渲染为附带原始来源的素材，或保留旧工程",
        });
      }
    }

    for (const { track, kind } of tracks) {
      const where = `${label} ${kind}轨 ${track.id}`;
      if (track.enabled === false) {
        entries.push({
          subject: where, kind: "reference", category: "unsupported",
          reason: "该轨道在旧工程中被关闭；携带会让它出现在成片里，丢弃会让它的内容消失",
        });
      }
      for (const [name, value, neutral] of [
        ["静音", track.muted, false],
        ["独奏", track.solo, false],
        ["音量", track.volume_db, 0],
        ["声像", track.pan, 0],
        ["声道", track.channels, "Stereo"],
      ] as const) {
        if (value === null || value === undefined) continue;
        if (sameValue(value, neutral)) continue;
        entries.push({
          subject: `${where} ${name}`, kind: "reference", category: "unsupported",
          reason: "原生执行层按计划的采样区间直接混音，没有轨道级音量、声像或静音",
        });
      }
      for (const [name, value, neutral] of [
        ["锁定", track.locked, false],
        ["同步锁", track.sync_lock, true],
      ] as const) {
        if (value === null || value === undefined) continue;
        if (sameValue(value, neutral)) continue;
        entries.push({
          subject: `${where} ${name}`, kind: "reference", category: "needs_choice",
          reason: "原生模型没有对应的轨道编辑约束，迁移后该轨道将不再受此约束",
          decision: "接受失去该编辑约束，或保留旧工程",
        });
      }
      if (track.effects && track.effects.length) {
        entries.push({
          subject: `${where} 轨道效果`, kind: "effect", category: "unsupported",
          reason: "原生模型没有轨道级效果",
        });
      }
      if (!mixerIsNeutral(track.mixer)) {
        entries.push({
          subject: `${where} 混音`, kind: "reference", category: "unsupported",
          reason: "轨道混音条带有路由或自动化，原生模型没有对应的混音结构",
        });
      }

      for (const clip of track.items ?? []) {
        const subject = `${where} ${kind}片段 ${clip.id}`;
        if (clip.item === undefined) {
          entries.push({
            subject, kind: "clip", category: "unsupported",
            reason: "片段没有引用任何素材，无法确定它显示什么",
          });
          continue;
        }
        const blockers: string[] = [];
        if (clip.start === undefined || clip.duration === undefined || clip.source_in === undefined) {
          blockers.push("片段缺少位置、时长或源区间");
        } else if (clip.duration <= 0) {
          blockers.push("片段时长不是正数");
        } else {
          // A native clip sits on whole frames. Measured against the engine: a
          // clip starting half a frame late put its first sound half a frame in
          // and made the sequence one frame longer, so flooring the boundary
          // would move both the picture and the sound.
          if (!isFrameBoundary(clip.start, rate.num, rate.den)) {
            blockers.push("片段起点不在整帧上；原生工程只能按整帧放置，舍入会移动画面与声音");
          }
          if (!isFrameBoundary(clip.start + clip.duration, rate.num, rate.den)) {
            blockers.push("片段终点不在整帧上；原生工程只能按整帧放置，舍入会移动画面与声音");
          }
        }
        const speed = clip.speed ?? 1;
        if (!Number.isFinite(speed) || speed <= 0) blockers.push(`变速 ${String(speed)} 不是正的有限值`);
        if (clip.enabled === false) blockers.push("片段在旧工程中被关闭");
        if (clip.frame_hold !== null && clip.frame_hold !== undefined) {
          blockers.push("片段使用了定格，原生模型尚未实现定格");
        }
        if (clip.scale_to_frame === true) {
          blockers.push("片段使用缩放到帧大小，与原生执行层的适配方式不同");
        }
        if (clip.reverse === true && speed !== 1) {
          // The legacy engine shows a reversed clip from the last tick of its
          // source range and steps back; the native model takes the frame that
          // covers the first tick of each output frame's source interval. With
          // one source frame per output frame both land on the same frame; with
          // any other step they differ by one source frame on every frame.
          blockers.push(
            `倒放且变速 ${speed}：旧引擎从源区间末位取帧，原生模型从每位源区间的首位取帧，` +
            "两者在每个输出帧上相差一个源帧",
          );
        }
        if (clip.gain_db !== null && clip.gain_db !== undefined && clip.gain_db !== 0) {
          blockers.push(`片段增益 ${clip.gain_db} dB 无法在原生混音中表达`);
        }
        if (clip.group !== null && clip.group !== undefined) {
          blockers.push("片段属于编组，原生模型没有编组");
        }
        if (clip.markers && clip.markers.length) {
          blockers.push("片段带有随内容走的标记，原生标记只能锚定在成片位置");
        }

        // The native chain always fits a source into the output frame, while a
        // legacy clip at 100% shows the source at its own size. Those agree
        // only when the two sizes are the same.
        const size = mediaSize.get(clip.item);
        if (!size) {
          blockers.push("素材没有记录画面尺寸，无法确认迁移后画面一致");
        } else if (size.width !== width || size.height !== height) {
          blockers.push(
            `素材画面 ${size.width}×${size.height} 与序列 ${width}×${height} 不同；` +
            "旧工程按原始尺寸显示，原生执行层等比适配到输出尺寸",
          );
        } else if (!sameValue(size.par, [1, 1])) {
          blockers.push("素材像素宽高比不是方形，原生执行层不应用像素宽高比");
        }

        for (const effect of clip.effects ?? []) {
          const neutral = INTRINSIC_NEUTRAL[effect.effect];
          const name = `${subject} 效果 ${effect.effect}`;
          if (!neutral) {
            entries.push({
              subject: name, kind: "effect", category: "unsupported",
              reason: "原生模型没有该效果",
              decision: "在旧环境中预渲染为附带原始来源的素材，或保留旧工程",
            });
            continue;
          }
          const problems: string[] = [];
          if (effect.enabled === false) problems.push("该效果被关闭");
          if (effect.masks && effect.masks.length) problems.push(`带 ${effect.masks.length} 个蒙版`);
          for (const [param, spec] of Object.entries(effect.params ?? {})) {
            if (spec.keyframes && spec.keyframes.length) {
              problems.push(`参数 ${param} 带 ${spec.keyframes.length} 个关键帧`);
              continue;
            }
            if (param === "position" || param === "anchor") {
              // Position is the sequence centre and anchor the source centre;
              // with equal sizes both are the same point.
              const point = vec2(spec.value);
              if (!point || point.x !== width / 2 || point.y !== height / 2) {
                problems.push(`参数 ${param} 不在画面中心`);
              }
              continue;
            }
            if (!(param in neutral)) {
              problems.push(`参数 ${param} 原生模型无法表达`);
              continue;
            }
            if (!sameValue(spec.value, neutral[param])) {
              problems.push(`参数 ${param} 不是默认值`);
            }
          }
          if (problems.length) {
            entries.push({
              subject: name, kind: "effect", category: "unsupported",
              reason: problems.join("；"),
              decision: "在旧环境中预渲染为附带原始来源的素材，或保留旧工程",
            });
          }
        }

        entries.push(blockers.length
          ? {
            subject, kind: "clip", category: "unsupported",
            reason: blockers.join("；"),
            decision: "在旧环境中预渲染为附带原始来源的素材，或保留旧工程",
          }
          : {
            subject, kind: "clip", category: "exact",
            reason: "片段的位置、源区间、变速与倒放可以精确映射",
          });
      }

      for (const transition of track.transitions ?? []) {
        const name = transition.effect ?? "未知";
        entries.push({
          subject: `${where} 转场 ${name}`, kind: "transition",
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
          subject: `${label} 字幕 ${caption.id ?? "未知"}`,
          kind: "caption", category: "unsupported",
          reason: "原生执行层按计划的取帧表合成画面，不绘制字幕；" +
            "字幕只能作为侧挂文件导出，携带进工程会让成片少掉字幕",
          decision: "保留旧工程，或接受字幕只以侧挂文件交付",
        });
      }
    }

    // A marker becomes a native marker named for its legacy number, over a
    // half-open output range. Each of these is something the native model
    // cannot hold, and each was measured against the engine: it keeps a
    // zero-length marker as a point, keeps a marker past the end of the work,
    // and accepts two markers sharing a number.
    const programEnd = covered.reduce((end, clip) => (clip.end > end ? clip.end : end), 0);
    const markerNumbers = new Map<string, number>();
    for (const marker of sequence.markers ?? []) {
      const key = String(marker.id ?? "未知");
      markerNumbers.set(key, (markerNumbers.get(key) ?? 0) + 1);
    }
    for (const marker of sequence.markers ?? []) {
      const subject = `${label} 标记 ${marker.id ?? "未知"}`;
      const reasons: string[] = [];
      if (marker.id === undefined || marker.id === null) {
        reasons.push("标记没有编号，原生标记需要可区分的名字");
      } else if ((markerNumbers.get(String(marker.id)) ?? 0) > 1) {
        reasons.push(`旧工程有多个标记共用编号 ${marker.id}；原生标记按编号命名，重号会合并或丢失`);
      }
      if (marker.start === undefined || marker.start === null) {
        reasons.push("标记没有起点，无法确定它锚定的位置");
      } else {
        const duration = marker.duration ?? 0;
        if (duration < 0) {
          reasons.push(`标记时长为负（${duration}）；原生标记是半开区间，负时长没有对应表示`);
        } else if (duration === 0) {
          // The engine keeps a zero-length marker as a point and writes it to
          // an interchange document as one timecode. A native marker covers a
          // non-empty range, so carrying it would turn a point into a frame.
          reasons.push("标记时长为零，是旧工程中的单点标记；原生标记必须覆盖非空区间");
        }
        if (marker.start + Math.max(duration, 0) > programEnd) {
          reasons.push(
            `标记超出成片结尾 ${programEnd}；原生工程不允许指向成片之外的标记`,
          );
        }
      }
      entries.push(reasons.length
        ? {
          subject, kind: "reference", category: "unsupported",
          reason: reasons.join("；"),
          decision: "保留旧工程，或接受该标记不进入原生工程",
        }
        : {
          subject, kind: "reference", category: "exact",
          reason: "标记锚定在成片位置，原生标记同样按输出区间记录",
        });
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
