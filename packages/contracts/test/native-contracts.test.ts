/**
 * Protocol version 3 contract.
 *
 * Version 2 is untouched: its registry, dispatcher, bundle and role matrix are
 * checked by the existing test and gate. This checks that version 3 is a
 * separate, self-consistent surface, and that the two cannot be confused.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { operations, isMethod, permitted, type Method, type Role } from "../src/index.js";
import {
  nativeOperations,
  isNativeMethod,
  nativePermitted,
  PROTOCOL_VERSION,
  type NativeMethod,
} from "../src/index.js";
import accessV2 from "../../../conformance/v2/access.json";
import accessV3 from "../../../conformance/v3/access.json";

describe("AVE v3 native method contract", () => {
  const names = [...accessV3.viewer, ...accessV3.operator, ...accessV3.owner].sort();

  it("declares exactly the reviewed baseline", () => {
    expect(accessV3.protocol).toBe(PROTOCOL_VERSION);
    expect(names).toEqual(Object.keys(nativeOperations).sort());
  });

  it("keeps the role groups disjoint and exact", () => {
    const seen = new Set<string>();
    for (const group of [accessV3.viewer, accessV3.operator, accessV3.owner]) {
      for (const name of group) {
        expect(seen.has(name), `duplicate ${name}`).toBe(false);
        seen.add(name);
      }
    }
    for (const role of ["viewer", "operator", "owner"] as Role[]) {
      for (const name of names) {
        const allowed = role === "owner"
          ? [...accessV3.viewer, ...accessV3.operator, ...accessV3.owner]
          : role === "operator"
            ? [...accessV3.viewer, ...accessV3.operator]
            : accessV3.viewer;
        expect(nativePermitted(role, name as NativeMethod), `${role} ${name}`).toBe(allowed.includes(name));
      }
    }
  });

  it("refuses names that are not native methods", () => {
    for (const name of ["__proto__", "constructor", "toString", "project.run", "cut.enter", "native.project.delete"]) {
      expect(isNativeMethod(name), name).toBe(false);
    }
  });

  it("does not overlap with version 2", () => {
    const v2 = new Set(Object.keys(operations));
    for (const name of names) {
      expect(v2.has(name), `${name} must not be a v2 method`).toBe(false);
      expect(isMethod(name), `${name} must not be a v2 method`).toBe(false);
    }
    // And no v2 method is reachable through the native registry.
    for (const name of Object.keys(operations)) {
      expect(isNativeMethod(name), `${name} must not be a v3 method`).toBe(false);
    }
  });

  it("keeps version 2 exactly as it was", () => {
    // The v2 baseline is the same file the v2 test reads, so a change to it
    // would fail there. This asserts v3 did not move it.
    const v2Names = [...accessV2.viewer, ...accessV2.operator, ...accessV2.pairedOnly, ...accessV2.owner].sort();
    expect(v2Names).toEqual(Object.keys(operations).sort());
    expect(accessV2.protocol).toBe(2);
  });

  it("rejects an operation that is not typed", () => {
    const edit = nativeOperations["native.project.edit"];
    for (const operations_ of [
      [{ op: "timeline.razor", clipId: "x", atFrame: 1 }],
      [{ id: "clip.delete", clipId: "x" }],
      [{ op: "clip.delete" }],
      "not an array",
    ]) {
      expect(edit.input.safeParse({
        project: crypto.randomUUID(),
        requestId: "r",
        baseRevision: crypto.randomUUID(),
        expectedVersion: 1,
        operations: operations_,
      }).success, JSON.stringify(operations_)).toBe(false);
    }
  });

  it("accepts a well-formed native edit", () => {
    const edit = nativeOperations["native.project.edit"];
    const parsed = edit.input.safeParse({
      project: crypto.randomUUID(),
      requestId: "edit-103",
      baseRevision: crypto.randomUUID(),
      expectedVersion: 17,
      label: "分割并移动字幕",
      operations: [
        { op: "clip.split", clipId: "take-2", atSourcePts: 35 },
        { op: "caption.move", cueId: "line-8", frames: [68, 96] },
      ],
    });
    expect(parsed.success).toBe(true);
  });

  it("refuses a frame range that is empty or inverted", () => {
    const edit = nativeOperations["native.project.edit"];
    for (const frames of [[10, 10], [20, 10]]) {
      expect(edit.input.safeParse({
        project: crypto.randomUUID(),
        requestId: "r",
        baseRevision: crypto.randomUUID(),
        expectedVersion: 1,
        operations: [{ op: "caption.move", cueId: "line-8", frames }],
      }).success).toBe(false);
    }
  });

  it("publishes resolvable schemas for every native method", () => {
    // The v3 bundle is generated alongside v2 and must list every method.
    const bundle = JSON.parse(readFileSync(new URL("../src/v3.schema.json", import.meta.url), "utf8"));
    expect(Object.keys(bundle["x-ave-methods"]).sort()).toEqual(names);
    const ids = new Set(Object.values(bundle.$defs).map((schema: any) => schema.$id));
    for (const name of names) {
      const meta = bundle["x-ave-methods"][name];
      expect(ids.has(meta.input), `${name} input`).toBe(true);
      expect(ids.has(meta.output), `${name} output`).toBe(true);
    }
    for (const [, ref] of JSON.stringify(bundle).matchAll(/"\\$ref":"([^"]+)"/g)) {
      if (!ref.startsWith("#")) expect(ids.has(ref), ref).toBe(true);
    }
  });

  it("keeps every v2 role decision unchanged", () => {
    // A v3 addition must not have relaxed a v2 permission. `pairedOnly` is
    // for paired devices only, so an owner is deliberately excluded from it.
    for (const role of ["viewer", "operator", "owner"] as Role[]) {
      const baseline = role === "owner"
        ? [...accessV2.viewer, ...accessV2.operator, ...accessV2.owner]
        : role === "operator"
          ? [...accessV2.viewer, ...accessV2.operator, ...accessV2.pairedOnly]
          : [...accessV2.viewer, ...accessV2.pairedOnly];
      for (const name of Object.keys(operations) as Method[]) {
        expect(permitted(role, name), `${role} ${name}`).toBe(baseline.includes(name));
      }
    }
  });
});
