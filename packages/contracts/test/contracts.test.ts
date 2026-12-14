import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  operations, permitted, isMethod, RangeSchema, TargetSchema, type Method, type Role,
} from "../src/index.js";
import access from "../../../conformance/v2/access.json";

describe("AVE v2 method contract", () => {
  const names = [...access.viewer, ...access.operator, ...access.pairedOnly, ...access.owner].sort();
  it("keeps the authorization baseline disjoint and exact", () => {
    expect(names).toEqual(Object.keys(operations).sort());
    expect(["constructor", "__proto__", "toString", "video.v1.import_asset"].some(isMethod)).toBe(false);
    for (const role of ["viewer", "operator", "owner"] as Role[]) {
      const allowed = new Set([
        ...access.viewer, ...(role !== "viewer" ? access.operator : []),
        ...(role !== "owner" ? access.pairedOnly : access.owner),
      ]);
      for (const name of names) expect(permitted(role, name as Method), role + " " + name).toBe(allowed.has(name));
    }
  });

  it("publishes resolvable, addressable request and result schemas including anonymous inline objects", () => {
    const bundle = JSON.parse(readFileSync(new URL("../src/v2.schema.json", import.meta.url), "utf8"));
    expect(Object.keys(bundle["x-ave-methods"]).sort()).toEqual(names);
    const ids = new Set(Object.values(bundle.$defs).map((schema: any) => schema.$id));
    for (const name of names) {
      const meta = bundle["x-ave-methods"][name];
      expect(ids.has(meta.input)).toBe(true);
      expect(ids.has(meta.output)).toBe(true);
      expect(meta.roles).toEqual(["viewer", "operator", "owner"].filter(r => permitted(r as Role, name as Method)));
    }
    for (const [, ref] of JSON.stringify(bundle).matchAll(/"\$ref":"([^"]+)"/g)) {
      if (!ref.startsWith("#")) expect(ids.has(ref), ref).toBe(true);
    }
  });

  it("rejects unsafe numeric ranges and body metadata before dispatch", () => {
    for (const frames of [{ start: 1, end: 1 }, { start: 4, end: 0 }, { start: 0, end: 2 ** 53 }])
      expect(RangeSchema.safeParse(frames).success).toBe(false);
    expect(operations["project.list"].input.safeParse({ owner: true }).success).toBe(false);
    expect(operations["device.invite"].input.safeParse({ role: "owner" }).success).toBe(false);
    expect(TargetSchema.safeParse({ kind: "path", path: "/tmp" }).success).toBe(false);
    expect(operations["job.approve"].input.safeParse({ job: crypto.randomUUID(), allow: true }).success).toBe(false);
  });
});
