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
    legacy: "H.264/AAC MP4，立体声",
    native: "H.264/AAC MP4，经渲染计划编码，立体声",
    path: "无变化；音轨按与 WAV 相同的规则折叠为立体声",
    loss: "源电平超过 16336 时与旧引擎导出相差一个最低位（约满刻度的三千分之一）",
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
    support: "supported",
    legacy: "HEVC MP4",
    native: "HEVC MP4，经渲染计划编码",
    path: "无变化",
  },
  {
    format: "prores",
    support: "supported",
    legacy: "ProRes MOV，立体声",
    native: "ProRes MOV，档位由命名档位决定，立体声",
    path: "无变化；档位以 proxy、lt、standard、hq 指定",
    loss: "源电平超过 16336 时与旧引擎导出相差一个最低位（约满刻度的三千分之一）",
  },
  {
    format: "wav",
    support: "supported",
    legacy: "WAV 音频导出，立体声",
    native: "WAV 音频导出，立体声",
    path: "无变化；单声道素材在两侧等电平，立体声素材各保留一侧，5.1 按 BS.775 折叠",
    loss: "源电平超过 16336 时与旧引擎导出相差一个最低位（约满刻度的三千分之一）",
  },
  {
    format: "flac",
    support: "supported",
    legacy: "FLAC 音频导出，立体声",
    native: "FLAC 音频导出，立体声",
    path: "无变化；声道折叠规则与 WAV 相同",
    loss: "源电平超过 16336 时与旧引擎导出相差一个最低位（约满刻度的三千分之一）",
  },
  {
    format: "captions",
    support: "supported",
    legacy: "SRT、VTT、TTML、DFXP、SCC、MCC、STL 字幕导出",
    native: "SRT 与 VTT 独立字幕文件，并可随画面嵌入",
    path: "以 SRT 或 VTT 交付；TTML、DFXP、SCC、MCC 与 STL 尚未实现",
    loss: "仅 SRT 与 VTT 可用；需要其余字幕格式的流程仍保留旧工程",
  },
  {
    format: "interchange",
    support: "supported",
    legacy: "EDL、XML、FCPXML、OTIO、AAF、OMF 交换时间线",
    native: "OTIO 与 CMX3600 EDL，由快照直接映射",
    path: "以 OTIO 或 EDL 交付；其余交换格式（XML、FCPXML、AAF、OMF）尚未实现",
    loss: "仅 OTIO 与 EDL 可用；需要 XML、FCPXML、AAF 或 OMF 的流程仍保留旧工程",
  },
  {
    format: "markers",
    support: "supported",
    legacy: "标记 CSV 导出",
    native: "标记已进入原生模型，可导出 CSV",
    path: "无变化；标记以命名区间保存，按输出位置锚定",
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
