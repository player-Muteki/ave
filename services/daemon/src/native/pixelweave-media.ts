/** Standalone convert/render jobs with daemon-owned inputs and staged outputs. */
import { constants } from "node:fs";
import { chmod, copyFile, lstat, open } from "node:fs/promises";
import { basename, join } from "node:path";
import { sha256File, type ContentAddressedStore } from "@ave/cas";
import { editorFailure } from "@ave/contracts";
import { probe as probeMedia } from "../media.js";
import type { Staging } from "./staging.js";
import { callPixelweaveTool } from "./pixelweave-mcp.js";
import type { Isolation } from "./isolated.js";

export type PixelweaveMediaTool = "convert" | "render";

async function sniff(file: string): Promise<"png" | "jpg" | "svg" | "svgz"> {
  const handle = await open(file, "r");
  const bytes = Buffer.alloc(512);
  let count: number;
  try {
    count = (await handle.read(bytes, 0, bytes.length, 0)).bytesRead;
  } finally {
    await handle.close();
  }
  const data = bytes.subarray(0, count);
  if (data.length >= 8 && data.subarray(0, 8).toString("binary") === "\x89PNG\r\n\x1a\n") return "png";
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xd8) return "jpg";
  if (data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b) return "svgz";
  const text = data.toString("utf8").trimStart();
  if (text.startsWith("<svg") || text.startsWith("<?xml") || text.startsWith("<!DOCTYPE svg")) return "svg";
  editorFailure("INVALID_ARGUMENT", "PixelWeave 仅接受 PNG、JPEG、SVG 或 SVGZ 输入");
}

async function copyInput(source: string, stage: string, name: string, sha256: string): Promise<string> {
  const info = await lstat(source).catch(() => null);
  if (!info?.isFile() || info.size > 64 * 1024 * 1024) {
    editorFailure("INVALID_ARGUMENT", "PixelWeave 输入不存在或超过 64 MiB");
  }
  const format = await sniff(source);
  const file = join(stage, `${name}.${format}`);
  await copyFile(source, file, constants.COPYFILE_EXCL);
  await chmod(file, 0o444);
  if (await sha256File(file) !== sha256) {
    editorFailure("ARTIFACT_HASH_MISMATCH", "PixelWeave 暂存输入校验失败");
  }
  return file;
}

export interface MediaToolOptions {
  readonly tool: PixelweaveMediaTool;
  readonly executable: string;
  readonly resources: string;
  readonly staging: Staging;
  readonly cas: ContentAddressedStore;
  readonly source: string;
  readonly sourceSha256: string;
  /** Required for render: an independent PNG reference already in the project. */
  readonly reference?: string;
  readonly referenceSha256?: string;
  readonly maxDimension: number;
  readonly requestId: string;
  readonly signal: AbortSignal;
}

/** Run one standalone tool and import its output only after all checks pass. */
export async function runPixelweaveMediaTool(options: MediaToolOptions) {
  const directory = await options.staging.create("inspect");
  try {
    const input = await copyInput(options.source, directory, "input", options.sourceSha256);
    const format = basename(input).split(".").pop()!;
    if (options.tool === "convert" && format !== "png") {
      editorFailure("CAPABILITY_UNAVAILABLE", "当前 convert 只实测 PNG 输入");
    }
    if (options.tool === "render" && format !== "svg") {
      editorFailure("CAPABILITY_UNAVAILABLE", "当前 render 只实测 SVG 输入");
    }
    if (format === "png" || format === "jpg") {
      const media = await probeMedia(input, options.signal);
      if (media.width < 1 || media.height < 1 ||
          media.width > options.maxDimension || media.height > options.maxDimension) {
        editorFailure("CAPABILITY_UNAVAILABLE", "输入图像超过已实测尺寸上限");
      }
    }
    let reference: string | undefined;
    if (options.tool === "render") {
      if (!options.reference || !options.referenceSha256) {
        editorFailure("INVALID_ARGUMENT", "render 必须提供工程内的独立 PNG 参考");
      }
      reference = await copyInput(options.reference, directory, "reference", options.referenceSha256);
      if (!reference.endsWith(".png")) {
        editorFailure("INVALID_ARGUMENT", "render 的独立参考必须是 PNG");
      }
    }
    const inputs = [input, ...(reference ? [reference] : []), options.resources];
    const outputName = options.tool === "convert" ? "converted.svg" : "rendered.png";
    const common = {
      executable: options.executable,
      stage: directory,
      inputs,
      signal: options.signal,
    };
    const converted = await callPixelweaveTool({
      ...common,
      tool: options.tool,
      arguments: options.tool === "convert"
        ? { input: basename(input), output: outputName, mode: "spans", force: false }
        : { input: basename(input), output: outputName, force: false },
    });
    const output = join(directory, outputName);
    const info = await lstat(output).catch(() => null);
    if (!info?.isFile() || info.size > 64 * 1024 * 1024) {
      editorFailure("QA_FAILED", "PixelWeave 没有产出有界的交付文件");
    }
    if (await sha256File(input) !== options.sourceSha256) {
      editorFailure("ARTIFACT_HASH_MISMATCH", "PixelWeave 作业修改了输入");
    }
    let audit: unknown;
    let isolation: Isolation = converted.isolation;
    let size: [number, number] | undefined;
    if (options.tool === "render") {
      const media = await probeMedia(output, options.signal);
      size = [media.width, media.height];
      if (media.width < 1 || media.height < 1 ||
          media.width > options.maxDimension || media.height > options.maxDimension) {
        editorFailure("QA_FAILED", "render 输出超过已实测尺寸上限");
      }
      const audited = await callPixelweaveTool({
        ...common,
        tool: "audit",
        arguments: { file: outputName, reference: basename(reference!) },
      });
      isolation = audited.isolation;
      audit = audited.report;
      if ((audit as { status?: string }).status !== "passed") {
        editorFailure("QA_FAILED", "render 输出未通过独立参考审计");
      }
    }
    const blob = await options.cas.importFile(
      output, options.tool === "convert" ? "image/svg+xml" : "image/png",
    );
    return {
      blob,
      report: converted.report,
      ...(audit !== undefined ? { audit } : {}),
      isolated: isolation.isolated,
      ...(size ? { size } : {}),
    };
  } finally {
    await options.staging.release(directory);
  }
}
