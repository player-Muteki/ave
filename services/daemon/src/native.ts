import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { lstat, readFile } from "node:fs/promises";
import { connect, createServer, type AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { editorFailure, EditorError, type Checkout } from "@ave/contracts";
import { sha256Bytes } from "@ave/cas";
import { binaries, childEnvironment } from "./process.js";

async function choosePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return address.port;
}

const reply = z.object({ ok: z.literal(true), result: z.unknown() });
const sequence = z.object({
  selection: z.array(z.int().positive()), playhead: z.number().nullable(),
  settings: z.object({ frame_rate: z.object({ num: z.number().positive(), den: z.number().positive() }) }),
});

export class NativeEditor {
  private ended = false;
  private lastHash: string;
  private constructor(
    private readonly child: ChildProcess, private readonly port: number, private readonly token: string,
    private readonly path: string, private readonly ticket: Checkout,
  ) {
    this.lastHash = ticket.blob.sha256;
    child.on("exit", () => { this.ended = true; });
    child.on("error", () => { this.ended = true; });
  }

  get running() { return !this.ended && this.child.exitCode === null && !this.child.signalCode; }
  static async launch(dir: string, path: string, ticket: Checkout) {
    const port = await choosePort();
    const token = randomBytes(32).toString("hex");
    const args = ["--control", String(port), "--no-recover", "--data-dir", join(dir, "native"), path];
    const engine = dirname(dirname(binaries.native));
    let command: string;
    if (process.platform === "linux") {
      command = binaries.guard;
      args.unshift(dir, engine, binaries.native);
    } else if (process.platform === "darwin") {
      command = "/usr/bin/sandbox-exec";
      args.unshift("-D", "CHECKOUT=" + dir, "-p", "(version 1)(allow default)(deny file-write*)(allow file-write* (subpath (param \"CHECKOUT\")))", binaries.native);
    } else return editorFailure("CAPABILITY_UNAVAILABLE", "当前系统未安装原生精剪隔离支持，请使用内嵌精剪");
    const child = spawn(command, args, {
      stdio: "ignore", shell: false, windowsHide: false, cwd: dir,
      env: {
        ...childEnvironment(), XAUTHORITY: process.env.XAUTHORITY, HOME: dir, TMPDIR: dir,
        XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, FILMCRAFT_CONTROL_TOKEN: token,
      },
    });
    const editor = new NativeEditor(child, port, token, path, ticket);
    try {
      const deadline = Date.now() + 45_000;
      while (editor.running && Date.now() < deadline) {
        // Retry only read-only startup checks. A mutation is never replayed.
        const info = await editor.inspect().catch(() => null);
        if (info?.control.listening && info.control.port === port) {
          await editor.command("playhead.set", { frame: ticket.cursor.frame });
          if (ticket.cursor.selection.length) await editor.command("timeline.select", {
            clips: ticket.cursor.selection, add: false, toggle: false, linked: false,
          });
          return editor;
        }
        await delay(175);
      }
      return editorFailure("CAPABILITY_UNAVAILABLE", "原生 FilmCraft 未启动，请检查隔离程序与显示环境");
    } catch (error) {
      await editor.close();
      throw error;
    }
  }

  private async request(method: string, params: unknown = {}) {
    if (!this.running) editorFailure("WORKFLOW_STATE", "原生窗口已关闭");
    const socket = connect({ port: this.port, host: "127.0.0.1" });
    const error = new EditorError("WORKER_FAILED", "原生 FilmCraft 未完成操作");
    try {
      socket.setTimeout(60_000, () => socket.destroy(error));
      await once(socket, "connect");
      socket.write(JSON.stringify({ id: 1, token: this.token, method, params }) + "\n");
      let buffer = "";
      socket.setEncoding("utf8");
      for await (const part of socket) {
        buffer += part;
        if (buffer.length > 32 << 20) throw error;
        if (buffer.includes("\n")) return reply.parse(JSON.parse(buffer.split("\n", 1)[0])).result;
      }
      throw error;
    } catch { throw error; }
    finally { socket.destroy(); }
  }

  command(command: string, params: object = {}) {
    return this.request("engine.execute", { command, params });
  }

  async inspect() {
    return z.object({ control: z.object({ port: z.int(), listening: z.boolean() }) }).parse(await this.request("ui.inspect"));
  }

  async screenshot() {
    const path = join(dirname(this.path), "monitor.png");
    const result = z.object({ path: z.literal(path) }).parse(await this.request("ui.screenshot", { path }));
    return readFile(result.path);
  }

  async save() {
    let cursor = this.ticket.cursor;
    if (this.running) {
      await this.request("ui.playback", { action: "stop" });
      const data = sequence.parse(await this.command("sequence.inspect"));
      const fps = data.settings.frame_rate;
      cursor = { frame: Math.round((data.playhead ?? 0) / 254016000000 * fps.num / fps.den), selection: data.selection };
      const state = z.object({ dirty: z.boolean(), path: z.string() }).parse(await this.command("project.inspect"));
      if (state.path !== this.path) editorFailure("REVISION_CONFLICT", "请切回 AVE 打开的工程再同步");
      if (state.dirty) await this.command("file.save", { path: this.path });
    }
    const stats = await lstat(this.path);
    if (!stats.isFile() || stats.nlink !== 1 || stats.size > 128 * 1024 * 1024)
      editorFailure("PERMISSION_DENIED", "工作文件无效");
    const content = await readFile(this.path);
    const hash = sha256Bytes(content);
    return { cursor, bytes: hash === this.lastHash ? undefined : content, hash };
  }

  published(hash: string) { this.lastHash = hash; }

  async close() {
    if (!this.running) return;
    const stopped = once(this.child, "exit").catch(() => {});
    await this.request("app.quit").catch(() => {});
    await Promise.race([stopped, delay(3000, undefined, { ref: false })]);
    if (this.running) this.child.kill("SIGKILL");
    await stopped;
  }
}
