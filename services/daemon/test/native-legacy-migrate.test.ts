/**
 * P7 batch 7C: migrating a legacy project.
 *
 * The plan requires that a feature which cannot be carried across losslessly
 * is not silently dropped, that the user decides when a decision is needed,
 * that nothing is written into the legacy directory, and that an interrupted
 * migration can be resumed.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { sha256Bytes } from "@ave/cas";
import { analyseLegacy } from "../src/native/legacy-report.js";
import { assertMigratable, canResume, planMigration, MIGRATOR_VERSION } from "../src/native/legacy-migrate.js";

/**
 * The real document the legacy engine wrote. A plan is only meaningful against
 * a project that actually exists, so the tests change one thing about this
 * rather than inventing a shape the engine would never write.
 */
const fixture = new Uint8Array(readFileSync(new URL("./fixtures/legacy-retimed.fcproj", import.meta.url)));
const legacy = () => JSON.parse(new TextDecoder().decode(fixture)) as Record<string, any>;
const sequenceOf = (document: Record<string, any>) =>
  Object.values<any>(document.project.items).find(item => item?.kind?.Sequence).kind.Sequence;

const bytesOf = (document: unknown) => Buffer.from(JSON.stringify(document), "utf8");

/** The fixture plus one transition, so a plan has something it must record. */
function withTransition() {
  const document = legacy();
  sequenceOf(document).video_tracks[0].transitions = [{ effect: "dissolve" }];
  return document;
}

describe("a migration is planned before anything is written", () => {
  it("records the source hash and the migrator version", () => {
    const bytes = bytesOf(legacy());
    const result = planMigration(bytes, sha256Bytes(bytes));
    expect(result.sourceSha256).toBe(sha256Bytes(bytes));
    expect(result.migratorVersion).toBe(MIGRATOR_VERSION);
  });

  it("maps every object it looked at", () => {
    const bytes = bytesOf(legacy());
    const report = analyseLegacy(bytes, sha256Bytes(bytes));
    const result = planMigration(bytes, sha256Bytes(bytes));
    expect(result.mapping).toHaveLength(report.entries.length);
  });

  it("carries an exact object across", () => {
    const bytes = bytesOf(legacy());
    const result = planMigration(bytes, sha256Bytes(bytes));
    const clip = result.mapping.find(item => item.kind === "clip");
    expect(clip!.native).toBe(clip!.legacy);
    expect(clip!.reason).toBeUndefined();
  });

  it("plans a migration of the real fixture without dropping anything", () => {
    const bytes = bytesOf(legacy());
    const result = planMigration(bytes, sha256Bytes(bytes));
    expect(result.dropped).toEqual([]);
    // Media still has to be registered, so the plan is not complete yet.
    expect(result.complete).toBe(false);
  });
});

describe("nothing is dropped silently", () => {
  it("records an unsupported feature instead of dropping it", () => {
    const bytes = bytesOf(withTransition());
    const result = planMigration(bytes, sha256Bytes(bytes));
    // The transition the native model cannot represent is recorded, not lost.
    const transition = result.mapping.find(item => item.kind === "transition");
    expect(transition!.native).toBeNull();
    expect(transition!.reason).toBeTruthy();
    expect(result.dropped.some(item => item.subject.includes("dissolve"))).toBe(true);
  });

  it("is not complete while something would be dropped", () => {
    const bytes = bytesOf(withTransition());
    const result = planMigration(bytes, sha256Bytes(bytes));
    expect(result.complete).toBe(false);
  });

  it("refuses to proceed while something would be dropped", () => {
    const bytes = bytesOf(withTransition());
    const result = planMigration(bytes, sha256Bytes(bytes));
    expect(() => assertMigratable(result)).toThrowError(
      expect.objectContaining({ code: "NEEDS_RECONCILIATION" }),
    );
    // The message says what would be lost and that the legacy project is kept.
    expect(() => assertMigratable(result)).toThrow(/禁止静默丢弃/);
  });

  it("lists what needs a decision", () => {
    const bytes = bytesOf(legacy());
    const result = planMigration(bytes, sha256Bytes(bytes));
    // Media has to be re-registered by hash, and precision has to be checked.
    expect(result.pending.length).toBeGreaterThan(0);
    expect(result.pending.some(subject => subject.includes("媒体"))).toBe(true);
    expect(result.pending.some(subject => subject.includes("时间精度"))).toBe(true);
  });

  it("refuses to proceed while a decision is pending", () => {
    // A project with no unsupported feature still needs the media decision.
    const bytes = bytesOf(legacy());
    const result = planMigration(bytes, sha256Bytes(bytes));
    expect(result.dropped).toHaveLength(0);
    expect(result.pending.length).toBeGreaterThan(0);
    expect(() => assertMigratable(result)).toThrowError(
      expect.objectContaining({ code: "NEEDS_RECONCILIATION" }),
    );
  });
});

describe("an interrupted migration", () => {
  it("can be resumed from the same source and migrator", () => {
    const bytes = bytesOf(legacy());
    const hash = sha256Bytes(bytes);
    expect(canResume(hash, MIGRATOR_VERSION)).toBe(true);
  });

  it("cannot be resumed by a different migrator", () => {
    const bytes = bytesOf(legacy());
    expect(canResume(sha256Bytes(bytes), "999")).toBe(false);
  });

  it("cannot be resumed from a hash that is not a content hash", () => {
    expect(canResume("not-a-hash", MIGRATOR_VERSION)).toBe(false);
  });

  it("produces the same plan when run again", () => {
    // A resumed migration must not drift: the same input gives the same plan.
    const bytes = bytesOf(legacy());
    const first = planMigration(bytes, sha256Bytes(bytes));
    const second = planMigration(bytes, sha256Bytes(bytes));
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });
});

describe("approvals are not inherited", () => {
  it("a migration result carries no approval and no review conclusion", () => {
    const bytes = bytesOf(legacy());
    const result = planMigration(bytes, sha256Bytes(bytes));
    const text = JSON.stringify(result);
    // A legacy approval or a passed self-review says nothing about the native
    // project, which has different objects and a different revision chain.
    expect(text).not.toContain("approval");
    expect(text).not.toContain("granted");
    expect(text).not.toContain("verdict");
  });
});
