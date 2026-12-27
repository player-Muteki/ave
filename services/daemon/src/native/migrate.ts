/**
 * Snapshot format migration.
 *
 * A snapshot states its own schema version. Migration moves a snapshot up one
 * version at a time, producing a copy at each step and checking that the copy
 * is what the step's own sample says it should be. A version this build does
 * not know is refused rather than guessed: writing an unknown version would
 * mean committing to an interpretation nobody has verified.
 *
 * Every step ships with a runnable sample, so a later change to the format
 * cannot silently stop agreeing with what an older project meant.
 */
import { z } from "zod";
import { ModelError, SCHEMA_VERSION, canonicalBytes, parseSnapshot, type Snapshot } from "@ave/project-model";
import { sha256Bytes } from "@ave/cas";
import { editorFailure } from "@ave/contracts";

/** One step of a migration: the version it reads and the version it writes. */
export interface MigrationStep {
  readonly from: number;
  readonly to: number;
  /** The transform. It receives a parsed value of the source version. */
  readonly apply: (value: unknown) => unknown;
  /**
   * A sample input of the source version and the hash its output must have.
   * The step is checked against this before it is ever used on a project.
   */
  readonly sample: { readonly input: unknown; readonly outputHash: string };
}

export interface MigrationResult {
  /**
   * The migrated value. It is parsed only when it reached the version this
   * build interprets; an intermediate value produced by a synthetic registry is
   * returned as it is, because no parser for that version exists here.
   */
  readonly snapshot: Snapshot | undefined;
  readonly value: unknown;
  readonly from: number;
  readonly to: number;
  /** Each step applied, with the content hash produced at that step. */
  readonly steps: readonly { readonly from: number; readonly to: number; readonly hash: string }[];
}

/**
 * The steps this build knows, ordered by source version.
 *
 * Only version 1 exists today, so there is no step to run: a version 1 snapshot
 * is already current. The registry stays injectable so the machinery itself can
 * be exercised by a test that supplies a synthetic step, rather than leaving an
 * unverified code path behind until the first real format change.
 */
const BUILT_IN_STEPS: readonly MigrationStep[] = [];

export type StepRegistry = readonly MigrationStep[];

function stepFor(steps: StepRegistry, from: number): MigrationStep | undefined {
  return steps.find(step => step.from === from);
}

/** The version a raw value claims, without interpreting anything else. */
export function declaredVersion(value: unknown): number {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    editorFailure("SCHEMA_UNSUPPORTED", "快照必须是 JSON 对象");
  }
  const version = (value as { schemaVersion?: unknown }).schemaVersion;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    editorFailure("SCHEMA_UNSUPPORTED", `快照缺少可识别的 schemaVersion：${String(version)}`);
  }
  return version;
}

/**
 * Check every registered step against its own sample.
 *
 * A step whose output hash does not match its sample is a step that no longer
 * means what it did when the sample was recorded. Refusing to migrate is the
 * only safe answer, because the alternative is producing a project that looks
 * migrated but describes a different work.
 */
export function verifySteps(steps: StepRegistry = BUILT_IN_STEPS): void {
  for (const step of steps) {
    const produced = step.apply(step.sample.input);
    const hash = sha256Bytes(canonicalBytes(produced));
    if (hash !== step.sample.outputHash) {
      editorFailure(
        "SCHEMA_UNSUPPORTED",
        `迁移步骤 ${step.from} -> ${step.to} 与其样例不一致；拒绝迁移，避免生成含义不同的工程`,
      );
    }
  }
}

/**
 * Migrate a snapshot to the current version.
 *
 * The input is never modified: each step works on the previous step's output,
 * and the caller receives a new value. A snapshot already at the current
 * version is validated and returned unchanged.
 */
/**
 * The version a value reaches by following the registry from where it starts.
 * A registry that stops early does not make a later version readable: reaching
 * the end of the registry is not the same as reaching the target.
 */
function reachableTarget(from: number, registry: StepRegistry): number {
  let version = from;
  const seen = new Set<number>([from]);
  for (;;) {
    const step = stepFor(registry, version);
    if (!step) return version;
    if (seen.has(step.to)) {
      editorFailure("SCHEMA_UNSUPPORTED", `迁移步骤在版本 ${step.to} 形成了环`);
    }
    seen.add(step.to);
    version = step.to;
  }
}

/**
 * Migrate a value along a registry to a target version.
 *
 * The target is a parameter rather than a constant so the machinery can be
 * exercised by a registry that leads somewhere this build does not parse. In
 * production the target is this build's version, and a value that cannot reach
 * it is refused.
 */
export function migrate(
  input: unknown,
  registry: StepRegistry = BUILT_IN_STEPS,
  target: number = SCHEMA_VERSION,
): MigrationResult {
  const from = declaredVersion(input);
  // One rule decides what is readable: the registry has to lead from the
  // declared version to the target. A version above the target, a version
  // with no step, and a registry that stops short all fail the same test.
  const reached = reachableTarget(from, registry);
  if (reached !== target) {
    editorFailure(
      "SCHEMA_UNSUPPORTED",
      `版本 ${from} 无法迁移到 ${target}（只能到达 ${reached}）；未知版本禁止写入`,
    );
  }
  const applied: { from: number; to: number; hash: string }[] = [];
  let value = input;
  let version = from;
  while (version < target) {
    const step = stepFor(registry, version);
    if (!step) {
      editorFailure("SCHEMA_UNSUPPORTED", `缺少从版本 ${version} 迁移的步骤；未知版本禁止写入`);
    }
    const next = step.apply(value);
    const nextVersion = declaredVersion(next);
    if (nextVersion !== step.to) {
      editorFailure(
        "SCHEMA_UNSUPPORTED",
        `迁移步骤 ${step.from} -> ${step.to} 产出了版本 ${nextVersion}`,
      );
    }
    applied.push({ from: step.from, to: step.to, hash: sha256Bytes(canonicalBytes(next)) });
    value = next;
    version = nextVersion;
  }
  // Only a value at the version this build interprets can be parsed. A
  // registry that ends elsewhere produces a value nothing here can parse, so
  // it is returned unparsed rather than refused.
  const parsed = version === SCHEMA_VERSION ? parseSnapshot(value) : undefined;
  return { snapshot: parsed, value, from, to: version, steps: applied };
}

/** Whether a raw value can be migrated by this build. */
export function canMigrate(
  input: unknown,
  registry: StepRegistry = BUILT_IN_STEPS,
  target: number = SCHEMA_VERSION,
): boolean {
  try {
    return reachableTarget(declaredVersion(input), registry) === target;
  } catch {
    return false;
  }
}

/** The versions this build can read, for a client that wants to show them. */
export function readableVersions(registry: StepRegistry = BUILT_IN_STEPS): number[] {
  const versions = new Set<number>([SCHEMA_VERSION]);
  for (const step of registry) {
    versions.add(step.from);
    versions.add(step.to);
  }
  return [...versions].sort((a, b) => a - b);
}

/** The registered steps, for a test that wants to assert each one. */
export function migrationSteps(): readonly MigrationStep[] {
  return BUILT_IN_STEPS;
}

/** Schema for a portable manifest entry, exported so the portable module shares it. */
export const ManifestEntrySchema = z.strictObject({
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  /** Advisory only: the importer checks the actual bytes. */
  bytes: z.string().regex(/^(0|[1-9]\d{0,15})$/),
  mediaType: z.string().min(1).max(128),
  kind: z.enum(["asset", "font"]),
});
export type ManifestEntry = z.infer<typeof ManifestEntrySchema>;

export { ModelError };
