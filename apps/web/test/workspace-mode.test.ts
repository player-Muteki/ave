import { expect, it } from "vitest";
import { shouldSwitchWorkspace } from "../src/workspace-mode.js";

it("switches once on plain Tab and yields to input, modal, gesture and native shortcuts", () => {
  const tab = {
    key: "Tab",
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    repeat: false,
    isComposing: false,
    defaultPrevented: false,
  };
  expect(shouldSwitchWorkspace(tab, false, false)).toBe(true);
  expect(shouldSwitchWorkspace(tab, true, false)).toBe(false);
  expect(shouldSwitchWorkspace(tab, false, true)).toBe(false);
  for (const key of [
    "shiftKey",
    "ctrlKey",
    "metaKey",
    "altKey",
    "repeat",
    "isComposing",
    "defaultPrevented",
  ] as const)
    expect(shouldSwitchWorkspace({ ...tab, [key]: true }, false, false)).toBe(
      false,
    );
  expect(shouldSwitchWorkspace({ ...tab, key: "Enter" }, false, false)).toBe(
    false,
  );
});
