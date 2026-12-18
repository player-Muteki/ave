import { expect, it } from "vitest";
import type { ChatMessage, Job, Project, Review } from "@ave/contracts";
import { previousPreviews } from "../src/chat-preview.js";

const project = { id:"project", activeBranch:"branch", revision:"latest", version:5 } as Project;
const messages = ["early", "final"].map(id => ({ id, turn:"turn", kind:"assistant", status:"succeeded", at:10 })) as ChatMessage[];
const review = { project:"project", branch:"branch", turn:"turn", revision:"old", verdict:"pass", round:2, at:8 } as Review;
const job = { id:"old-job", project:"project", revision:"old", version:3, status:"succeeded",
  input:{kind:"preview"}, result:{qa:{}} } as Job;

it("links only the last reply to the reviewed revision, never a newer render", () => {
  const newer = {...job, id:"other-job", revision:"latest"};
  const results = previousPreviews(project, messages, [review], [newer, job]);
  expect([...results]).toEqual([["final", {job:"old-job", revision:"old", version:3}]]);
  expect(previousPreviews(project, messages, [review], [newer]).size).toBe(0);
  expect(previousPreviews(project, messages, [{...review,branch:"other"}], [job]).size).toBe(0);
  expect(previousPreviews(project, messages, [{...review,verdict:"refine"}], [job]).size).toBe(0);
});

it("offers a full render only for the current revision if review covered a range", () => {
  const part = {...job, input:{kind:"preview" as const, range:{start:5,end:15}}};
  expect(previousPreviews(project, messages, [review], [part]).size).toBe(0);
  expect(previousPreviews({...project, revision:"old"}, messages, [review], [part]).get("final"))
    .toEqual({revision:"old",version:5});
});
