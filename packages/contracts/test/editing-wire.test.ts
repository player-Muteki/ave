import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  changeEditingSequenceRpc,
  getEditingStateRpc,
  getEditingVersionRpc,
  getMutationResultRpc,
  listEditingHistoryRpc,
  PlanningRunSummarySchema,
  renderEditingVersionRpc,
  startPlanningRunRpc,
} from "../src/index.js";

const schemas = {
  StartPlanningRunInput: startPlanningRunRpc.input,
  PlanningRunSummary: PlanningRunSummarySchema,
  GetEditingStateInput: getEditingStateRpc.input,
  EditingState: getEditingStateRpc.output,
  GetEditingVersionInput: getEditingVersionRpc.input,
  ChangeEditingSequenceInput: changeEditingSequenceRpc.input,
  ListEditingHistoryInput: listEditingHistoryRpc.input,
  EditingHistory: listEditingHistoryRpc.output,
  RenderEditingVersionInput: renderEditingVersionRpc.input,
  RenderEditingVersionResult: renderEditingVersionRpc.output,
  GetMutationResultInput: getMutationResultRpc.input,
  GetMutationResultResult: getMutationResultRpc.output,
} satisfies Record<string, z.ZodType>;

interface Fixture {
  name: string;
  schema: keyof typeof schemas;
  valid: boolean;
  value: unknown;
}
const fixtures = JSON.parse(
  readFileSync(new URL("../../../conformance/editing-workspace/fixtures.json", import.meta.url), "utf8"),
) as Fixture[];

describe("shared editing wire compatibility", () => {
  it.each(fixtures)("$name", ({ schema, value, valid }) => {
    const parsed = schemas[schema].safeParse(value);
    expect(parsed.success).toBe(valid);
    // Legacy inputs retain the absence of optional fields. New fields survive transport exactly.
    if (parsed.success) expect(parsed.data).toEqual(value);
  });

  it("reconciles the original gesture through the legacy mutation receipt envelope", () => {
    const sample = (name: string) => fixtures.find((fixture) => fixture.name === name)!.value;
    const save = changeEditingSequenceRpc.input.parse(
      sample("save one gesture with expected version and stable request"),
    );
    const receipt = getMutationResultRpc.output.parse(
      sample("replayed receipt contains the acknowledged editable state"),
    );
    expect(receipt).toMatchObject({
      projectId: save.projectId,
      requestId: save.requestId,
      mutation: { projectId: save.projectId, requestId: save.requestId },
    });
    const acknowledgement = changeEditingSequenceRpc.output.parse(receipt.mutation!.response);
    expect(acknowledgement.current).toMatchObject({
      projectId: save.projectId,
      version: save.baseVersion + 1,
      parentVersion: save.baseVersion,
    });
    expect(getEditingVersionRpc.output.parse(acknowledgement.current).document.protectedClips).toEqual([
      { clipId: "clip-a", mode: "content" },
    ]);
    expect(acknowledgement).toEqual(sample("acknowledged manual version in the shared state"));
  });
});
