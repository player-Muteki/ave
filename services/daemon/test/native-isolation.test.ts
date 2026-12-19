/**
 * P7: the native media processes run under filesystem isolation.
 *
 * The plan requires the new execution process to keep the isolation the old one
 * had. FFmpeg is the only program the native chain runs, and a decoder reads
 * whatever file it is handed and writes wherever it is told, so a container
 * that carries a path the arguments did not name must not be able to reach it.
 *
 * These checks run the real isolation program against the real toolchain and
 * look at what actually happened: a declared input is readable, the stage is
 * writable, and anything else is refused.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isolationAvailable, mediaProgram, runIsolated } from "../src/native/isolated.js";

const directories: string[] = [];
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ave-isolation-"));
  directories.push(root);
});

afterEach(async () => {
  while (directories.length) await rm(directories.pop()!, { recursive: true, force: true });
});

/** A one-frame picture, so a run really decodes and encodes something. */
const PICTURE = ["-f", "lavfi", "-i", "color=c=red:s=16x16:d=0.1", "-frames:v", "1"];

describe("a native media process is bounded", () => {
  it("reads a declared input and writes into its stage", async () => {
    const stage = join(root, "stage");
    const outside = join(root, "outside");
    await mkdir(stage, { recursive: true });
    await mkdir(outside, { recursive: true });
    const input = join(root, "input.txt");
    await writeFile(input, "declared");

    const result = await runIsolated({
      program: "ffmpeg", stage, inputs: [input],
      args: ["-nostdin", "-v", "error", ...PICTURE, "-y", join(stage, "frame.png")],
    });
    // The run really produced a picture inside the stage.
    expect((await readFile(join(stage, "frame.png"))).byteLength).toBeGreaterThan(0);
    // What the run was actually given is reported, not assumed.
    expect(result.isolation.stage).toBe(stage);
    expect(result.isolation.isolated).toBe(isolationAvailable());
  }, 120_000);

  it("cannot write outside its stage", async () => {
    const stage = join(root, "stage");
    const outside = join(root, "outside");
    await mkdir(stage, { recursive: true });
    await mkdir(outside, { recursive: true });
    const input = join(root, "input.txt");
    await writeFile(input, "declared");

    const escaped = join(outside, "escaped.png");
    const outcome = await runIsolated({
      program: "ffmpeg", stage, inputs: [input],
      args: ["-nostdin", "-v", "error", ...PICTURE, "-y", escaped],
    }).then(() => "written", error => String(error.message));
    if (isolationAvailable()) {
      // On a machine with the isolation program the write must not happen.
      expect(outcome).not.toBe("written");
      await expect(readFile(escaped)).rejects.toThrow();
    } else {
      // Without the program the boundary is not there, and the result says so
      // rather than letting a caller assume one.
      expect(outcome).toBe("written");
    }
  }, 120_000);

  it("cannot read a media file it was not given", async () => {
    const stage = join(root, "stage");
    await mkdir(stage, { recursive: true });
    const declared = join(root, "declared.txt");
    await writeFile(declared, "declared");

    // A real media file the process was not given. A text file would prove
    // nothing: ffprobe refuses one whatever the boundary is. It is produced
    // here rather than committed, because media never belongs in the repository.
    const secret = join(root, "secret.mov");
    await new Promise<void>((resolve, reject) => {
      const child = spawn("ffmpeg", [
        "-nostdin", "-v", "error",
        "-f", "lavfi", "-i", "color=c=blue:s=32x32:d=0.2", "-frames:v", "1", "-y", secret,
      ], { stdio: "ignore" });
      child.on("error", reject);
      child.on("close", code => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}`))));
    });

    const outcome = await runIsolated({
      program: "ffprobe", stage, inputs: [declared],
      args: ["-v", "error", "-show_format", "-of", "json", secret],
    }).then(result => result.output.toString(), error => `refused: ${String(error.message)}`);
    if (isolationAvailable()) {
      // The undeclared file must not be read at all.
      expect(outcome.startsWith("refused:")).toBe(true);
      expect(outcome).not.toContain("mov");
    } else {
      // Without the boundary the file is read, and the difference is visible
      // rather than hidden behind an assertion that happens to hold either way.
      expect(outcome).toContain("format_name");
    }
  }, 120_000);

  it("selects a packaged ELF and its private libraries without using a shell wrapper", async () => {
    const packageRoot = join(root, "packaged");
    const wrapper = join(packageRoot, "bin", "ffmpeg");
    const executable = join(packageRoot, "libexec", "ffmpeg");
    const library = join(packageRoot, "lib");
    await mkdir(join(packageRoot, "bin"), { recursive: true });
    await writeFile(wrapper, "#!/bin/sh\n");
    expect(mediaProgram(wrapper)).toEqual({ file: wrapper });

    await mkdir(join(packageRoot, "libexec"), { recursive: true });
    await writeFile(executable, "real ELF placeholder");
    expect(() => mediaProgram(wrapper)).toThrow(/运行库不完整/);
    await mkdir(library, { recursive: true });
    expect(mediaProgram(wrapper)).toEqual({ file: executable, library });
  });

  it("refuses a relative stage or input rather than resolving it", async () => {
    // A relative path would be resolved against whatever the process happens to
    // have as its working directory, which is never what the caller meant.
    await expect(runIsolated({
      program: "ffmpeg", stage: "relative/stage", inputs: ["/absolute.txt"], args: [],
    })).rejects.toThrow(/绝对路径/);
    await expect(runIsolated({
      program: "ffmpeg", stage: "/absolute/stage", inputs: ["relative.txt"], args: [],
    })).rejects.toThrow(/绝对路径/);
  });
});
