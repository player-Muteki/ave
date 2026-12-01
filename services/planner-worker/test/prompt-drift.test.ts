import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { VIDEO_PLANNER_PROMPT, videoPlannerPromptSignature } from "../src/prompt.js";

/**
 * The planner is a schema-only agent: the wire schema is what it may write, the
 * prompt is the only place that says what the values mean. Nothing in the build
 * ties the two together, so this test does: it walks the generated contract
 * bundle, collects every closed vocabulary the plan carries, and fails if the
 * prompt does not name a member. Adding a transition look or a caption tier to
 * `packages/contracts` turns this red before the model can be asked for it.
 */

type JsonSchema = { [key: string]: unknown };

const bundle = JSON.parse(
  readFileSync(
    new URL("../../../packages/contracts/src/v1.schema.json", import.meta.url),
    "utf8",
  ),
) as { $defs: Record<string, JsonSchema> };

const PLAN_DEF = "EditPlanDraftV1";

/**
 * Enum members the prompt deliberately does not advertise: path -> member ->
 * reason. Each one is asserted to stay *unmentioned*, and every other member of
 * that path is still required to appear, so this list cannot become a place
 * where real drift hides.
 */
const NOT_ADVERTISED: Record<string, Record<string, string>> = {
  "properties.preferredDeterministicBackendId": {
    filmcraft: "refused by validateEditPlanSemantics; the planner may only offer `ffmpeg`.",
  },
  "properties.qaRequirements.items.properties.gate": {
    G0: "the field must be []; the renderer runs its own QA and refuses any gate.",
    G1: "the field must be []; the renderer runs its own QA and refuses any gate.",
    G2: "the field must be []; the renderer runs its own QA and refuses any gate.",
    G3: "the field must be []; the renderer runs its own QA and refuses any gate.",
    G4: "the field must be []; the renderer runs its own QA and refuses any gate.",
    G5: "the field must be []; the renderer runs its own QA and refuses any gate.",
  },
};

/** Resolve `urn:video-editor:v1:Name` against the bundle's `$defs`. */
function deref(ref: string): JsonSchema {
  const name = ref.slice(ref.lastIndexOf(":") + 1);
  const target = bundle.$defs[name];
  if (!target) throw new Error(`unresolved contract ref: ${ref}`);
  return target;
}

/** Every `enum` under the plan schema, keyed by its path, in walk order. */
function planEnums(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const seenRefs = new Set<string>();

  const walk = (node: unknown, path: string): void => {
    if (Array.isArray(node)) {
      node.forEach((entry, index) => walk(entry, `${path}[${index}]`));
      return;
    }
    if (!node || typeof node !== "object") return;
    const schema = node as JsonSchema;
    const ref = schema.$ref;
    if (typeof ref === "string") {
      // A ref replaces the node: walk its target, but only once per path so a
      // recursive schema cannot loop.
      const key = `${path}->${ref}`;
      if (seenRefs.has(key)) return;
      seenRefs.add(key);
      walk(deref(ref), path);
      return;
    }
    if (Array.isArray(schema.enum) && schema.enum.every((v) => typeof v === "string")) {
      found.set(path, schema.enum as string[]);
    }
    for (const [key, value] of Object.entries(schema)) {
      if (key === "enum" || key === "const") continue;
      walk(value, path === "" ? key : `${path}.${key}`);
    }
  };

  walk(deref(`urn:video-editor:v1:${PLAN_DEF}`), "");
  return found;
}

describe("planner prompt covers the contract's closed vocabularies", () => {
  const enums = planEnums();

  it("finds the plan's enums, including the nested ones", () => {
    // A canary: if the walker silently stops finding enums, the coverage test
    // below would pass by checking nothing at all.
    expect(enums.size).toBeGreaterThanOrEqual(12);
    expect(enums.get("properties.transitionOperations.items.properties.kind")).toEqual([
      "crossfade",
      "fade",
      "fadeWhite",
      "wipe",
      "slide",
    ]);
    expect(enums.get("properties.outputQuality")).toEqual(["high", "standard", "light"]);
  });

  it("names every member of every enum the plan carries", () => {
    const missing: string[] = [];
    const staleExemptions: string[] = [];

    for (const [path, members] of enums) {
      const exempt = NOT_ADVERTISED[path] ?? {};
      for (const member of members) {
        const quoted = `"${member}"`;
        const mentioned = VIDEO_PLANNER_PROMPT.includes(quoted);
        if (member in exempt) {
          // Documented as refused: the prompt must not claim it.
          if (mentioned) staleExemptions.push(`${path}: ${member}`);
          continue;
        }
        if (!mentioned) missing.push(`${path}: ${member}`);
      }
    }

    for (const [path, exempt] of Object.entries(NOT_ADVERTISED)) {
      // A path that no longer exists (renamed or dropped enum) is stale too.
      const members = enums.get(path);
      if (!members) staleExemptions.push(`${path}: enum no longer in the plan`);
      else if (Object.keys(exempt).some((member) => !members.includes(member))) {
        staleExemptions.push(`${path}: member no longer in the enum`);
      }
    }

    expect({ missing, staleExemptions }).toEqual({ missing: [], staleExemptions: [] });
  });

  it("keeps the signature the daemon checks in step with the text", () => {
    expect(videoPlannerPromptSignature()).toMatch(/^[0-9a-f]{64}$/);
  });
});
