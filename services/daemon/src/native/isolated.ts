/**
 * Running a native media process under filesystem isolation.
 *
 * The plan requires the new execution process to keep the isolation the old
 * one had. FFmpeg is the one program the native chain runs, and it is given
 * only the arguments this package builds; but a decoder that reads any file it
 * is handed and writes anywhere it is told still deserves a boundary, because a
 * container can carry a path or a protocol the arguments did not name.
 *
 * The isolation program already used for the legacy engine is not tied to it:
 * it takes a writable stage, a program, and a list of read-only inputs. So the
 * native chain uses it too. A render may write into its own staging directory
 * and read the content-addressed objects it was given, and nothing else.
 *
 * Where the isolation program is unavailable the call still runs, but says so
 * rather than pretending the boundary is there: `isolated` reports what was
 * actually applied.
 */
import { run, binaries } from "../process.js";

/** What a run was actually given. */
export interface Isolation {
  /** True when the process ran under the isolation program. */
  readonly isolated: boolean;
  /** The writable directory, when one was given. */
  readonly stage?: string;
}

export interface IsolatedOptions {
  /** The program to run. Only the pinned toolchain is accepted. */
  readonly program: "ffmpeg" | "ffprobe";
  /** The directory this process may write to. */
  readonly stage: string;
  /** Files this process may read besides the system paths. */
  readonly inputs: readonly string[];
  readonly args: readonly string[];
  readonly signal?: AbortSignal;
  readonly timeout?: number;
  readonly limit?: number;
  readonly onOutput?: (chunk: Buffer) => void;
  readonly onErrorOutput?: (text: string) => void;
}

/** The isolation program exists only on Linux; elsewhere the run is direct. */
export function isolationAvailable(): boolean {
  return process.platform === "linux";
}

/**
 * Run a media process with the boundary applied.
 *
 * The stage and every input must be absolute: the isolation program refuses a
 * relative path rather than resolving it against whatever the process happens
 * to have as its working directory.
 */
export async function runIsolated(options: IsolatedOptions): Promise<{ output: Buffer; isolation: Isolation }> {
  const file = options.program === "ffmpeg" ? binaries.ffmpeg : binaries.ffprobe;
  if (!options.stage.startsWith("/") || options.inputs.some(input => !input.startsWith("/"))) {
    throw new Error("隔离运行要求暂存目录与输入使用绝对路径");
  }
  if (!isolationAvailable()) {
    // The isolation program is Linux-only. Saying so keeps the difference
    // visible instead of letting a caller assume a boundary that is not there.
    const output = await run(file, [...options.args], {
      cwd: options.stage,
      signal: options.signal,
      timeout: options.timeout,
      limit: options.limit,
      onOutput: options.onOutput,
      onErrorOutput: options.onErrorOutput,
    });
    return { output, isolation: { isolated: false, stage: options.stage } };
  }
  const output = await run(binaries.guard, [
    "--cli", options.stage, file, ...options.inputs, "--", file, ...options.args,
  ], {
    cwd: options.stage,
    signal: options.signal,
    timeout: options.timeout,
    limit: options.limit,
    onOutput: options.onOutput,
    onErrorOutput: options.onErrorOutput,
  });
  return { output, isolation: { isolated: true, stage: options.stage } };
}
