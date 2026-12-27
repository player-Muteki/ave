import { describe, expect, it } from "vitest";
import { nativeCloseReason } from "../src/native-close.js";

describe("native workstation close confirmation", () => {
  it("closes without confirmation only when no activity or transfer remains", () => {
    expect(nativeCloseReason({ jobs: 0, approvals: 0, turns: 0, phones: 0 }, false)).toBe("");
  });

  it("reports every kind of remaining work and an active transfer", () => {
    expect(nativeCloseReason({ jobs: 2, approvals: 3, turns: 4, phones: 1 }, true)).toBe(
      "2 项后台任务，3 项待审批，4 轮未结束的对话，1 台手机在线，正在传输文件",
    );
  });

  it("does not claim activity is clear when its status cannot be read", () => {
    expect(nativeCloseReason(undefined, false)).toBe("无法确认后台任务状态");
    expect(nativeCloseReason(undefined, true)).toBe("无法确认后台任务状态，正在传输文件");
  });
});
