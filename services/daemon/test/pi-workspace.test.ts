import { it, expect } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Scratch } from "../src/pi/scratch.js";

it("runs Pi's four native definitions on shared virtual files and never mounts originals or fcproj", async () => {
  const root = await mkdtemp(join(tmpdir(), "ave-pi-"));
  try {
    const original = join(root, "rush.mov");
    const project = join(root, "project.fcproj");
    await Promise.all([writeFile(original, "source"), writeFile(project, "protected")]);
    const workspace = new Scratch([]);
    const tools = workspace.definitions();
    expect(tools.map(t => t.name).sort()).toEqual(["bash", "edit", "read", "write"]);
    const invoke = async (name: string, input: Record<string, unknown>) => {
      const tool = tools.find(t => t.name === name)!;
      return tool.execute("test", input, undefined, undefined, { cwd: root } as never);
    };
    await invoke("write", { path: "title.txt", content: "first" });
    await invoke("edit", { path: "title.txt", edits: [{ oldText: "first", newText: "second" }] });
    await invoke("bash", { command: "cat title.txt > final.txt" });
    expect((await invoke("read", { path: "final.txt" })).content).toMatchObject([{ text: "second" }]);
    expect((await invoke("read", { path: "/work/final.txt" })).content).toMatchObject([{ text: "second" }]);
    await expect(invoke("read", { path: original })).rejects.toThrow();
    await expect(invoke("write", { path: "../other", content: "escape" })).rejects.toThrow();
    await expect(invoke("write", { path: "new.fcproj", content: "escape" })).rejects.toThrow();
    await expect(invoke("bash", { command: "name=project; echo bad > \"$name.fcproj\"" })).rejects.toThrow();
    await invoke("bash", { command: "rm -f " + original }).catch(() => undefined);
    expect(await readFile(original, "utf8")).toEqual("source");
    expect(await readFile(project, "utf8")).toEqual("protected");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
