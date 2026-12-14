import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { onTestFinished } from "vitest";

// A real, loopback-only relay. Limit Cargo even on the first CI build.
export async function startRelay() {
  const root = resolve("services/relay");
  execFileSync("cargo", ["build", "--quiet", "--locked", "--jobs", "2"], { cwd: root, timeout: 480_000 });
  const relay = spawn(resolve(root, "target/debug/ave-relay" + (process.platform === "win32" ? ".exe" : "")), [], {
    env: { ...process.env, AVE_RELAY_LISTEN: "127.0.0.1:0" }, stdio: ["ignore", "pipe", "ignore"],
  });
  relay.on("error", () => {});
  onTestFinished(async () => {
    if (relay.pid && relay.exitCode === null && !relay.signalCode) {
      const stopped = once(relay, "close", { signal: AbortSignal.timeout(5000) });
      relay.kill();
      await stopped;
    }
  });
  const data = await once(relay.stdout, "data", { signal: AbortSignal.timeout(5000) });
  return "ws://" + String(data[0]).trim().split(" ").at(-1);
}
