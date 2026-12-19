import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as nativeEntry from "../src/native-index.js";
import {
  NATIVE_ONLY_PROTOCOL_VERSION, isNativeV4Method,
  nativeV4Operations, nativeV4Permitted,
  type NativeV4Method, type Role,
} from "../src/native-index.js";
import access from "../../../conformance/v4/access.json";

const groups = [access.viewer, access.operator, access.pairedOnly, access.owner];
const names = groups.flat().sort();

describe("native-only v4 contract", () => {
  it("publishes exactly the reviewed method and role matrix", () => {
    expect(access.protocol).toBe(NATIVE_ONLY_PROTOCOL_VERSION);
    expect(names).toEqual(Object.keys(nativeV4Operations).sort());
    const seen = new Set<string>();
    for (const group of groups) for (const name of group) {
      expect(seen.has(name), `duplicate ${name}`).toBe(false);
      seen.add(name);
    }
    for (const role of ["viewer", "operator", "owner"] as Role[]) {
      const allowed = new Set([
        ...access.viewer, ...(role !== "viewer" ? access.operator : []),
        ...(role !== "owner" ? access.pairedOnly : access.owner),
      ]);
      for (const name of names) {
        expect(nativeV4Permitted(role, name as NativeV4Method), `${role} ${name}`).toBe(allowed.has(name));
      }
    }
  });

  it("does not expose legacy project or migration methods", () => {
    for (const name of names) {
      expect(name).not.toMatch(/^(?:project\.|branch\.|chat\.|review\.|job\.|cut\.|upload\.|voice\.|download\.)/);
    }
    for (const name of [
      "project.list", "cut.save", "job.export", "native.migration.report",
      "native.migration.execute", "native.migration.history",
      "native.project.copy", "native.portable.export", "native.portable.import",
      "__proto__", "constructor",
    ]) {
      expect(isNativeV4Method(name), name).toBe(false);
      expect(Object.hasOwn(nativeV4Operations, name), name).toBe(false);
    }
    expect(isNativeV4Method("model.catalog")).toBe(true);
    expect(isNativeV4Method("workstation.activity")).toBe(true);
  });

  it("keeps legacy payloads out of the native entry and bundle", () => {
    expect("operations" in nativeEntry).toBe(false);
    expect("nativeOperations" in nativeEntry).toBe(false);
    expect("DocumentCommandSchema" in nativeEntry).toBe(false);
    expect("NativeMigrationRefSchema" in nativeEntry).toBe(false);
    expect("NativeMigrationExecuteSchema" in nativeEntry).toBe(false);
    expect("NativeMigrationHistorySchema" in nativeEntry).toBe(false);
    const text = readFileSync(new URL("../src/v4.schema.json", import.meta.url), "utf8");
    expect(text).not.toMatch(/filmcraft|\.fcproj|NativeMigration|legacyProject|legacyFrames|legacyCuts|legacySamples|legacyClip/i);
    const bundle = JSON.parse(text);
    expect(Object.keys(bundle["x-ave-methods"]).sort()).toEqual(names);
    const ids = new Set(Object.values(bundle.$defs).map((schema: any) => schema.$id));
    for (const name of names) {
      const meta = bundle["x-ave-methods"][name];
      expect(ids.has(meta.input), `${name} input`).toBe(true);
      expect(ids.has(meta.output), `${name} output`).toBe(true);
      expect(meta.roles).toEqual(["viewer", "operator", "owner"].filter(role =>
        nativeV4Permitted(role as Role, name as NativeV4Method)));
    }
    for (const [, ref] of JSON.stringify(bundle).matchAll(/"\$ref":"([^"]+)"/g)) {
      if (!ref.startsWith("#")) expect(ids.has(ref), ref).toBe(true);
    }
  });
});
