/** Independent decode and loudness evidence for native delivery. */
export type ExportFormat = "h264" | "hevc" | "prores" | "wav" | "flac" | "png" | "lossless";

export interface QualityReport {
  decodedFrames: number;
  video: boolean;
  audio: boolean;
  streams: number;
  duration: number;
  checkedAt: number;
  still?: { frame: number; depth: 8 | 16 };
  width?: number;
  height?: number;
  loudness?: {
    integratedLufs: number | null;
    truePeakDbtp: number | null;
    targetLufs?: number;
  };
  timing?: {
    codec?: string;
    type: "video" | "audio";
    frames: number;
    samples: number;
    start: number;
    end: number;
    maxDrift: number;
  }[];
}
