import { copyFile, lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { editorFailure } from "@ave/contracts";
import { binaries, repository, run } from "./process.js";
import { mediaInput } from "./media.js";

export async function executePython(stage: string, code: string, files: string[], signal?: AbortSignal) {
  if (process.platform !== "darwin" || process.arch !== "arm64")
    editorFailure("CAPABILITY_UNAVAILABLE", "Python 沙箱仅支持 Apple Silicon");
  if (!code.trim() || Buffer.byteLength(code) > 262144 || files.length > 8)
    editorFailure("INVALID_ARGUMENT", "请缩短脚本或减少输入");
  const rt = await realpath(join(repository, ".tools/python-runtime"));
  const exe = join(rt, "bin/python3.12");
  const cwd = await realpath(stage);
  const output = join(cwd, "result.mp4");
  const inputs: string[] = [];
  for (const file of files) {
    signal?.throwIfAborted();
    const name = "input-" + inputs.length;
    await copyFile(file, join(cwd, name));
    inputs.push(name);
  }
  let errors = "";
  const log = await run("/usr/bin/sandbox-exec", [
    "-D", "RT=" + rt, "-D", "EXE=" + exe, "-D", "JOB=" + cwd, "-D", "OUTPUT=" + output,
    "-f", join(rt, "profile.sb"), exe, "-IBS", join(rt, "run.py"),
  ], { cwd, signal, input: JSON.stringify({ code, inputs }), timeout: 120000, limit: 16384,
    env: { HOME: cwd, PATH: "", TMPDIR: cwd, OPENBLAS_NUM_THREADS: "2" },
    onErrorOutput: chunk => { errors = (errors + chunk).slice(-2048); },
  }).catch(error => {
    if (errors && !signal?.aborted) editorFailure("WORKER_FAILED", errors.replaceAll(rt, "<runtime>").replaceAll(cwd, "<job>"));
    throw error;
  });
  const stdout = log.toString();
  const stat = await lstat(output).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!stat) return { stdout };
  if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > 512 * 1024 ** 2)
    editorFailure("QA_FAILED", "Python 输出无效");
  const file = join(cwd, "verified.mp4");
  await run(binaries.ffmpeg, ["-nostdin", "-v", "error", "-xerror", ...mediaInput,
    "-f", "mov", "-i", output, "-map", "0:v:0", "-map", "0:a:0?", "-map_metadata", "-1",
    "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2", "-c:v", "libx264", "-pix_fmt", "yuv420p",
    "-threads", "2", "-c:a", "aac", file], { signal });
  return { stdout, file };
}
