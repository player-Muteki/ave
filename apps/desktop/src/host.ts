import { fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { WebSocket } from "ws";
import { connect, type Connection, type Socket, type Status } from "@ave/client-sdk";
import { AccessSchema, EditorError, editorFailure, type Access, type NativeV4Params, type StudioEvent } from "@ave/contracts";

type Login = { type: "auth_url"; url: string } | { type: "device_code"; verificationUri: string; userCode: string };
interface Options {
  root: string;
  daemon: string;
  nodeArgs?: string[];
  status(value: Status): void;
  login(notice: Login): void;
  event(event: StudioEvent): void;
}

export class Host {
  status: Status = { connected: false, generation: 0, lan: false, relayConfigured: false };
  private child?: ChildProcess;
  private client?: Connection;
  private terminating = false;
  private retry?: ReturnType<typeof setTimeout>;
  private last?: number;
  private failures = 0;
  private lanRequest?: { resolve(): void; reject(error: Error): void };

  constructor(private readonly options: Options) {}

  get pid() { return this.child?.pid; }

  connection() {
    if (!this.client?.connected) editorFailure("UPSTREAM_UNAVAILABLE", "工作站正在重连");
    return this.client;
  }

  private update(changes: Partial<Status>) {
    this.status = { ...this.status, ...changes };
    this.options.status(this.status);
  }

  // The host outlives settings dialogs and renderer reloads. Only a pending
  // flag crosses the status channel. Pi's challenges stay on the native IPC.
  async login(params: NativeV4Params<"model.login">) {
    if (this.status.signing) editorFailure("WORKER_BUSY", "已有登录进行中");
    const client = this.connection();
    this.update({ signing: true });
    try {
      return await client.call("model.login", params);
    } catch (error) {
      if (error instanceof EditorError && error.code === "CANCELLED") return await client.call("model.catalog", {});
      throw error;
    } finally { this.update({ signing: false }); }
  }

  setLan(enabled: boolean) {
    if (this.lanRequest || !this.child?.connected) editorFailure("WORKER_BUSY", "网络状态正在切换");
    if (typeof enabled !== "boolean") editorFailure("INVALID_ARGUMENT", "网络设置无效");
    return new Promise<void>((resolve, reject) => {
      this.lanRequest = { resolve, reject };
      this.child!.send({ type: "lan", enabled });
    });
  }

  start() {
    if (this.terminating || this.child) return;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(?:AVE_|XDG_|LC_)/.test(key) || [
        "PATH", "HOME", "USER", "TEMP", "TMP", "TMPDIR", "LANG", "SHELL", "DISPLAY", "WAYLAND_DISPLAY",
        "DBUS_SESSION_BUS_ADDRESS", "GNOME_KEYRING_CONTROL", "APPDATA", "LOCALAPPDATA", "SystemRoot",
        "USERPROFILE", "WINDIR", "CUDA_VISIBLE_DEVICES", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
        "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
      ].includes(key)));
    const child = fork(this.options.daemon, ["serve"], {
      env: { ...env, ELECTRON_RUN_AS_NODE: "1", AVE_HOME: this.options.root, AVE_LAN: this.status.generation ? String(Number(this.status.lan)) : env.AVE_LAN },
      execArgv: this.options.nodeArgs ?? [], stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    this.child = child;
    let failed = false;
    child.on("message", (data: any) => {
      if (this.child !== child || this.terminating) return;
      switch (data?.type) {
        case "ready":
          this.last = Math.min(this.last ?? data.latest, data.latest);
          this.update({ generation: this.status.generation + 1, lan: data.lan, relayConfigured: data.relay });
          void this.attach(child, AccessSchema.parse(data.owner));
          break;
        case "lan":
          if (!data.error) {
            this.update({ lan: data.enabled });
            this.lanRequest?.resolve();
          } else this.lanRequest?.reject(new Error(data.error));
          this.lanRequest = undefined;
          break;
        case "failure":
          failed = true;
          this.update({ connected: false, error: data.detail.sanitizedDetail });
          break;
        case "login": this.options.login(data.notice); break;
      }
    });
    child.on("error", () => this.update({ error: "无法启动本地工作站" }));
    child.once("close", () => {
      this.child = undefined;
      this.client?.close();
      this.client = undefined;
      this.lanRequest?.reject(new Error("工作站已退出"));
      this.lanRequest = undefined;
      clearTimeout(this.retry);
      if (this.terminating) return;
      this.update({ connected: false });
      if (failed || ++this.failures > 4) {
        if (!failed) this.update({ error: "本地工作站多次异常退出，请检查引擎安装" });
        return;
      }
      this.retry = setTimeout(() => this.start(), this.failures * 500);
    });
  }

  private async attach(child: ChildProcess, owner: Access) {
    const reconnect = () => {
      if (this.terminating || this.child !== child) return;
      this.update({ connected: false });
      this.retry = setTimeout(() => void this.attach(child, owner), 1000);
    };
    try {
      const client = await connect(owner, {
        random: n => randomBytes(n), socket: url => new WebSocket(url) as unknown as Socket,
      }, { afterSeq: this.last, onEvent: event => {
        this.last = event.seq;
        this.options.event(event);
      } });
      if (this.terminating || this.child !== child) return client.close();
      this.client = client;
      this.update({ connected: true, error: undefined });
      client.onClose(reconnect);
    } catch { reconnect(); }
  }

  async stop() {
    this.terminating = true;
    clearTimeout(this.retry);
    this.client?.close();
    const child = this.child;
    if (!child) return;
    const closed = once(child, "close").catch(() => {});
    if (child.connected) child.send({ type: "shutdown" });
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    await closed;
    clearTimeout(timer);
  }
}
