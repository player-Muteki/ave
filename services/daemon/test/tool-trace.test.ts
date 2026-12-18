import { expect, it } from "vitest";
import { toolInput, toolOutput } from "../src/pi/tool-trace.js";

it("keeps command and arguments separate without exposing credentials or file bodies", () => {
  const trace = toolInput("bash", {command:"run --token=hidden", timeout:1, env:{key:"private"}});
  expect(trace.command).toBe("run --token=[已隐藏]");
  expect(JSON.parse(trace.parameters!)).toEqual({timeout:1, env:"[已隐藏]"});
  expect(toolInput("write", {content:"private"}).parameters).not.toContain("private");
});
it("excludes binary results, redacts tokens and caps output", () => {
  const content = [{type:"image",data:"private"},{type:"text",text:"Bearer private\n"+"x".repeat(5000)}];
  expect(toolOutput("read",content,false)).toBeUndefined();
  expect(toolOutput("bash",content,true)).not.toContain("private");
  expect(toolOutput("bash",content,true)!.length).toBeLessThanOrEqual(4096);
});
