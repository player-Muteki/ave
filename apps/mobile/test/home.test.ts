import { it, expect } from "vitest";
import type { ProjectRow } from "@ave/contracts";
import { overview } from "../src/home.js";

it("distinguishes actionable work from finished activity and preserves the current branch", () => {
  const row: ProjectRow = { name: "拍摄", version: 3, notify: true, updatedAt: 0, id: "A", activeBranch: "1",
    activity: [{ branch: "1", turn: "succeeded", running: 0, waiting: 0, queued: 0 },
      { branch: "2", turn: null, running: 1, waiting: 0, queued: 2 }] };
  expect(overview(row)).toEqual({ value: "running", detail: "1 项运行中 · 2 项排队" });
  row.activity[1].waiting = 1;
  expect(overview(row).value).toBe("waiting");
  row.activity[1].turn = "waiting";
  expect(overview(row).detail).toBe("1 项待审批 · 1 项运行中 · 2 项排队");
  row.activity.length = 1;
  expect(overview(row).value).toBe("succeeded");
  row.activity[0].turn = null;
  expect(overview(row).value).toBeUndefined();
  row.activity[0].turn = "waiting";
  expect(overview(row).value).toBe("waiting");
});
