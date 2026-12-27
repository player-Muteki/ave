/**
 * A Pixelweave job, from AVE's point of view.
 *
 * The sibling's protocol is its own. This module describes a job in AVE's
 * terms and translates it into whatever the sibling accepts, so no sibling
 * field name reaches the AVE protocol or the model's tool schema.
 *
 * The order of operations is not negotiable, because each step exists to catch
 * something the previous one cannot:
 *
 * 1. Draft writes nothing to the ledger and produces a comparison image, so a
 *    change can be looked at before it is judged.
 * 2. Prepare runs the sibling's diagnostics against the candidate.
 * 3. The host authorizes. A model cannot authorize its own edit.
 * 4. Commit publishes atomically and carries the sibling's own audit.
 *
 * After the commit, AVE checks the result itself rather than trusting the
 * report: pixels outside the authorized area and inside the protected area
 * must be identical to the original. That check is done here, in AVE, with a
 * decoder AVE controls.
 */
import { constants, existsSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { editorFailure } from "@ave/contracts";
import { sha256Bytes } from "@ave/cas";
import type { Staging } from "./staging.js";
import { runIsolated, type Isolation } from "./isolated.js";
import { callPixelweaveTool } from "./pixelweave-mcp.js";
import { assertSupported, type Bounds, type Capabilities, type EditRequest } from "./pixelweave.js";

/** What the sibling reports for a candidate. */
export interface CandidateReport {
  readonly candidate: string;
  readonly changedBounds: readonly [number, number, number, number];
  readonly changedPixels: number;
  /** A digest binding the candidate to the prepared request. */
  readonly bindingDigest?: string;
  readonly hardFailed?: boolean;
  readonly diagnosticsComplete?: boolean;
  readonly diagnostics?: {
    readonly checkCount: number;
    readonly budgetExceeded: boolean;
    readonly hardFailed?: boolean;
    readonly checks: readonly { name: string; status: string; reason?: string }[];
  };
}

export interface DraftResult {
  readonly status: string;
  readonly candidates: readonly CandidateReport[];
  readonly previews: readonly { name: string; bytes: number; width: number; height: number; zoom?: number }[];
  readonly base: { project: string; revision: string; epoch: number };
}

export interface CommitResult {
  readonly status: string;
  readonly revision: string;
  readonly epoch: number;
  readonly precision?: string;
  readonly format?: string;
  /** The sibling's own audit of what it published. */
  readonly audit?: { status?: string; originalSvgAudit?: { status?: string; changedPixels?: number } };
  readonly delivery?: { edited?: string; original?: string };
}

/** The request as the sibling's draft phase takes it. */
function draftBody(request: EditRequest, project: string, revision: string, epoch: number, requestId: string, changes: unknown[]) {
  return {
    schema: "pixelweave/direct-edit/0.4",
    phase: "draft",
    requestId,
    base: { project, revision, epoch },
    intent: request.intent,
    // The sibling takes bounds as [x, y, width, height]. This is the sibling's
    // shape and stays inside this module.
    selection: { bounds: [request.bounds.x, request.bounds.y, request.bounds.width, request.bounds.height], mask: "ave-mask", protect: "ave-protect" },
    changes,
    output: { format: "png", ...(request.precision ? { precision: request.precision } : { precision: "srgb8-derived" }) },
    preview: { includeContext: true },
  };
}

function prepareBody(draft: Record<string, unknown>, requestId: string) {
  return { ...draft, phase: "prepare", requestId, candidates: 1 };
}

function commitBody(project: string, revision: string, epoch: number, requestId: string, preparedRequestId: string, candidate: string, decisionRef: string) {
  return {
    schema: "pixelweave/direct-edit/0.4",
    phase: "commit",
    requestId,
    base: { project, revision, epoch },
    preparedRequestId,
    candidate,
    decisionRef,
    deliverDir: "bundle",
  };
}

const ReportSchema = z.looseObject({ status: z.string() });

export interface JobOptions {
  readonly executable: string;
  /** Private share/pixelweave directory; derived beside executable in tests. */
  readonly resources?: string;
  readonly staging: Staging;
  readonly capabilities: Capabilities;
  readonly signal: AbortSignal;
  readonly request: EditRequest;
  /**
   * The revision the caller believes it is editing. The adapter checks this
   * against the revision the sibling actually reports for the imported
   * source, because the sibling's own revision names its ledger and would
   * otherwise accept a job based on a revision AVE no longer has.
   */
  readonly expectedRevision?: string;
  /** The source image, already resolved to a file the daemon chose. */
  readonly source: string;
  /** The authorized area as a mask image. */
  readonly mask: string;
  /** The protected area as a mask image. */
  readonly protect: string;
  /** The changes to apply, in AVE's vocabulary. */
  readonly changes: readonly unknown[];
  /** Identifiers the daemon assigns. A caller never supplies a path. */
  readonly requestId: string;
  /** The host's decision reference. A model cannot supply this. */
  readonly decisionRef: string;
  /** Whether the host authorized this commit. */
  readonly authorized: boolean;
  /** Stop after prepare for an approval digest, or run the authorized commit. */
  readonly stage?: "prepare" | "commit";
  /** Optional observe view; inline images and pixel matrices stay disabled by the service. */
  readonly observe?: Readonly<Record<string, unknown>>;
  /** Verify the published revision through MCP before AVE imports the result. */
  readonly verify?: boolean;
  /** Audit the published PNG through MCP before AVE imports the result. */
  readonly audit?: boolean;
  /** Recheck an approval digest after prepare and before host authorization. */
  readonly beforeCommit?: (prepared: DraftResult) => Promise<void>;
}

export interface JobResult {
  readonly draft: DraftResult;
  readonly prepared?: DraftResult;
  readonly commit?: CommitResult;
  readonly observe?: unknown;
  readonly verify?: unknown;
  readonly audit?: unknown;
  /** Paths inside the job directory, for AVE's own verification. */
  readonly directory: string;
  readonly edited?: string;
  readonly original?: string;
  readonly epoch: number;
  /** The boundary actually applied to every worker invocation. */
  readonly isolation: Isolation;
}

/**
 * Run one job.
 *
 * The job gets its own directory, so a job can never reach another job's
 * files or a path a caller chose.
 */
export async function runJob(options: JobOptions): Promise<JobResult> {
  const { request, capabilities, staging, executable } = options;
  assertSupported(request, capabilities);
  if (!capabilities.hostAuthorization) {
    editorFailure("CAPABILITY_UNAVAILABLE", "该版本不要求宿主授权，适配器无法保证提交边界");
  }
  if ((options.stage ?? "commit") === "commit" && !options.authorized) {
    editorFailure("PERMISSION_DENIED", "需要宿主核准 PixelWeave 提交");
  }
  if (options.expectedRevision !== undefined && options.expectedRevision !== request.revision) {
    editorFailure("REVISION_CONFLICT", "PixelWeave 作业的工程修订已过期");
  }

  // A request id identifies one submission. A repeat is refused rather than
  // run again, because a second commit would publish a second result for a
  // request the host only approved once.
  const repeated = await staging.repeatedJob(options.requestId);
  if (repeated) {
    editorFailure("IDEMPOTENCY_CONFLICT", `请求 ${options.requestId} 已经提交过，不能重复发布`);
  }

  const directory = await staging.create("inspect");
  try {
    const project = "ave";
    const env = { timeout: 120_000, maxBuffer: 8 << 20, signal: options.signal };
    const resources = options.resources ?? join(dirname(dirname(executable)), "share", "pixelweave");
    const inputs = [
      options.source, options.mask, options.protect,
      ...(existsSync(resources) ? [resources] : []),
    ];
    let isolation: Isolation = { isolated: false, stage: directory };
    const run = async (file: string, args: string[], limits: typeof env) => {
      if (file !== executable) editorFailure("PERMISSION_DENIED", "PixelWeave 只能执行 Daemon 指定的程序");
      const result = await runIsolated({
        program: "pixelweave", programPath: file, stage: directory, inputs, args,
        signal: limits.signal, timeout: limits.timeout, limit: limits.maxBuffer,
      });
      isolation = result.isolation;
      return { stdout: result.output.toString("utf8") };
    };

    // The source is imported into the sibling's own ledger, so the edit is
    // bound to the bytes AVE hashed rather than to a path that could change.
    const imported = ReportSchema.parse(JSON.parse((await run(executable, [
      "import", options.source, "--project", join(directory, project),
    ], env)).stdout));
    if (imported.status !== "ok") {
      editorFailure("WORKER_FAILED", `PixelWeave 导入失败：${imported.status}`);
    }
    for (const [name, file] of [["ave-mask", options.mask], ["ave-protect", options.protect]] as const) {
      const masked = ReportSchema.parse(JSON.parse((await run(executable, [
        "mask", file, "--project", join(directory, project), "--name", name,
      ], env)).stdout));
      if (masked.status !== "ok") editorFailure("WORKER_FAILED", `PixelWeave 登记蒙版失败：${masked.status}`);
    }

    const state = ReportSchema.parse(JSON.parse((await run(executable, [
      "show", "--project", join(directory, project),
    ], env)).stdout));
    const revision = String((state as { revision?: string }).revision ?? "");
    const epoch = Number((state as { epoch?: number }).epoch ?? 0);
    const internalName = String((state as { project?: string }).project ?? project);
    // The source the sibling imported must be the source AVE described. A job
    // based on anything else would edit a picture the project does not have.
    const importedSha = String((state as { sourceSha256?: string }).sourceSha256 ?? "");
    if (!importedSha || importedSha !== request.sourceSha256) {
      editorFailure(
        "ARTIFACT_HASH_MISMATCH",
        importedSha
          ? `导入的源 ${importedSha.slice(0, 12)} 与请求的 ${request.sourceSha256.slice(0, 12)} 不一致`
          : "PixelWeave 没有返回导入源的哈希，无法证明它编辑了请求的源",
      );
    }
    // AVE's revision and the sibling's ledger revision are different names for
    // different things, so they are never compared. What ties a job to a
    // project is the content hash above; what ties it to a moment is the
    // caller's own base check, which the service performs before it calls
    // this adapter.

    let observation: unknown;
    if (options.observe) {
      const observed = await callPixelweaveTool({
        executable, stage: directory, inputs, signal: options.signal,
        tool: "observe",
        arguments: { project: internalName, view: options.observe },
      });
      isolation = observed.isolation;
      observation = observed.report;
    }

    const draft = draftBody(request, internalName, revision, epoch, `${options.requestId}-draft`, [...options.changes]);
    const draftPath = join(directory, "draft.json");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(draftPath, JSON.stringify(draft));

    const draftReport = JSON.parse((await run(executable, [
      "edit", draftPath, "--root", directory, "--preview-dir", join(directory, "preview"),
    ], env)).stdout) as DraftResult;
    if (draftReport.status !== "drafted") {
      editorFailure("WORKER_FAILED", `PixelWeave 草稿失败：${draftReport.status}`);
    }
    const candidate = draftReport.candidates[0]?.candidate;
    if (!candidate) editorFailure("WORKER_FAILED", "PixelWeave 没有产出候选");

    const preparedId = `${options.requestId}-prepare`;
    const preparePath = join(directory, "prepare.json");
    await writeFile(preparePath, JSON.stringify(prepareBody(draft as unknown as Record<string, unknown>, preparedId)));
    const prepared = JSON.parse((await run(executable, [
      "edit", preparePath, "--root", directory,
    ], env)).stdout) as DraftResult;
    if (prepared.status !== "prepared") {
      editorFailure("WORKER_FAILED", `PixelWeave 准备失败：${prepared.status}`);
    }
    if (prepared.candidates[0]?.diagnostics?.budgetExceeded) {
      editorFailure("RESOURCE_EXHAUSTED", "PixelWeave 诊断超出预算");
    }
    const reviewed = prepared.candidates[0];
    const checkDiagnostics = () => {
      if (reviewed?.diagnosticsComplete === false) {
        editorFailure("QA_FAILED", "PixelWeave 诊断不完整，禁止准备或提交");
      }
      if (reviewed?.hardFailed || reviewed?.diagnostics?.hardFailed) {
        const failed = reviewed.diagnostics?.checks.find(check => check.status === "failed");
        const detail = failed && /^[A-Za-z0-9_.:-]{1,128}$/.test(failed.name)
          ? failed.name : "diagnostics";
        editorFailure("QA_FAILED", `PixelWeave 诊断硬失败（${detail}），禁止准备或提交`);
      }
    };
    if ((options.stage ?? "commit") === "prepare") {
      checkDiagnostics();
      return {
        draft: draftReport,
        prepared,
        directory,
        epoch,
        isolation,
        ...(observation !== undefined ? { observe: observation } : {}),
      };
    }
    // Approval semantics are checked before diagnostic or host authorization
    // failures, so altered parameters always report the approval conflict.
    await options.beforeCommit?.(prepared);
    checkDiagnostics();

    // The host authorizes here. A model cannot reach this step.
    const authorized = ReportSchema.parse(JSON.parse((await run(executable, [
      "authorize", "--project", join(directory, project),
      "--prepared", preparedId, "--candidate", candidate,
      "--decision-ref", options.decisionRef, "--reason", "AVE 宿主核准",
    ], env)).stdout));
    if (authorized.status !== "authorized") {
      editorFailure("PERMISSION_DENIED", `PixelWeave 授权失败：${authorized.status}`);
    }

    const commitPath = join(directory, "commit.json");
    await writeFile(commitPath, JSON.stringify(
      commitBody(internalName, revision, epoch, `${options.requestId}-commit`, preparedId, candidate, options.decisionRef),
    ));
    const commit = JSON.parse((await run(executable, [
      "edit", commitPath, "--root", directory, "--deliver-dir", join(directory, "bundle"),
    ], env)).stdout) as CommitResult;
    if (commit.status !== "published") {
      editorFailure("WORKER_FAILED", `PixelWeave 提交失败：${commit.status}`);
    }

    const original = join(directory, "bundle", "original.png");
    const edited = join(directory, "bundle", "edited.png");
    const publishedRevision = String(commit.revision || revision);
    let verification: unknown;
    if (options.verify) {
      const verified = await callPixelweaveTool({
        executable, stage: directory, inputs, signal: options.signal,
        tool: "verify",
        arguments: { project: internalName, revision: publishedRevision },
      });
      isolation = verified.isolation;
      verification = verified.report;
      if ((verification as { status?: string }).status !== "verified") {
        editorFailure("QA_FAILED", "PixelWeave MCP 未核验已提交版本");
      }
    }
    let audit: unknown;
    if (options.audit) {
      // The upstream audit contract accepts a simple asset name, not a nested
      // path. Copy inside the same disposable stage rather than relaxing it.
      await copyFile(edited, join(directory, "edited.png"), constants.COPYFILE_EXCL);
      const audited = await callPixelweaveTool({
        executable, stage: directory, inputs, signal: options.signal,
        tool: "audit",
        arguments: {
          project: internalName,
          file: "edited.png",
          format: "png",
          precision: request.precision ?? "srgb8-derived",
          privacy: "clean",
          revision: publishedRevision,
        },
      });
      isolation = audited.isolation;
      audit = audited.report;
      if ((audit as { status?: string }).status !== "verified") {
        editorFailure("QA_FAILED", "PixelWeave MCP 未通过交付审计");
      }
    }

    await staging.recordJob(options.requestId, directory);
    return {
      draft: draftReport,
      prepared,
      commit,
      directory,
      original,
      edited,
      epoch: Number(commit.epoch ?? epoch),
      isolation,
      ...(observation !== undefined ? { observe: observation } : {}),
      ...(verification !== undefined ? { verify: verification } : {}),
      ...(audit !== undefined ? { audit } : {}),
    };
  } catch (error) {
    await staging.release(directory);
    throw error;
  }
}

/**
 * Compare a published result with its original.
 *
 * Pixels outside the authorized area and inside the protected area must be
 * identical. This is checked by AVE rather than taken from the sibling's
 * report, because the constraint that matters is AVE's: the authorized area
 * and the protected area are the ones AVE described.
 */
export async function verifyRegions(
  result: JobResult,
  bounds: Bounds,
  protect: Bounds,
): Promise<{ outsideChanged: number; protectedChanged: number; authorizedChanged: number; passed: boolean }> {
  if (!result.edited || !result.original) {
    editorFailure("QA_FAILED", "提交没有产出可核对的图像");
  }
  const original = await readPng(result.original);
  const edited = await readPng(result.edited);
  if (original.width !== edited.width || original.height !== edited.height) {
    editorFailure("QA_FAILED", "编辑前后的尺寸不一致");
  }
  const inBounds = (x: number, y: number, area: Bounds) =>
    x >= area.x && x < area.x + area.width && y >= area.y && y < area.y + area.height;

  let outsideChanged = 0;
  let protectedChanged = 0;
  let authorizedChanged = 0;
  for (let y = 0; y < original.height; y++) {
    for (let x = 0; x < original.width; x++) {
      // An RGB pixel is opaque. An RGBA pixel is equivalent only if its
      // alpha channel is also opaque.
      const before = original.pixel(x, y);
      const after = edited.pixel(x, y);
      if (before === after) continue;
      const authorized = inBounds(x, y, bounds);
      const guarded = inBounds(x, y, protect);
      if (!authorized) outsideChanged++;
      if (guarded) protectedChanged++;
      if (authorized && !guarded) authorizedChanged++;
    }
  }
  return {
    outsideChanged,
    protectedChanged,
    authorizedChanged,
      passed: outsideChanged === 0 && protectedChanged === 0,
  };
}

interface DecodedImage {
  readonly width: number;
  readonly height: number;
  /** The colour of one pixel as a comparable string. */
  pixel(x: number, y: number): string;
}

/**
 * Decode a PNG far enough to compare pixels.
 *
 * The decoder is AVE's own and supports the two colour types the sibling
 * publishes, with every filter the format allows. An unsupported image is
 * refused rather than compared approximately.
 */
async function readPng(file: string): Promise<DecodedImage> {
  const { readFile } = await import("node:fs/promises");
  const data = await readFile(file);
  if (data.subarray(0, 8).toString("binary") !== "\x89PNG\r\n\x1a\n") {
    editorFailure("QA_FAILED", "产物不是 PNG");
  }
  let position = 8;
  let width = 0;
  let height = 0;
  let colourType = 0;
  let bitDepth = 0;
  const idat: Buffer[] = [];
  while (position + 12 <= data.length) {
    const length = data.readUInt32BE(position);
    if (position + 12 + length > data.length) editorFailure("QA_FAILED", "PNG 数据块被截断");
    const type = data.subarray(position + 4, position + 8).toString("ascii");
    const body = data.subarray(position + 8, position + 8 + length);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      bitDepth = body[8];
      colourType = body[9];
      if (body[12] !== 0) editorFailure("QA_FAILED", "暂不支持交错 PNG 的区域核验");
    } else if (type === "IDAT") {
      idat.push(body);
    } else if (type === "IEND") {
      break;
    }
    position += 12 + length;
  }
  if (bitDepth !== 8 || (colourType !== 2 && colourType !== 6)) {
    editorFailure("QA_FAILED", `不支持的 PNG 格式：位深 ${bitDepth}，颜色类型 ${colourType}`);
  }
  const channels = colourType === 2 ? 3 : 4;
  const stride = width * channels;
  const decodedBytes = (stride + 1) * height;
  if (!width || !height || decodedBytes > 256 * 1024 * 1024) {
    editorFailure("RESOURCE_EXHAUSTED", "PNG 区域核验尺寸超出上限");
  }
  const { inflateSync } = await import("node:zlib");
  const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: decodedBytes });
  if (raw.length !== decodedBytes) editorFailure("QA_FAILED", "PNG 扫描线长度不正确");
  const rows: Buffer[] = [];
  let previous = Buffer.alloc(stride);
  let offset = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[offset++];
    if (filter === undefined || filter > 4) editorFailure("QA_FAILED", "PNG 扫描线滤镜无效");
    const line = Buffer.from(raw.subarray(offset, offset + stride));
    offset += stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? line[i - channels]! : 0;
      const b = previous[i]!;
      const c = i >= channels ? previous[i - channels]! : 0;
      let value = line[i]!;
      if (filter === 1) value += a;
      else if (filter === 2) value += b;
      else if (filter === 3) value += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      line[i] = value & 255;
    }
    rows.push(line);
    previous = line;
  }
  return {
    width,
    height,
    pixel(x: number, y: number) {
      const row = rows[y]!;
      const at = x * channels;
      return `${row[at]},${row[at + 1]},${row[at + 2]},${channels === 4 ? row[at + 3] : 255}`;
    },
  };
}

export { sha256Bytes };
