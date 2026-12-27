import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EditorError } from "@ave/contracts";

export const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const tools = resolve(process.env.AVE_ENGINE_DIR ?? join(repository, ".tools"));
const engineLock = JSON.parse(readFileSync(join(repository, "research/engines.json"), "utf8")) as {
  readonly ffmpeg: string;
  readonly pixelweave: string;
};
const executable = (name: string) => process.platform === "win32" ? name + ".exe" : name;

/** Only the independent programs used by the native media runtime. */
export const binaries = {
  guard: join(tools, executable("ave-guard")),
  ffmpeg: join(tools, `ffmpeg-${engineLock.ffmpeg}`, "bin", executable("ffmpeg")),
  ffprobe: join(tools, `ffmpeg-${engineLock.ffmpeg}`, "bin", executable("ffprobe")),
  pixelweave: join(tools, `pixelweave-${engineLock.pixelweave}`, "bin", executable("pixelweave")),
};

export const pixelweaveResources = join(
  tools, `pixelweave-${engineLock.pixelweave}`, "share", "pixelweave",
);

export function childEnvironment() {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG", "XDG_RUNTIME_DIR", "DISPLAY", "WAYLAND_DISPLAY"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

export type Options = {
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

/** Run one explicit executable with structured arguments and no shell. */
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
        reject(new EditorError("CAPABILITY_UNAVAILABLE", "AVE 隔离程序不可用，请重新准备引擎并检查系统支持"));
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
