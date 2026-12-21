/**
 * Running a native media process under filesystem isolation.
 *
 * The isolation program takes a writable stage, a program, and a list of
 * read-only inputs. A render or Pixelweave job may write only into its own
 * staging directory and read only the content-addressed objects and private
 * runtime resources it was given. Where the Linux isolation program is
 * unavailable the call still runs, but reports `isolated: false` rather than
 * pretending the boundary is there.
 */
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { run, binaries } from "../runtime.js";

/**
 * Select the real ELF in a packaged toolchain. Direct probes may use the
 * package's shell wrapper, but an isolated run must not need a shell
 * interpreter: the ELF is executable by the guard and its private libraries
 * are declared as read-only inputs instead.
 */
export function mediaProgram(file: string): { file: string; library?: string } {
  const root = dirname(dirname(file));
  const executable = join(root, "libexec", basename(file));
  const library = join(root, "lib");
  const executableExists = existsSync(executable);
  const libraryExists = existsSync(library);
  // Source builds also have a lib/ directory for static archives. Only the
  // package's libexec/ layout selects the private shared-library runtime.
  if (!existsSync(dirname(executable))) return { file };
  if (!executableExists || !libraryExists) throw new Error("原生媒体运行库不完整，请重新安装");
  return { file: executable, library };
}

interface SelectedProgram {
  readonly file: string;
  readonly library?: string;
  readonly prefixArgs: readonly string[];
  readonly inputs: readonly string[];
}

/** Resolve a script to its interpreter so the guard can execute test adapters too. */
function pixelweaveProgram(file: string): SelectedProgram {
  const descriptor = openSync(file, "r");
  const bytes = Buffer.alloc(256);
  let count: number;
  try {
    count = readSync(descriptor, bytes, 0, bytes.length, 0);
  } finally {
    closeSync(descriptor);
  }
  if (count < 2 || bytes[0] !== 0x23 || bytes[1] !== 0x21) {
    return { file, prefixArgs: [], inputs: [] };
  }
  const line = bytes.subarray(0, count).toString("utf8").split(/\r?\n/, 1)[0]!;
  const parts = line.slice(2).trim().split(/\s+/);
  if (parts.length !== 1 || !isAbsolute(parts[0]!)) {
    throw new Error("Pixelweave 脚本适配器必须使用不带参数的绝对路径解释器");
  }
  return { file: parts[0]!, prefixArgs: [file], inputs: [file] };
}

/** What a run was actually given. */
export interface Isolation {
  /** True when the process ran under the isolation program. */
  readonly isolated: boolean;
  /** The writable directory, when one was given. */
  readonly stage?: string;
}

export interface IsolatedOptions {
  /** The program to run. Other program kinds always use the pinned toolchain. */
  readonly program: "ffmpeg" | "ffprobe" | "pixelweave";
  /** Daemon-internal Pixelweave adapter path; never a client-supplied path. */
  readonly programPath?: string;
  /** The directory this process may write to. */
  readonly stage: string;
  /** Files this process may read besides the system paths. */
  readonly inputs: readonly string[];
  readonly args: readonly string[];
  /** Optional stdin payload, used only for newline-delimited JSON-RPC. */
  readonly input?: string;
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
  if (options.program !== "pixelweave" && options.programPath !== undefined) {
    throw new Error("programPath 只适用于 Pixelweave 适配器");
  }
  const file = options.program === "ffmpeg" ? binaries.ffmpeg
    : options.program === "ffprobe" ? binaries.ffprobe
      : options.programPath ?? binaries.pixelweave;
  const isolated = isolationAvailable();
  const selected = isolated
    ? options.program === "pixelweave" ? pixelweaveProgram(file) : { ...mediaProgram(file), prefixArgs: [], inputs: [] }
    : { file, prefixArgs: [], inputs: [] };
  const program: SelectedProgram = selected;
  const inputs = [...options.inputs, ...program.inputs, ...(program.library ? [program.library] : [])];
  if (!isAbsolute(options.stage) || !isAbsolute(file) || !isAbsolute(program.file) ||
      inputs.some(input => !isAbsolute(input))) {
    throw new Error("隔离运行要求程序、暂存目录与输入使用绝对路径");
  }
  if (!isolated) {
    // The isolation program is Linux-only. Saying so keeps the difference
    // visible instead of letting a caller assume a boundary that is not there.
    const output = await run(file, [...options.args], {
      cwd: options.stage,
      input: options.input,
      signal: options.signal,
      timeout: options.timeout,
      limit: options.limit,
      onOutput: options.onOutput,
      onErrorOutput: options.onErrorOutput,
    });
    return { output, isolation: { isolated: false, stage: options.stage } };
  }
  const output = await run(binaries.guard, [
    "--cli", options.stage, program.file, ...inputs, "--", program.file,
    ...program.prefixArgs, ...options.args,
  ], {
    cwd: options.stage,
    input: options.input,
    signal: options.signal,
    timeout: options.timeout,
    limit: options.limit,
    onOutput: options.onOutput,
    onErrorOutput: options.onErrorOutput,
    ...(program.library ? { env: { LD_LIBRARY_PATH: program.library } } : {}),
  });
  return { output, isolation: { isolated: true, stage: options.stage } };
}
