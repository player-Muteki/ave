import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { expect, it, onTestFinished } from "vitest";
import { connect, type Socket } from "@ave/client-sdk";
import { AccessSchema } from "@ave/contracts";
import { studio } from "./fixture.js";

it("passes authority only over parent IPC and releases the writer lease on desktop shutdown", async () => {
  const root = await mkdtemp(join(tmpdir(), "ave-child-"));
  const config = join(root, "cloud.json");
  await writeFile(config, JSON.stringify([{ id: "asr", label: "转写", revision: "whisper-1", tasks: ["transcribe"],
    endpoint: "https://example.invalid/speech" }]));
  const child = fork("services/daemon/src/cli.ts", ["serve"], {
    env: { ...process.env, AVE_HOME: root, AVE_PORT: "0", AVE_LAN: "0", AVE_RELAY: "", AVE_CLOUD_WORKERS: config },
    execArgv: ["--conditions=ave-source", "--import", "tsx"], silent: true,
  });
  const log: string[] = [];
  for (const stream of [child.stdout, child.stderr]) stream?.on("data", chunk => log.push(String(chunk)));
  const exited = once(child, "exit");
  onTestFinished(async () => {
    if (child.exitCode === null) child.kill();
    await exited;
    await rm(root, { recursive: true, force: true });
  });
  const [msg] = await Promise.race([once(child, "message", { signal: AbortSignal.timeout(25_000) }),
    exited.then(() => { throw new Error(log.join("")); })]);
  const access = AccessSchema.parse(msg.owner);
  const client = await connect(access, {
    random: n => randomBytes(n), socket: url => new WebSocket(url) as unknown as Socket,
  });
  const workers = await client.call("worker.list", {});
  expect(workers).toContainEqual(expect.objectContaining({ id: "asr", destination: "https://example.invalid", verified: false }));
  expect(JSON.stringify(workers)).not.toContain("/speech");
  const p = await client.call("project.create", { name: "重连测试" });
  child.send({ type: "shutdown" });
  expect((await exited)[0]).toBe(0);
  expect(log.join("")).not.toContain(access.token);
  expect((await studio({ root })).project(p.id)).toEqual(p);
});
