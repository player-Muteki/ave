import { it, expect } from "vitest";
import type { ProjectRow } from "@ave/contracts";
import type { HostRow } from "../src/fleet.js";
import { overview, projects } from "../src/home.js";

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

it("groups across workstations before sorting by date, and keeps search and pagination independent", () => {
  function host(name: string, waiting: number, running: number, updatedAt: number): HostRow {
    const activity = [{ branch: "main", turn: null, waiting, running, queued: 0 }];
    const row = { id: "same", name: "开场", version: 1, activeBranch: "main", activity, notify: true, updatedAt };
    return { key: name, name, connected: true, subscribed: false, role: "operator", library: {
      rows: [row], loaded: true, jobs: [], reviews: [], decision: null, moreRows: name === "Studio",
      moreJobs: false, moreReviews: false, conversation: { messages: [], turn: null, more: false },
    } };
  }
  const hosts = [host("Studio", 0, 0, 30), host("Air", 0, 1, 20), host("Mini", 1, 0, 10), host("Pro", 1, 1, 15)];
  expect(projects(hosts, "开场", "全部项目").map(r => r.key)).toEqual([
    "待处理", "Pro/same", "Mini/same", "进行中", "Air/same", "最近项目", "Studio/same", "Studio-more",
  ]);
  expect(projects(hosts, "  mINi ", "待处理").map(r => r.key)).toEqual(["待处理", "Mini/same", "Studio-more"]);
  expect(projects(hosts, "Mini", "进行中").map(r => r.key)).toEqual(["Studio-more"]);
});
