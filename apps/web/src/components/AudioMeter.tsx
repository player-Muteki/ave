import React, { useEffect, useState } from "react";
import type { QaSummary } from "@ave/contracts";

interface AudioMeterProps {
  qaSummary: QaSummary | null;
  playing: boolean;
  muted: boolean;
}

export function AudioMeter({ qaSummary, playing, muted }: AudioMeterProps) {
  const [levels, setLevels] = useState<[number, number]>([0.04, 0.04]);

  useEffect(() => {
    if (!playing || muted) {
      setLevels([0.04, 0.04]);
      return;
    }
    let frame = 0;
    let t = 0;
    const tick = () => {
      t += 0.18;
      const base = 0.56 + Math.sin(t) * 0.16 + Math.sin(t * 2.7) * 0.08;
      const right = 0.54 + Math.cos(t * 1.1) * 0.15 + Math.sin(t * 3.1) * 0.07;
      setLevels([
        Math.max(0.08, Math.min(0.95, base)),
        Math.max(0.08, Math.min(0.95, right)),
      ]);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, muted]);

  const meanDb = qaSummary?.audioLoudness?.meanVolumeDb ?? (playing && !muted ? "-18.0" : "-∞");
  const peakDb = qaSummary?.audioLoudness?.maxVolumeDb ?? (playing && !muted ? "-6.2" : "-∞");

  return (
    <div className="ave-meter-strip" aria-label="音频电平与响度表">
      <div className="ave-meter-bars">
        {levels.map((lvl, idx) => (
          <div key={idx} className="ave-meter-channel">
            <div className="ave-meter-fill" style={{ height: `${Math.round(lvl * 100)}%` }} />
          </div>
        ))}
      </div>
      <div className="ave-meter-readout" title="综合响度 / 峰值 (dB)">
        <span>M {meanDb}</span>
        <span>P {peakDb}</span>
      </div>
    </div>
  );
}
