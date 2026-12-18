/**
 * Which delivery formats the native backend can produce, and what a workflow
 * that depended on a format it cannot produce should do instead.
 *
 * The plan requires each format to be accounted for before a workflow is
 * switched, and says a workflow with no acceptable migration path is not
 * switched at all. This is that account. It is data rather than a document, so
 * a caller can ask before it offers an export that would fail.
 *
 * A format is only listed as supported when the native chain has actually
 * produced and independently decoded it. Everything else is either served by
 * a documented alternative, or is not available and says so.
 */
import { z } from "zod";

export type DeliverySupport =
  /** The native chain produces it and the independent decode has passed. */
  | "supported"
  /** Something else produces an equivalent result, with a stated loss. */
  | "alternative"
  /** Nothing equivalent exists. A workflow that needs it is not switched. */
  | "unavailable";

export interface FormatAccount {
  readonly format: string;
  readonly support: DeliverySupport;
  /** What the legacy engine produced, for comparison. */
  readonly legacy: string;
  /** What the native chain produces, or why it does not. */
  readonly native: string;
  /** What a workflow that needs this format should do. */
  readonly path: string;
  /** What is lost, when something is. */
  readonly loss?: string;
}

export const DELIVERY_FORMATS: readonly FormatAccount[] = [
  {
    format: "h264",
    support: "supported",
    legacy: "H.264/AAC MP4",
    native: "H.264/AAC MP4 through the render plan",
    path: "无变化",
  },
  {
    format: "png",
    support: "supported",
    legacy: "单帧 PNG，8 或 16 位",
    native: "单帧 PNG，8 或 16 位",
    path: "无变化",
  },
  {
    format: "lossless",
    support: "supported",
    legacy: "无对应交付格式",
    native: "FFV1 无损参考，用于逐帧核对",
    path: "新增能力，无迁移问题",
  },
  {
    format: "hevc",
    support: "alternative",
    legacy: "HEVC MP4",
    native: "尚未实现 HEVC 编码",
    path: "以 H.264 交付并说明编码差异，或保留旧工程直到 HEVC 实现",
    loss: "码率与压缩效率不同；色彩与位深一致",
  },
  {
    format: "prores",
    support: "unavailable",
    legacy: "ProRes MOV",
    native: "尚未实现 ProRes 编码",
    path: "不切换依赖 ProRes 的工作流；需要它的用户保留旧工程",
    loss: "无等价替代：ProRes 是剪辑交换格式，H.264 不能替代它在后期流程中的位置",
  },
  {
    format: "wav",
    support: "alternative",
    legacy: "WAV 音频导出",
    native: "PCM 编码路径可用，尚未作为独立交付开放",
    path: "以无损参考的音轨交付，或保留旧工程直到音频导出开放",
  },
  {
    format: "flac",
    support: "unavailable",
    legacy: "FLAC 音频导出",
    native: "尚未实现 FLAC 编码",
    path: "不切换依赖 FLAC 的工作流",
    loss: "WAV 可承载相同采样，但文件更大且不是同一格式",
  },
  {
    format: "captions",
    support: "alternative",
    legacy: "SRT、VTT、TTML、DFXP、SCC、MCC、STL 字幕导出",
    native: "字幕随画面嵌入；独立字幕文件尚未开放",
    path: "以嵌入字幕交付，或保留旧工程直到字幕导出开放",
    loss: "独立字幕文件可被下游重新排版，嵌入字幕不能",
  },
  {
    format: "interchange",
    support: "unavailable",
    legacy: "EDL、XML、FCPXML、OTIO、AAF、OMF 交换时间线",
    native: "尚未实现任何交换格式",
    path: "不切换依赖交换时间线的工作流",
    loss: "无等价替代：交换格式承载工程结构，媒体文件不能替代",
  },
  {
    format: "markers",
    support: "unavailable",
    legacy: "标记 CSV 导出",
    native: "标记尚未进入原生模型",
    path: "不切换依赖标记导出的工作流",
    loss: "无等价替代：标记承载审片与剪辑意图，媒体文件不含这些信息",
  },
  {
    format: "lut",
    support: "unavailable",
    legacy: "LUT 导出（cube、3dl）",
    native: "调色尚未进入原生模型",
    path: "不切换依赖 LUT 导出的工作流",
    loss: "无等价替代：LUT 承载调色意图，导出成片不含可再编辑的调色",
  },
  {
    format: "project-copy",
    support: "supported",
    legacy: "工程副本（fcproj）",
    native: "便携工程包：快照、资源清单与可选资源",
    path: "以便携工程包替代；旧工程仍可打开",
    loss: "旧工程副本依赖 FilmCraft 才能打开；便携包不需要",
  },
];

export const FormatAccountSchema = z.strictObject({
  format: z.string().min(1),
  support: z.enum(["supported", "alternative", "unavailable"]),
  legacy: z.string(),
  native: z.string(),
  path: z.string(),
  loss: z.string().optional(),
});

/** Whether a workflow that needs a format may be switched to the native chain. */
export function maySwitch(format: string): boolean {
  const account = DELIVERY_FORMATS.find(item => item.format === format);
  // An unknown format is not switchable: nothing has been verified about it.
  if (!account) return false;
  return account.support === "supported";
}

/** The account for a format, or undefined when nothing is known about it. */
export function accountFor(format: string): FormatAccount | undefined {
  return DELIVERY_FORMATS.find(item => item.format === format);
}

/** Formats that block a workflow switch, with the reason. */
export function blockingFormats(): FormatAccount[] {
  return DELIVERY_FORMATS.filter(item => item.support === "unavailable");
}

/** Formats served by an alternative, with what is lost. */
export function alternativeFormats(): FormatAccount[] {
  return DELIVERY_FORMATS.filter(item => item.support === "alternative");
}
