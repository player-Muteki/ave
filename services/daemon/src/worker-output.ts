import { lstat } from "node:fs/promises";
import { editorFailure } from "@ave/contracts";

export async function checkOutput(file: string, bytes?: number) {
  const meta = await lstat(file);
  if (!meta.isFile() || meta.nlink !== 1 || meta.size === 0 || (bytes !== undefined && meta.size !== bytes))
    editorFailure("QA_FAILED", "模型返回文件的类型或大小不符");
  return meta.size;
}

// Never propagate worker stdout, paths, prompts or arbitrary library messages.
// Accept only complete numeric records from the offline diffusion callback.
const invalid = () => editorFailure("QA_FAILED", "本地模型返回的推理进度不完整");

export class GenerationProgress {
  private tail = "";
  private current?: { start: number; end: number; step: number; total: number };
  private covered = 0;
  private lastEnd = 0;
  private inferred?: number;

  constructor(private readonly frames: number, private readonly update: (step: string) => void) {}

  accept(chunk: Buffer) {
    const lines = (this.tail + chunk.toString("utf8")).split("\n");
    this.tail = lines.pop()!;
    if (this.tail.length > 8192) invalid();
    for (const line of lines) if (line.startsWith("AVE1 ")) this.consume(line.trimEnd());
  }

  private consume(line: string) {
    if (this.inferred !== undefined) return invalid();
    const done = /^AVE1 done (\d+)$/.exec(line);
    if (done) {
      const count = Number(done[1]);
      if (this.current || count > this.covered || (!count && this.covered)) return invalid();
      this.inferred = count;
      return;
    }
    const match = /^AVE1 (\d+) (\d+) (\d+) (\d+)$/.exec(line);
    if (!match) return invalid();
    const [start, end, step, total] = match.slice(1).map(Number);
    const prior = this.current;
    if (start < this.lastEnd || start >= end || end > this.frames || !Number.isSafeInteger(total) ||
        step !== (prior?.step ?? 0) + 1 || step > total ||
        (prior && (start !== prior.start || end !== prior.end || total !== prior.total))) return invalid();
    if (step === total) {
      this.lastEnd = end;
      this.covered += end - start;
      this.current = undefined;
    } else this.current = { start, end, step, total };
    this.update("Wan VACE · 第 " + (start + 1) + "–" + end + " 帧 / " + this.frames + " · 扩散 " + step + "/" + total);
  }

  finish() {
    if (this.inferred === undefined || this.tail.startsWith("AVE1 ")) return invalid();
    return { inferredFrames: this.inferred };
  }
}
