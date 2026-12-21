/**
 * The Pixelweave adapter.
 *
 * Pixelweave's protocol is its own and keeps changing. None of it appears in
 * the AVE client protocol or in the model's tool schema: this module translates
 * between AVE's vocabulary and the vendored runtime, and it is the only place
 * that knows Pixelweave's field names.
 *
 * Capabilities are probed, never assumed. A feature this adapter has not
 * exercised is reported as unavailable rather than offered and failed later,
 * because a tool that claims an ability it does not have costs a user a
 * render.
 */
import { existsSync } from "node:fs";
import { z } from "zod";
import { editorFailure } from "@ave/contracts";
import { run } from "../runtime.js";

/** What AVE asks the adapter to do. Pixelweave's vocabulary stays inside. */
export type PixelweaveOperation =
  | "capabilities"
  | "observe"
  | "draft"
  | "prepare"
  | "commit"
  | "verify"
  | "convert"
  | "render"
  | "audit";

/** Operations that never write a project ledger. */
const READ_ONLY: ReadonlySet<PixelweaveOperation> = new Set<PixelweaveOperation>([
  "capabilities", "observe", "verify", "audit",
]);

export function isReadOnly(operation: string): boolean {
  return READ_ONLY.has(operation as PixelweaveOperation);
}

/** A rectangle in the source's own pixel space. */
export interface Bounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** What the adapter has actually confirmed about the private runtime. */
export interface Capabilities {
  /** False when the executable is missing, too old, or failed to answer. */
  readonly available: boolean;
  /** The upstream version, when the executable answered. */
  readonly version?: string;
  /** The full private package version, including the AVE suffix. */
  readonly packageVersion?: string;
  /** The contract this adapter knows how to speak. */
  readonly contract?: string;
  /** Operations this adapter has exercised against this version. */
  readonly operations: readonly PixelweaveOperation[];
  /** Output precisions the adapter has confirmed. */
  readonly precisions: readonly string[];
  /** The largest image the adapter has confirmed, in pixels per side. */
  readonly maxDimension?: number;
  /** Why it is unavailable, when it is. */
  readonly reason?: string;
  /** The phase sequence the contract requires before a commit. */
  readonly phases: readonly string[];
  /** Whether the host must authorize before a commit. */
  readonly hostAuthorization: boolean;
  /** Whether the sibling can audit a file against a reference on its own. */
  readonly independentAudit: boolean;
}

/** Options that decide where the private runtime is and how it is reached. */
export interface ProbeOptions {
  /** Path to the executable. A caller never supplies this; the daemon does. */
  readonly executable: string;
  readonly timeoutMs?: number;
}

/**
 * Probe what the runtime can do. Missing executables, unknown versions and
 * failed invocations all produce an unavailable result with a reason.
 */
export async function probeCapabilities(options: ProbeOptions): Promise<Capabilities> {
  const base: Capabilities = {
    available: false,
    operations: [],
    precisions: [],
    phases: [],
    hostAuthorization: false,
    independentAudit: false,
  };
  if (!existsSync(options.executable)) {
    return { ...base, reason: "PixelWeave 可执行文件不存在" };
  }
  try {
    const text = (await run(options.executable, ["--version"], {
      timeout: options.timeoutMs ?? 10_000,
      limit: 1 << 20,
    })).toString("utf8").trim();
    const match = /^pixelweave\s+(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(text);
    if (!match) {
      return { ...base, reason: `无法识别的版本输出：${text.slice(0, 120)}` };
    }
    const packageVersion = match[1]!;
    const version = packageVersion.split("-", 1)[0]!;
    if (version !== "0.4.1") {
      return { ...base, version, packageVersion, reason: `未实测版本 ${version}，适配器只确认 0.4.1` };
    }
    const help = (await run(options.executable, ["--help"], {
      timeout: options.timeoutMs ?? 10_000,
      limit: 1 << 20,
    })).toString("utf8");
    const missing = ["import", "mask", "show", "edit", "authorize"]
      .filter(command => !new RegExp(`\\b${command}\\b`).test(help));
    if (missing.length) {
      return { ...base, version, packageVersion, reason: `PixelWeave 缺少所需命令：${missing.join(", ")}` };
    }
    return {
      available: true,
      version,
      packageVersion,
      // Each advertised operation has positive and negative AVE integration
      // evidence against this private runtime. Anything else stays deny-by-default.
      contract: "pixelweave/direct-edit/0.4",
      operations: [
        "capabilities", "observe", "draft", "prepare", "commit",
        "verify", "convert", "render", "audit",
      ],
      precisions: ["srgb8-derived"],
      // Bounded by the real 1024x768 private-runtime service test. Larger
      // inputs remain refused until separate positive and negative evidence.
      maxDimension: 1024,
      phases: ["draft", "prepare", "commit"],
      hostAuthorization: true,
      independentAudit: true,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/ENOENT|not found/i.test(message)) {
      return { ...base, reason: "PixelWeave 可执行文件不存在" };
    }
    return { ...base, reason: `探测失败：${message.slice(0, 200)}` };
  }
}

/** What a caller may ask for, in AVE's own words. */
export interface EditRequest {
  /** The content hash of the source image. */
  readonly sourceSha256: string;
  /** The project revision this edit is based on. */
  readonly revision: string;
  /** The source moment, as a frame index. */
  readonly frame: number;
  /** The area the edit may change, in the source's pixel space. */
  readonly bounds: Bounds;
  /** What the user asked for, in words. */
  readonly intent: string;
  /** Precision to deliver. Only values the probe confirmed are accepted. */
  readonly precision?: string;
}

const BoundsSchema = z.strictObject({
  x: z.int().nonnegative(),
  y: z.int().nonnegative(),
  width: z.int().positive(),
  height: z.int().positive(),
});

export const EditRequestSchema = z.strictObject({
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  revision: z.string().min(1).max(128),
  frame: z.int().nonnegative(),
  bounds: BoundsSchema,
  intent: z.string().min(1).max(512),
  precision: z.enum(["srgb8-derived", "srgb8-exact", "native"]).optional(),
});

/**
 * Check a request against what the adapter confirmed.
 *
 * A precision or operation the probe did not confirm is refused. This is what
 * keeps an untested capability from being offered and then failing inside a
 * render the user is waiting for.
 */
export function assertSupported(request: EditRequest, capabilities: Capabilities): void {
  if (!capabilities.available) {
    editorFailure("CAPABILITY_UNAVAILABLE", capabilities.reason ?? "PixelWeave 不可用");
  }
  if (request.precision && !capabilities.precisions.includes(request.precision)) {
    editorFailure("CAPABILITY_UNAVAILABLE", `未实测的精度 ${request.precision}`);
  }
  if (capabilities.maxDimension !== undefined) {
    const longest = Math.max(request.bounds.width, request.bounds.height);
    if (longest > capabilities.maxDimension) {
      editorFailure("CAPABILITY_UNAVAILABLE", `选区 ${longest} 像素超过已确认的上限 ${capabilities.maxDimension}`);
    }
  }
}
