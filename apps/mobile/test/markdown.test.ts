import { expect, it } from "vitest";
import { parseReply, timestamps, webLink } from "../src/markdown.js";

it("recognizes Chinese replies, nested emphasis and GFM tables", () => {
  const tokens = parseReply("## 剪辑建议\n\n已完成**剪辑**。\n\n> 保留原片\n\n| 时间 | 建议 |\n|---|---|\n| 00:12 | 删除 |");
  expect(tokens.filter(t => t.type !== "space").map(t => t.type)).toEqual(["heading","paragraph","blockquote","table"]);
  expect(tokens.find(t => t.type === "paragraph")?.tokens?.[1].type).toBe("strong");
});

it("retains code during streaming and after closing the fence", () => {
  const start = "```js\nlet x = '<tag>'";
  for (const text of [start, start + "\n```"])
    expect(parseReply(text)[0]).toMatchObject({ type:"code", text:"let x = '<tag>'" });
});

it("only opens web URLs without embedded credentials", () => {
  for (const bad of ["file:///root", "intent://test", "javascript:alert(1)", "https://a:b@example.org"])
    expect(webLink(bad)).toBeUndefined();
  expect(webLink("https://example.org/video")).toBe("https://example.org/video");
});

it("preserves text and maps ranges, clock times and AVE timecodes", () => {
  const input = "从00:03–00:06，到01:02:03 和 00:00:04:12。";
  const parts = timestamps(input, {num:24,den:1}, 100000);
  expect(parts.map(p=>p.text).join("")).toBe(input);
  expect(parts.flatMap(p=>p.frame ?? [])).toEqual([72,144,89352,108]);
  expect(timestamps("00:00 00:60 00:30 00:00:01:24", {num:24,den:1}, 720)
    .flatMap(p=>p.frame ?? [])).toEqual([0]);
  expect(timestamps("01:00", {num:30000,den:1001}, 2000)[0].frame).toBe(1798);
});
