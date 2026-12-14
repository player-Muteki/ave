import type { Checkout, Cursor, Project, Target } from "@ave/contracts";
import { readRange } from "./cut-media.js";

type Snapshot = { cursor: Cursor; revision: number; bytes?: Uint8Array };
type Notice = "save-request" | "export-request" | "import-request" | "changed" | "back" | "chat";
const origin = "ave://cut";
async function file(target: Target, signal: AbortSignal) {
  const response = await fetch(window.ave.media(target), { signal });
  if (!response.ok) throw new Error("无法读取精剪素材，请检查工作站连接");
  return response.blob();
}

/** The embedded editor gets only this checkout. It cannot name a host file,
 * send a Daemon RPC, initiate a download or read the review frame. */
export class WebEditor {
  private readonly abort = new AbortController();
  private readonly reads: MessageEvent[] = [];
  private activeReads = 0;
  private pending?: { resolve(s: Snapshot): void; reject(error: Error): void };
  private deadline?: ReturnType<typeof setTimeout>;
  constructor(
    private frame: HTMLIFrameElement,
    private checkout: Checkout,
    private step: (progress: string) => void,
    private notice: (kind: Notice) => void,
    private fail: (error: Error) => void,
  ) {
    addEventListener("message", this.receive, { signal: this.abort.signal });
    this.deadline = setTimeout(() => fail(new Error("FilmCraft 启动超时，请检查引擎文件或使用原生精剪")), 60_000);
    this.step("正在启动 FilmCraft");
    frame.src = origin + "/cut.html?fresh&empty";
  }

  private send(name: string, detail: Record<string, unknown> = {}) {
    this.frame.contentWindow?.postMessage({ name, ...detail }, origin);
  }
  private receive = (event: MessageEvent) => {
    if (event.source !== this.frame.contentWindow || event.origin !== origin || !event.data) return;
    const d = event.data;
    switch (d.name) {
      case "read": {
        const port = event.ports[0];
        if (!port) return;
        if (this.reads.length >= 128) { port.postMessage(null); port.close(); return; }
        this.reads.push(event);
        this.drain();
        break;
      }
      case "ready":
        clearTimeout(this.deadline);
        void this.mount().catch(error => { if (!this.abort.signal.aborted) this.fail(error); });
        break;
      case "mounted": clearTimeout(this.deadline); this.step(""); break;
      case "failed": {
        const error = new Error("FilmCraft · " + String(d.message));
        if (this.pending) this.pending.reject(error);
        else this.fail(error);
        break;
      }
      case "snapshot": this.pending?.resolve(d); break;
      case "shortcut": this.notice(d.key === "1" ? "back" : "chat"); break;
      case "changed": case "save-request": case "export-request": case "import-request": this.notice(d.name);
    }
  };

  private drain() {
    while (this.activeReads < 4 && this.reads.length && !this.abort.signal.aborted) {
      const { data, ports: [port] } = this.reads.shift()!;
      this.activeReads++;
      void readRange(this.checkout, data, this.abort.signal, (target, init) => fetch(window.ave.media(target), init))
        .then(bytes => port.postMessage(bytes, [bytes]), () => port.postMessage(null))
        .finally(() => { port.close(); this.activeReads--; this.drain(); });
    }
  }

  private async mount() {
    const document = await file({ kind: "cut", id: this.checkout.id }, this.abort.signal);
    this.step("同步时间线和选区");
    this.deadline = setTimeout(() => this.fail(new Error("工作副本加载超时，请尝试原生精剪")), 120_000);
    this.send("mount", { project: document, checkout: this.checkout });
  }

  async save(leave: boolean): Promise<Project> {
    if (this.pending) throw new Error("上一份工作副本仍在保存");
    const { project, version, id } = this.checkout;
    const timeout = setTimeout(() => this.pending?.reject(new Error("编辑器没有响应，工作副本仍保留在窗口中")), 45_000);
    try {
      const snapshot = await new Promise<Snapshot>((resolve, reject) => {
        this.pending = { resolve, reject };
        this.send("save");
      });
      clearTimeout(timeout);
      const p = await window.ave.saveCut({ project, version, lease: id, cursor: snapshot.cursor, leave }, snapshot.bytes);
      this.checkout = { ...this.checkout, cursor: p.cursor, revision: p.revision, version: p.version };
      this.send("published", { revision: snapshot.revision });
      return p;
    } finally { this.pending = undefined; clearTimeout(timeout); }
  }
  pause() { this.send("pause"); }
  close() {
    clearTimeout(this.deadline);
    this.pending?.reject(new Error("精剪视图已关闭"));
    this.abort.abort();
    for (const event of this.reads.splice(0)) event.ports[0].close();
  }
}
