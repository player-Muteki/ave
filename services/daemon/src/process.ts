import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EditorError } from "@ave/contracts";

export const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const tools = resolve(process.env.AVE_ENGINE_DIR ?? join(repository, ".tools"));
const executable = (name: string) => process.platform === "win32" ? name + ".exe" : name;
const platform = { linux: "linux", darwin: "macos", win32: "windows" }[process.platform as string] ?? process.platform;
const arch = process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch;
const filmcraft = join(tools, "filmcraft-0.21.1-" + platform + "-" + arch);
export const binaries = {
  filmcraft: join(filmcraft, "bin", executable("filmcraft-cli")),
  native: process.platform === "darwin" ? join(filmcraft, "FilmCraft.app/Contents/MacOS/FilmCraft")
    : join(filmcraft, "bin", executable("filmcraft")),
  guard: join(tools, executable("ave-guard")),
  ffmpeg: join(tools, "ffmpeg-9.1", "bin", executable("ffmpeg")),
  ffprobe: join(tools, "ffmpeg-9.1", "bin", executable("ffprobe")),
};

export function childEnvironment() {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG", "XDG_RUNTIME_DIR", "DISPLAY", "WAYLAND_DISPLAY"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

type Options = {
  input?: string;
  parentPipe?: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeout?: number;
  limit?: number;
  resourceLimitExitCode?: number;
  onOutput?: (chunk: Buffer) => void;
  onErrorOutput?: (chunk: string) => void;
};

// Only the new writable staging directory is shared with the CLI. Previous
// revisions and original media are separate, read-only inputs, including
// when an engine command has filesystem side effects unknown to our catalog.
export function runFilmCraft(args: string[], { cwd, inputs = [], ...options }:
  Pick<Options, "input" | "signal" | "timeout"> & { cwd: string; inputs?: string[] }) {
  const env = { HOME: cwd, TMPDIR: cwd, TEMP: cwd, TMP: cwd, XDG_CONFIG_HOME: cwd, XDG_CACHE_HOME: cwd, RAYON_NUM_THREADS: "4" };
  const config = { ...options, cwd, env };
  if (process.platform === "linux") {
    const at = args.indexOf("--project");
    const project = at >= 0 ? [args[at + 1]] : [];
    return run(binaries.guard, ["--cli", cwd, filmcraft, ...project, ...inputs, "--", binaries.filmcraft, ...args], config);
  }
  if (process.platform === "darwin") {
    const policy = '(version 1)(allow default)(deny network*)(deny file-write*)(allow file-write* (subpath (param "STAGE")))';
    return run("/usr/bin/sandbox-exec", ["-D", "STAGE=" + cwd, "-p", policy, binaries.filmcraft, ...args], config);
  }
  return run(binaries.filmcraft, args, config);
}

export function run(file: string, args: string[], options: Options = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const cancelled = new EditorError("CANCELLED", "任务已取消");
    if (options.signal?.aborted) return reject(cancelled);
    const child = spawn(file, args, {
      shell: false, windowsHide: true, cwd: options.cwd,
      env: { ...childEnvironment(), ...options.env, ...(options.parentPipe && { AVE_PARENT_PIPE: "1" }) }, stdio: "pipe",
    });
    const chunks: Buffer[] = [];
    let failure: EditorError | undefined;
    let size = 0;
    const stop = (error: EditorError) => {
      failure ??= error;
      child.kill("SIGKILL");
    };
    const abort = () => stop(cancelled);
    const timer = setTimeout(() => stop(new EditorError("WORKER_FAILED", "执行引擎超时")), options.timeout ?? 120_000);
    options.signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      if (failure) return;
      if (options.onOutput) {
        try { options.onOutput(chunk); }
        catch (error) {
          stop(error instanceof EditorError ? error : new EditorError("WORKER_FAILED", "执行引擎输出无效"));
        }
        return;
      }
      size += chunk.length;
      if (size > (options.limit ?? 32 * 1024 * 1024)) {
        stop(new EditorError("RESOURCE_EXHAUSTED", "执行引擎返回的数据过大"));
      } else chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => options.onErrorOutput?.(chunk.toString()));
    child.on("error", () => { failure ??= new EditorError("CAPABILITY_UNAVAILABLE", "执行引擎不可用，请检查本机安装"); });
    child.once("close", (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      if (failure) reject(failure);
      else if (file === binaries.guard && code !== null && code >= 64 && code <= 71)
        reject(new EditorError("CAPABILITY_UNAVAILABLE", "FilmCraft 隔离程序不可用，请重新准备引擎并检查系统支持"));
      else if (code === options.resourceLimitExitCode)
        reject(new EditorError("RESOURCE_EXHAUSTED", "内存或显存余量不足，已停止本地模型", true));
      else if (code !== 0) reject(new EditorError("WORKER_FAILED", "执行引擎返回失败，未发布结果"));
      else resolve(Buffer.concat(chunks));
    });
    child.stdin.on("error", () => { /* Child exit status is authoritative. */ });
    // For local inference this pipe also acts as a lease. It closes on
    // parent death even when the daemon cannot run its shutdown handlers.
    if (options.parentPipe) child.stdin.write(options.input + "\n");
    else child.stdin.end(options.input);
  });
}
