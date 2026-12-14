import { editorFailure } from "@ave/contracts";

// Keep just the page a tool call can use, while counting every event in
// the requested interval. Derived statistics always cover the whole span.
export class EventPage<T> {
  readonly items: T[] = [];
  count = 0;
  constructor(private readonly offset: number) {}
  add(value: T) {
    if (this.count++ >= this.offset && this.items.length < 128) this.items.push(value);
  }
  get next() {
    const end = this.offset + this.items.length;
    return this.count > end ? end : null;
  }
}

export class AnalysisLog {
  private pending = "";
  tail = "";
  constructor(private readonly line: (value: string) => void) {}
  accept(text: string) {
    this.tail = (this.tail + text).slice(-8192);
    const lines = (this.pending + text).split(/\r?\n/);
    this.pending = lines.pop()!.slice(-8192);
    for (const line of lines) this.line(line);
  }
  finish() {
    if (this.pending) this.line(this.pending);
    this.pending = "";
  }
}

export const sampleRate = 8000;
const cadence = 50;
const window = sampleRate / cadence;
const maxLag = 50;
const db = (v: number) => v > 0 ? Number((20 * Math.log10(v)).toFixed(2)) : null;

// Compute short-time energy and autocorrelation as FFmpeg produces mono
// float samples. Only one second of energy changes is needed at any time.
export class AudioAnalysis {
  private leftover = Buffer.alloc(0);
  private samples = 0;
  private total = 0;
  private peak = 0;
  private energy = 0;
  private previous = 0;
  private norm = 0;
  private lastOnset = -Infinity;
  private readonly history = new Float64Array(maxLag + 1);
  private readonly correlation = new Float64Array(maxLag + 1);
  readonly onsets: EventPage<number>;

  constructor(private readonly start: number, offset: number) {
    this.onsets = new EventPage(offset);
  }

  accept(chunk: Buffer) {
    const data = this.leftover.length ? Buffer.concat([this.leftover, chunk]) : chunk;
    const length = data.length - data.length % 4;
    if (length !== data.length || this.leftover.length) this.leftover = Buffer.from(data.subarray(length));
    for (let i = 0; i < length; i += 4) {
      const value = data.readFloatLE(i);
      if (!Number.isFinite(value)) editorFailure("QA_FAILED", "音频采样值无效");
      const power = value * value;
      this.peak = Math.max(this.peak, Math.abs(value));
      this.total += power;
      this.energy += power;
      if (++this.samples % window === 0) {
        this.analyze(this.samples / window - 1, this.energy / window);
        this.energy = 0;
      }
    }
  }

  private analyze(i: number, energy: number) {
    const flux = i ? Math.max(0, energy - this.previous) : 0;
    this.previous = energy;
    this.norm += flux * flux;
    const { history, correlation } = this;
    for (let lag = 15; lag <= maxLag && lag <= i; lag++)
      correlation[lag] += flux * history[(i - lag) % history.length];
    history[i % history.length] = flux;

    // Evaluate the prior window only once its right neighbor is known.
    const candidate = i - 1;
    if (candidate < 4 || candidate - this.lastOnset < 6) return;
    const value = history[candidate % history.length];
    if (value <= Math.max(0.0005, history[(candidate - 1) % history.length], flux)) return;
    let sum = 0;
    const n = Math.min(candidate, 25);
    for (let j = candidate - n; j < candidate; j++) sum += history[j % history.length];
    if (value > 3 * sum / n) {
      this.lastOnset = candidate;
      this.onsets.add(this.start + candidate / cadence);
    }
  }

  finish() {
    if (this.leftover.length) editorFailure("QA_FAILED", "音频采样不完整");
    if (!this.samples) editorFailure("RANGE_NOT_SATISFIABLE", "所选区间没有音频");
    let bestLag = 0, score = 0;
    if (this.onsets.count >= 4 && this.norm > 0) {
      for (let lag = 15; lag <= maxLag; lag++) {
        const quality = this.correlation[lag] / this.norm;
        if (quality > score) { score = quality; bestLag = lag; }
      }
    }
    return {
      sampleRate, samples: this.samples, rmsDb: db(Math.sqrt(this.total / this.samples)), peakDb: db(this.peak),
      onsets: this.onsets.items, onsetCount: this.onsets.count,
      estimatedBpm: bestLag && score >= 0.12 ? Math.round(60 * cadence / bestLag) : null,
    };
  }
}
