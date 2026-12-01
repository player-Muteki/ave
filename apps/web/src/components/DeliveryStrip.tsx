import type { ReactNode } from "react";
import {
  SEQUENCE_AUDIO_CHANNELS,
  SEQUENCE_BITRATE_CAPS,
  SEQUENCE_CAPTION_SIDECARS,
  SEQUENCE_DELIVERY_RATES,
  SEQUENCE_H264_LEVELS,
  SEQUENCE_KEYFRAME_CHOICES,
  SEQUENCE_OUTPUT_FRAMES,
  SEQUENCE_OUTPUT_LOUDNESS,
  SEQUENCE_OUTPUT_MEDIA,
  SEQUENCE_OUTPUT_QUALITIES,
  SEQUENCE_OUTPUT_SCALINGS,
  SEQUENCE_PIXEL_ASPECTS,
} from "../workbench-state.js";

/**
 * The delivery strip is fourteen controls of two shapes — a labelled `<select>`
 * over a choice list, or a labelled checkbox — and every one of them used to be
 * its own twenty-line block of JSX with the same structure copied out. They are
 * one row of data now: a new delivery knob is one entry in `deliveryControls`
 * (plus its field in the plan builder), not another copy of the markup.
 *
 * The rows keep the exact `aria-label` each control had, because that is what the
 * Chromium E2E drives and what a screen reader announces.
 */
export interface DeliveryChoiceView {
  key: string;
  label: string;
  /** A choice the current program cannot honour (still listed, greyed out). */
  disabled?: boolean;
}

export interface DeliveryControlView {
  /** Accessible name of the control; also the React key. */
  aria: string;
  /** Visible caption next to the control. */
  label: string;
  /** Long hover text; the FilmCraft reference lives here. */
  title: string;
  kind: "select" | "checkbox";
  /** Selected choice key, or the checkbox state. */
  value: string | boolean;
  disabled?: boolean;
  choices?: readonly DeliveryChoiceView[];
  onSelect?: (key: string) => void;
  onToggle?: (on: boolean) => void;
}

/** Everything the strip reads and writes; one field per control. */
export interface DeliveryStripState {
  outputFrame: string;
  onOutputFrame: (key: string) => void;
  outputScaling: string;
  onOutputScaling: (key: string) => void;
  pixelAspect: string;
  onPixelAspect: (key: string) => void;
  h264Level: string;
  onH264Level: (key: string) => void;
  quality: string;
  onQuality: (key: string) => void;
  keyframe: string;
  onKeyframe: (key: string) => void;
  intraOnly: boolean;
  onIntraOnly: (on: boolean) => void;
  bitrateCap: string;
  onBitrateCap: (key: string) => void;
  loudness: string;
  onLoudness: (key: string) => void;
  captionSidecar: string;
  onCaptionSidecar: (key: string) => void;
  audio: boolean;
  onAudio: (on: boolean) => void;
  audioChannels: string;
  onAudioChannels: (key: string) => void;
  outputMedia: string;
  onOutputMedia: (key: string) => void;
  deliveryRate: string;
  onDeliveryRate: (key: string) => void;
  /** Cues in the program, so the sidecar cannot be asked for when there are none. */
  captionCount: number;
}

const silent = (state: DeliveryStripState) => state.outputMedia === "audio";

/**
 * The rows, in the order the strip draws them. Each entry owns its label, hover
 * text, choice list and the rule that greys it out — the three things that
 * actually differ between delivery knobs.
 */
export function deliveryControls(
  state: DeliveryStripState,
): DeliveryControlView[] {
  return [
    {
      aria: "成片尺寸",
      label: "成片",
      title:
        "成片尺寸：每段裁剪/旋转后装入该画幅（怎么装由右边的「铺满」决定），预览始终是 640x360 代理",
      kind: "select",
      value: state.outputFrame,
      choices: SEQUENCE_OUTPUT_FRAMES.map((frame) => ({
        key: frame.key,
        label: frame.label,
      })),
      onSelect: state.onOutputFrame,
    },
    {
      aria: "铺满",
      label: "铺满",
      title:
        state.outputFrame === "source"
          ? "铺满方式只在选了成片尺寸时才有意义：原素材按素材自己的画幅交付"
          : "画面怎么装进成片尺寸（FilmCraft 的 ExportSettings.scaling）：信箱=整幅可见补黑边；裁满=填满画幅、裁掉超出的部分；拉伸=填满但变形",
      kind: "select",
      value: state.outputScaling,
      disabled: state.outputFrame === "source",
      choices: SEQUENCE_OUTPUT_SCALINGS.map((choice) => ({
        key: choice.key,
        label: choice.label,
      })),
      onSelect: state.onOutputScaling,
    },
    {
      aria: "交付像素比",
      label: "像素比",
      title:
        "交付像素比（FilmCraft 的 ExportSettings.pixel_aspect，写进 H.264 VUI）：画面尺寸不变，只改变播放器该把每个像素画成什么形状；方形以外是变形宽银幕/HDV 母版的做法，预览始终方形",
      kind: "select",
      value: state.pixelAspect,
      disabled: silent(state),
      choices: SEQUENCE_PIXEL_ASPECTS.map((choice) => ({
        key: choice.key,
        label: choice.label,
      })),
      onSelect: state.onPixelAspect,
    },
    {
      aria: "H.264 级别",
      label: "级别",
      title:
        "交付声明的 H.264 级别（FilmCraft 的 ExportSettings.h264_level）：写进码流的 level 字段，给按级别验收的平台/播放器用；级别低于画面本身需要的会被抬到最低可行级别，QA 报告里同时记下写的和实际声明的",
      kind: "select",
      value: state.h264Level,
      disabled: silent(state),
      choices: SEQUENCE_H264_LEVELS.map((choice) => ({
        key: choice.key,
        label: choice.label,
      })),
      onSelect: state.onH264Level,
    },
    {
      aria: "画质",
      label: "画质",
      title:
        "成片编码档位（libx264 恒定质量：CRF 越小越清晰、文件越大；预览始终是廉价代理）",
      kind: "select",
      value: state.quality,
      choices: [
        { key: "default", label: "默认" },
        ...SEQUENCE_OUTPUT_QUALITIES.map((tier) => ({
          key: tier.key,
          label: tier.label,
        })),
      ],
      onSelect: state.onQuality,
    },
    {
      aria: "关键帧间隔",
      label: "关键帧",
      title:
        "交付关键帧间隔（FilmCraft 的 ExportSettings.keyframe_distance）：关闭场景切换检测，保证写出的是严格等距的关键帧，平台拖动进度条时才有可跳的点",
      kind: "select",
      value: state.keyframe,
      choices: SEQUENCE_KEYFRAME_CHOICES.map((choice) => ({
        key: choice.key,
        label: choice.label,
        disabled: (silent(state) || state.intraOnly) && choice.key !== "auto",
      })),
      onSelect: state.onKeyframe,
    },
    {
      aria: "全帧内交付",
      label: "全帧内",
      title:
        "全帧内交付（FilmCraft 的 ExportSettings.h264_intra_only）：每帧都写成 IDR，文件可以随处起播、随处下刀，代价是体积；与关键帧间隔互斥",
      kind: "checkbox",
      value: state.intraOnly,
      disabled: silent(state),
      onToggle: state.onIntraOnly,
    },
    {
      aria: "交付码率上限",
      label: "码率上限",
      title:
        "交付码率上限（FilmCraft 的 ExportSettings.max_bitrate_kbps）：成片仍按画质档位恒定质量编码，但任何一秒的画面码率都不越过这条上限，给有上传限额的平台用；预览不受影响",
      kind: "select",
      value: state.bitrateCap,
      choices: SEQUENCE_BITRATE_CAPS.map((choice) => ({
        key: choice.key,
        label: choice.label,
        disabled: silent(state) && choice.key !== "auto",
      })),
      onSelect: state.onBitrateCap,
    },
    {
      aria: "交付响度",
      label: "响度",
      title:
        "交付响度（FilmCraft 的 ExportSettings.audio.loudness）：成片渲染完后测一次整体响度（EBU R128），再按差值线性增益到目标值，峰值压到 −1 dBTP 以下；预览始终是原始混音，不参与归一",
      kind: "select",
      value: state.loudness,
      choices: SEQUENCE_OUTPUT_LOUDNESS.map((choice) => ({
        key: choice.key,
        label: choice.label,
        disabled: !state.audio && choice.key !== "off",
      })),
      onSelect: state.onLoudness,
    },
    {
      aria: "交付字幕文件",
      label: "字幕文件",
      title:
        "将字幕另存为 SRT/VTT 文件，随交付文件一起保存。字幕按成片时间及交付区间对齐；纯音频交付通过该文件提供字幕。",
      kind: "select",
      value: state.captionSidecar,
      disabled: state.captionCount === 0,
      choices: SEQUENCE_CAPTION_SIDECARS.map((choice) => ({
        key: choice.key,
        label: choice.label,
      })),
      onSelect: state.onCaptionSidecar,
    },
    {
      aria: "交付带声音",
      label: "声音",
      title:
        "交付带声音（FilmCraft 的 ExportSettings.include_audio）：关掉后文件里没有音轨，不是静音的音轨；推子/静音/淡变都无处可听",
      kind: "checkbox",
      value: state.audio,
      onToggle: state.onAudio,
    },
    {
      aria: "交付声道",
      label: "声道",
      title:
        "交付声道（FilmCraft 的 AudioSettings.channels）：混音是多少声道就写多少，还是折成单声道/立体声；单声道是左右声道的算术平均（0.5·(L+R)，不是 −3 dB 功率和），预览始终是原始混音",
      kind: "select",
      value: state.audioChannels,
      disabled: !state.audio,
      choices: SEQUENCE_AUDIO_CHANNELS.map((choice) => ({
        key: choice.key,
        label: choice.label,
      })),
      onSelect: state.onAudioChannels,
    },
    {
      aria: "交付介质",
      label: "介质",
      title:
        "交付介质（FilmCraft 的 Format::is_audio_only）：纯音频只写出一条音轨（.m4a），预览仍是有画面的代理，供审片",
      kind: "select",
      value: state.outputMedia,
      choices: SEQUENCE_OUTPUT_MEDIA.map((choice) => ({
        key: choice.key,
        label: choice.label,
      })),
      onSelect: state.onOutputMedia,
    },
    {
      aria: "交付速率",
      label: "交付",
      title:
        "交付速率（FilmCraft 的 ExportSettings.frame_rate，缺省=跟随栅格）：只重采样写出去的文件，时间线仍是原来的栅格，剪辑点不变。名字里不带「帧率」，因为序列带的「帧率」是剪辑栅格，两个控件不能被同一个标签命中",
      kind: "select",
      value: state.deliveryRate,
      choices: SEQUENCE_DELIVERY_RATES.map((choice) => ({
        key: choice.key,
        label: choice.label,
      })),
      onSelect: state.onDeliveryRate,
    },
  ];
}

/**
 * Draws the rows as siblings (no wrapper element), so the strip keeps the same
 * place in the band's flex row and the CSS selectors keep matching.
 */
export function DeliveryStrip({
  controls,
}: {
  controls: readonly DeliveryControlView[];
}): ReactNode {
  return (
    <>
      {controls.map((control) => (
        <label
          className="ave-seq-output"
          key={control.aria}
          title={control.title}
        >
          {control.kind === "checkbox" ? (
            <>
              <input
                type="checkbox"
                aria-label={control.aria}
                checked={control.value === true}
                disabled={control.disabled}
                onChange={(event) => control.onToggle?.(event.target.checked)}
              />
              {control.label}
            </>
          ) : (
            <>
              {control.label}
              <select
                aria-label={control.aria}
                value={String(control.value)}
                disabled={control.disabled}
                onChange={(event) => control.onSelect?.(event.target.value)}
              >
                {(control.choices ?? []).map((choice) => (
                  <option
                    key={choice.key}
                    value={choice.key}
                    disabled={choice.disabled}
                  >
                    {choice.label}
                  </option>
                ))}
              </select>
            </>
          )}
        </label>
      ))}
    </>
  );
}
