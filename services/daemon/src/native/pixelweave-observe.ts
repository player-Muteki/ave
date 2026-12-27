/** Read-only MCP observe against a disposable import of an AVE-owned PNG. */
import { constants } from "node:fs";
import { chmod, copyFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { sha256File } from "@ave/cas";
import { editorFailure } from "@ave/contracts";
import { runIsolated, type Isolation } from "./isolated.js";
import { callPixelweaveTool } from "./pixelweave-mcp.js";
import type { Staging } from "./staging.js";

const StatusSchema = z.looseObject({ status: z.string() });

function report(output: Uint8Array, operation: string) {
  try {
    return StatusSchema.parse(JSON.parse(Buffer.from(output).toString("utf8")));
  } catch {
    editorFailure("WORKER_FAILED", `PixelWeave ${operation} 返回了无效报告`);
  }
}

export interface ObserveJobOptions {
  readonly executable: string;
  readonly resources: string;
  readonly staging: Staging;
  readonly source: string;
  readonly sourceSha256: string;
  readonly view: Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
}

/** Import only into a disposable stage; no AVE or upstream ledger persists. */
export async function runPixelweaveObservation(options: ObserveJobOptions): Promise<{
  report: unknown;
  isolation: Isolation;
}> {
  const directory = await options.staging.create("inspect");
  try {
    const source = join(directory, "source.png");
    await copyFile(options.source, source, constants.COPYFILE_EXCL);
    await chmod(source, 0o444);
    if (await sha256File(source) !== options.sourceSha256) {
      editorFailure("ARTIFACT_HASH_MISMATCH", "PixelWeave observe 暂存源图校验失败");
    }
    const inputs = [source, options.resources];
    const run = async (args: string[]) => {
      const result = await runIsolated({
        program: "pixelweave",
        programPath: options.executable,
        stage: directory,
        inputs,
        args,
        input: "",
        signal: options.signal,
        timeout: 120_000,
        limit: 8 << 20,
      });
      return result.output;
    };
    const imported = report(await run([
      "import", source, "--project", join(directory, "ave"),
    ]), "import");
    if (imported.status !== "ok") editorFailure("WORKER_FAILED", "PixelWeave observe 导入失败");
    const state = report(await run(["show", "--project", join(directory, "ave")]), "show") as {
      revision?: unknown;
      project?: unknown;
      sourceSha256?: unknown;
    };
    if (state.sourceSha256 !== options.sourceSha256) {
      editorFailure("ARTIFACT_HASH_MISMATCH", "PixelWeave observe 导入了不同的源图");
    }
    const project = typeof state.project === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(state.project)
      ? state.project : "ave";
    const observed = await callPixelweaveTool({
      executable: options.executable,
      stage: directory,
      inputs,
      signal: options.signal,
      tool: "observe",
      arguments: { project, view: options.view },
    });
    if (await sha256File(source) !== options.sourceSha256) {
      editorFailure("ARTIFACT_HASH_MISMATCH", "PixelWeave observe 修改了源图");
    }
    return { report: observed.report, isolation: observed.isolation };
  } finally {
    await options.staging.release(directory);
  }
}
