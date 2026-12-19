import { bytesToHex } from "@noble/hashes/utils.js";
import {
  EditorError, InvitationSchema, nativePermitted, permitted, type Access, type NativeMethod,
  type NativeParams, type NativeResult, type Params, type RemoteMethod,
  type Result, type StudioEvent, type Subscription, type Target,
} from "@ave/contracts";
import { NativeReview, type NativeReviewState } from "./native.js";
import {
  connect, download, Library, pair, stageUpload, upload, type Connection, type DownloadOptions, type Flow,
  type LibraryState, type MediaSource, type Transport, type UploadOptions, type Version,
} from "@ave/client-sdk";

type MobileRole = "viewer" | "operator";
export interface Saved {
  name: string;
  access: Access;
  device: string;
  role: MobileRole;
  seq: number;
  noticeKey: string;
  subscribed: boolean;
}
export interface Secrets {
  all(): Promise<Saved[]>;
  write(value: Saved): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface HostRow {
  key: string;
  name: string;
  role: MobileRole;
  connected: boolean;
  subscribed: boolean;
  problem?: string;
  library: LibraryState;
  native: NativeReviewState;
}
type Observer = (key: string, event: StudioEvent) => void;
const offline = () => new EditorError("UPSTREAM_UNAVAILABLE", "请先连接工作站", true);
type Action = Exclude<RemoteMethod, "notification.subscribe" | "download.chunk" | "voice.transcribe" | `upload.${string}`>;

/** Per-host connection, journal cursor and view. Secrets never enter a React snapshot. */
class Session {
  readonly library = new Library((method, params) => this.call(method, params), false);
  readonly native: NativeReview;
  private client?: Connection;
  private readonly waiting = new Set<() => void>();
  private problem?: string;
  private retry?: ReturnType<typeof setTimeout>;
  private flush?: ReturnType<typeof setTimeout>;
  private closed = false;
  private dialing = false;
  private failures = 0;
  private save = Promise.resolve();
  private off: () => void;
  private offNative: () => void;

  constructor(
    private saved: Saved, private transport: Transport, private secrets: Secrets,
    private observe: Observer, private changed: () => void, private revoke: (key: string) => void,
  ) {
    this.native = new NativeReview(
      (method, params) => this.callNative(method, params),
      this.saved.role,
    );
    this.off = this.library.subscribe(changed);
    this.offNative = this.native.subscribe(changed);
  }

  private callNative<M extends NativeMethod>(method: M, params: NativeParams<M>): Promise<NativeResult<M>> {
    if (!nativePermitted(this.saved.role, method)) {
      throw new EditorError("PERMISSION_DENIED", "当前设备角色无权执行该原生操作");
    }
    if (!this.client?.connected) throw offline();
    return (this.client.call as unknown as <K extends NativeMethod>(m: K, p: NativeParams<K>) => Promise<NativeResult<K>>)(method, params);
  }

  row(): HostRow {
    const { name, access, role, subscribed } = this.saved;
    return { key: access.key, name, role, subscribed, problem: this.problem,
      connected: !!this.client?.connected, library: this.library.get(), native: this.native.snapshot };
  }

  private persist() {
    clearTimeout(this.flush);
    this.flush = undefined;
    const snapshot = { ...this.saved };
    this.save = this.save.catch(() => {}).then(() => this.secrets.write(snapshot));
    return this.save;
  }

  private event = (event: StudioEvent) => {
    if (this.closed) return;
    this.saved.seq = event.seq;
    this.library.event(event);
    if (event.project) void this.native.event(event.seq, event.project);
    this.observe(this.saved.access.key, event);
    if (!this.flush) this.flush = setTimeout(() => {
      void this.persist().catch(() => { this.problem = "无法保存同步进度"; this.changed(); });
    }, 1500);
  };

  attach(client: Connection) {
    if (this.closed) return client.close();
    if (client.device !== this.saved.device || client.role !== this.saved.role) {
      client.close(); this.revoke(this.saved.access.key); return;
    }
    this.client = client;
    this.saved.seq = client.seq;
    this.failures = 0; this.problem = undefined;
    client.subscribe(this.event);
    client.onClose(error => this.lost(error));
    for (const ready of this.waiting) ready();
    this.library.open();
    this.changed();
  }

  async dial() {
    if (this.closed || this.dialing || this.client?.connected) return;
    clearTimeout(this.retry);
    this.dialing = true;
    // Handshake and the first replay batch may arrive in the same socket tick.
    const replay: StudioEvent[] = [];
    let attached = false;
    try {
      const client = await connect(this.saved.access, this.transport, {
        afterSeq: this.saved.seq, onEvent: event => { if (!attached) replay.push(event); },
      });
      attached = true;
      this.attach(client);
      for (const event of replay) this.event(event);
    } catch (error) { this.lost(error); }
    finally { this.dialing = false; }
  }

  private lost(error: unknown) {
    if (this.closed) return;
    this.library.pause();
    this.client = undefined;
    if (error instanceof EditorError && error.code === "UNAUTHENTICATED") {
      this.revoke(this.saved.access.key); return;
    }
    if (error instanceof EditorError && error.code === "NEEDS_RECONCILIATION") this.saved.seq = 0;
    this.problem = "连接中断，正在重连";
    this.changed();
    clearTimeout(this.retry);
    this.retry = setTimeout(() => void this.dial(), Math.min(30_000, 800 * 2 ** Math.min(6, this.failures++)));
  }

  private connection() {
    if (!this.client?.connected || this.closed) throw offline();
    return this.client;
  }
  async call<M extends Action>(method: M, params: Params<M>): Promise<Result<M>> {
    if (!permitted(this.saved.role, method)) throw new EditorError("PERMISSION_DENIED", "当前设备仅可审片");
    return this.connection().call(method, params);
  }
  download(target: Target, write: (chunk: Uint8Array) => Promise<void>, flow: DownloadOptions = {}) {
    return download(this.connection(), target, write, { chunkSize: 64 * 1024, ...flow });
  }
  private reconnected(signal?: AbortSignal) {
    return new Promise<Connection>((resolve, reject) => {
      const ready = () => {
        this.waiting.delete(ready);
        signal?.removeEventListener("abort", ready);
        if (signal?.aborted || this.closed) reject(new EditorError("CANCELLED", "传输已取消"));
        else if (this.client?.connected) resolve(this.client);
        else reject(offline());
      };
      if (signal?.aborted || this.closed || this.client?.connected) return ready();
      this.waiting.add(ready);
      signal?.addEventListener("abort", ready, { once: true });
    });
  }

  upload(project: Version, source: MediaSource, flow: UploadOptions) {
    return upload(this.connection(), project, source, {
      chunkSize: 64 * 1024, ...flow, reconnect: () => this.reconnected(flow.signal),
    });
  }
  async transcribe(project: Version, source: MediaSource, flow: Flow) {
    const client = this.connection();
    const receipt = await stageUpload(client, project, source, { ...flow, chunkSize: 64 * 1024, place: false });
    return client.call("voice.transcribe", receipt);
  }
  async notifications(input: Omit<Subscription, "key"> | null) {
    await this.connection().call("notification.subscribe", input && { ...input, key: this.saved.noticeKey });
    this.saved.subscribed = !!input;
    await this.persist();
    this.changed();
  }

  async stop(forget = false) {
    if (this.closed) return;
    this.closed = true;
    for (const ready of this.waiting) ready();
    this.off();
    this.offNative();
    clearTimeout(this.retry); clearTimeout(this.flush);
    this.client?.close();
    this.library.pause();
    if (!forget) return this.persist();
    await this.save.catch(() => {});
    await this.secrets.remove(this.saved.access.key);
  }
}

export class Fleet {
  private readonly hosts = new Map<string, Session>();
  private readonly listeners = new Set<() => void>();
  private current: HostRow[] = [];

  constructor(private transport: Transport, private secrets: Secrets, private observe: Observer) {}
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  get = () => this.current;
  private changed = () => {
    this.current = [...this.hosts.values()].map(s => s.row());
    for (const notify of this.listeners) notify();
  };

  session(key: string) {
    const session = this.hosts.get(key);
    if (!session) throw offline();
    return session;
  }
  private mount(saved: Saved) {
    const host = new Session(saved, this.transport, this.secrets, this.observe, this.changed,
      key => { void this.remove(key).catch(() => {}); });
    this.hosts.set(saved.access.key, host);
    this.changed();
    return host;
  }

  async add(code: string, name: string) {
    if (code.length > 8192) throw new Error("不是 AVE 配对码");
    let parsed: unknown;
    try { parsed = JSON.parse(code); } catch { throw new Error("无法读取配对码"); }
    const result = InvitationSchema.safeParse(parsed);
    if (!result.success || result.data.expiresAt < Date.now()) throw new Error("配对码无效或已过期");
    const { data } = result;
    if (this.hosts.has(data.key)) throw new Error("已连接这台工作站");
    const client = await pair(data, name, this.transport);
    try {
      if (client.role !== data.role) throw new Error("配对权限不匹配");
      const saved: Saved = { name: data.name, access: client.access, device: client.device, role: client.role,
        seq: client.seq, noticeKey: bytesToHex(this.transport.random(32)), subscribed: false };
      await this.secrets.write(saved);
      this.mount(saved).attach(client);
      return data.key;
    } catch (error) { client.close(); throw error; }
  }

  async restore() {
    const saved = await this.secrets.all();
    await Promise.all(saved.filter(item => !this.hosts.has(item.access.key)).map(value => this.mount(value).dial()));
  }
  resume() {
    for (const host of this.hosts.values()) void host.dial();
  }
  async remove(key: string) {
    const host = this.hosts.get(key);
    this.hosts.delete(key); this.changed();
    await host?.stop(true);
  }
  async stop() {
    const hosts = [...this.hosts.values()];
    this.hosts.clear(); this.changed();
    await Promise.all(hosts.map(h => h.stop()));
  }
}
