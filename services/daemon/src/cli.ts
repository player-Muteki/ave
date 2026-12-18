import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { describeEditorError, editorFailure } from "@ave/contracts";
import { Studio } from "./studio.js";
import { listen } from "./network.js";
import { localWorkers } from "./local-workers.js";
import { cloudSettings } from "./cloud-workers.js";
import { installWorkstationProxy } from "./http.js";
import type { LoginNotice } from "./pi/models.js";

function showLogin(notice: LoginNotice) {
  if (process.send) return process.send({ type: "login", notice });
  if (!process.stderr.isTTY) return editorFailure("PERMISSION_DENIED", "请使用本机终端登录，避免在日志中留下登录信息");
  if (notice.type === "device_code")
    process.stderr.write("请访问 " + notice.verificationUri + " 并输入 " + notice.userCode + "\n");
  else process.stderr.write("请在系统浏览器中打开 " + notice.url + "\n");
}

async function readKey() {
  if (process.stdin.isTTY) editorFailure("INVALID_ARGUMENT", "请通过秘密管理器的标准输入管道提供密钥");
  let value = "";
  for await (const chunk of process.stdin) {
    value += chunk.toString();
    if (value.length > 16_384) editorFailure("INVALID_ARGUMENT", "密钥长度无效");
  }
  return value.trim();
}

let proxy: ReturnType<typeof installWorkstationProxy>;
async function main() {
  proxy = installWorkstationProxy();
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { root: { type: "string" }, lan: { type: "boolean" }, port: { type: "string" },
      relay: { type: "string" }, browser: { type: "boolean" }, pair: { type: "string" } },
  });
  const [command = "serve", provider] = positionals;
  const root = resolve(values.root ?? process.env.AVE_HOME ?? join(homedir(), ".ave"));
  const cloud = await cloudSettings(root, process.env.AVE_CLOUD_WORKERS);
  if (command === "worker-key" || command === "worker-forget") {
    if (!provider) editorFailure("INVALID_ARGUMENT", "请指定 Worker 标识");
    await cloud.set(provider, command === "worker-key" ? await readKey() : null);
    return;
  }
  const local = process.env.AVE_LOCAL_MODEL;
  const studio = await Studio.open({
    root, workers: [...localWorkers(), ...cloud.plugins],
    models: {
      showLogin, local: local ? {
        id: local, baseUrl: process.env.AVE_LOCAL_URL ?? "http://127.0.0.1:11434/v1",
        vision: process.env.AVE_LOCAL_VISION === "1",
      } : undefined,
    },
  });
  try {
    if (command === "login") {
      await studio.models.login(values.browser ? "browser" : "device_code");
      process.stdout.write("登录完成\n");
      return;
    }
    if (command === "logout") { await studio.models.logout(); return; }
    if (command === "key" || command === "key-forget") {
      const name = z.enum(["openai", "anthropic", "google", "deepseek"]).parse(provider);
      await studio.models.setKey(name, command === "key" ? await readKey() : null);
      return;
    }
    if (command !== "serve") editorFailure("INVALID_ARGUMENT", "支持的命令为 serve、login、logout、key、key-forget、worker-key 和 worker-forget");
    const lan = values.lan || process.env.AVE_LAN === "1";
    const port = z.coerce.number().int().min(0).max(65535).parse(values.port ?? process.env.AVE_PORT ?? (lan || process.send ? 4318 : 0));
    const relay = values.relay || process.env.AVE_RELAY || undefined;
    const service = await listen(studio, { lan, port, relay, managed: !!process.send, name: process.env.AVE_HOST_NAME });
    try {
      if (process.send) process.send({ type: "ready", owner: service.owner, latest: studio.latest(), lan, relay: !!relay });
      else process.stdout.write("AVE Daemon 已启动，端口 " + service.port + "\n");
      if (values.pair) {
        if (!process.stderr.isTTY || !(lan || relay)) editorFailure("PERMISSION_DENIED", "请在本机终端启用局域网或中继再配对");
        const invitation = service.invite(z.enum(["operator", "viewer"]).parse(values.pair));
        process.stderr.write(JSON.stringify(invitation) + "\n");
      }
      await new Promise<void>(resolve => {
        process.once("SIGTERM", resolve);
        process.once("SIGINT", resolve);
        if (process.send) {
          process.once("disconnect", resolve);
          process.on("message", data => {
            if (!data || typeof data !== "object" || !("type" in data)) return;
            if (data.type === "shutdown") resolve();
            if (data.type === "lan" && "enabled" in data && typeof data.enabled === "boolean") {
              const enabled = data.enabled;
              void service.setLan(enabled).then(() => {
                if (process.connected) process.send?.({ type: "lan", enabled });
              }, () => {
                if (process.connected) process.send?.({ type: "lan", error: "端口被占用，无法开启局域网" });
              });
            }
          });
          if (!process.connected) resolve();
        }
      });
    } finally { await service.close(); }
  } finally { await studio.close(); }
}

main().catch(error => {
  const detail = describeEditorError(error);
  process.send?.({ type: "failure", detail });
  process.stderr.write(detail.code + " " + detail.sanitizedDetail + "\n");
  process.exitCode = 1;
}).finally(async () => {
  await proxy?.destroy().catch(() => {});
  if (process.connected) process.disconnect();
});
