import React from "react";
import type { QaSummary } from "@ave/contracts";

/** Only daemon QA measurements are shown. There is no synthetic live meter. */
export function AudioMeter({
  qaSummary,
}: {
  qaSummary: QaSummary | null;
  playing: boolean;
  muted: boolean;
}) {
  const loudness = qaSummary?.audioLoudness;
  return (
    <dl className="ave-meter-readout" aria-label="音频电平与响度表">
      <div>
        <dt>平均响度</dt>
        <dd>{loudness ? `${loudness.meanVolumeDb} dB` : "尚无测量"}</dd>
      </div>
      <div>
        <dt>峰值</dt>
        <dd>{loudness ? `${loudness.maxVolumeDb} dB` : "尚无测量"}</dd>
      </div>
      <div>
        <dt>测量来源</dt>
        <dd>已渲染文件的质量报告，非实时电平</dd>
      </div>
    </dl>
  );
}
