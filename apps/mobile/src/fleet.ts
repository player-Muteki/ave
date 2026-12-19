import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  EditorError, InvitationSchema, NativeExportFormatSchema, nativeV4Permitted,
  type Access, type BlobRef, type NativeExportFormat, type NativeV4Method,
  type NativeV4Params, type NativeV4Result, type StudioEvent, type Subscription,
} from "@ave/contracts/native";
import { NativeReview, type NativeReviewState } from "./native.js";
import {
  connect, downloadNativeExport, pair,
  type Connection, type NativeDownloadOptions, type Transport,
} from "@ave/client-sdk";

type MobileRole = "viewer" | "operator";
/** The export formats the v4 contract supports; the phone never keeps a narrower duplicate list. */
export const NATIVE_EXPORT_FORMATS: readonly NativeExportFormat[] = NativeExportFormatSchema.options;

/**
 * A stable idempotency key for one logical export request. The daemon scopes
 * it by device and project and binds it into the approval digest, so a retry
 * of the same request returns the original pending approval instead of
 * creating a duplicate.
 */
export function nativeExportRequestId(input: {
  project: string; revision: string; format: NativeExportFormat; burnCaptions?: boolean;
  /** Previous approval digest when the user explicitly requests a renewal. */
  attempt?: string;
}): string {
  const key = JSON.stringify([
    input.project, input.revision, input.format, input.burnCaptions ?? null, input.attempt ?? null,
  ]);
  return "native-export-" + bytesToHex(sha256(utf8ToBytes(key))).slice(0, 32);
}

/**
 * Salt for an explicit renewal, taken from the newest terminal request in the
 * daemon's newest-first list. Live pending/approved requests do not renew
 * themselves; expired ones do because the daemon also refuses their download.
 * Retrying a renewal keeps the same salt and therefore one ID.
 */
export function nativeExportRenewalAttempt(
  items: readonly { revision: string; state: string; digest: string; expiresAt?: number }[],
  revision: string,
): string | undefined {
  const now = Date.now();
  return items.find(item => {
    if (item.revision !== revision) return false;
    if (item.state === "expired" || item.state === "refused") return true;
    return item.expiresAt !== undefined && item.expiresAt <= now &&
      (item.state === "pending" || item.state === "claimed" || item.state === "approved");
  })?.digest;
}

/**
 * Where a controlled download goes. The writer stages bytes and publishes
 * only on commit, after the SDK has verified every chunk and the whole blob;
 * abort discards the staged bytes on any failure.
 */
export interface NativeExportWriter {
  write(chunk: Uint8Array): Promise<void>;
  commit(delivery: { blob: BlobRef; revision: string }): Promise<string>;
  abort(): Promise<void>;
}
export interface NativeExportDestination {
  open(target: { project: string; digest: string }): NativeExportWriter;
}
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
  native: NativeReviewState;
}
type Observer = (key: string, event: StudioEvent) => void;
const offline = () => new EditorError("UPSTREAM_UNAVAILABLE", "请先连接工作站", true);

/** Per-host connection, journal cursor and view. Secrets never enter a React snapshot. */
export class Session {
  readonly native: NativeReview;
  private client?: Connection;
  private problem?: string;
  private retry?: ReturnType<typeof setTimeout>;
  private flush?: ReturnType<typeof setTimeout>;
  private closed = false;
  private dialing = false;
  private failures = 0;
  private save = Promise.resolve();
  private offNative: () => void;

  constructor(
    private saved: Saved, private transport: Transport, private secrets: Secrets,
    private observe: Observer, private changed: () => void, private revoke: (key: string) => void,
  ) {
    this.native = new NativeReview(
      (method, params) => this.callNative(method, params),
      this.saved.role,
      this.saved.seq,
    );
    this.offNative = this.native.subscribe(changed);
  }

  private callNative<M extends NativeV4Method>(method: M, params: NativeV4Params<M>): Promise<NativeV4Result<M>> {
    if (!nativeV4Permitted(this.saved.role, method)) {
      throw new EditorError("PERMISSION_DENIED", "当前设备角色无权执行该原生操作");
    }
    return this.connection().call(method, params);
  }

  row(): HostRow {
    const { name, access, role, subscribed } = this.saved;
    return { key: access.key, name, role, subscribed, problem: this.problem,
      connected: !!this.client?.connected, native: this.native.snapshot };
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
    void this.native.refresh();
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
  listNativeProjects(offset = 0) {
    return this.callNative("native.project.list", { offset });
  }
  listNativeExports(project: string, offset = 0) {
    return this.callNative("native.export.list", { project, offset });
  }
  requestNativeExport(
    project: string,
    revision: string,
    format: NativeExportFormat,
    burnCaptions?: boolean,
    attempt?: string,
  ) {
    const requestId = nativeExportRequestId({ project, revision, format, burnCaptions, attempt });
    return this.callNative("native.export.request", {
      project, revision, format, requestId, ...(burnCaptions !== undefined ? { burnCaptions } : {}),
    });
  }
  async downloadNative(project: string, digest: string,
    destination: NativeExportDestination, flow: NativeDownloadOptions = {}): Promise<string> {
    if (!nativeV4Permitted(this.saved.role, "native.export.download")) {
      throw new EditorError("PERMISSION_DENIED", "当前设备没有下载交付文件的权限");
    }
    const writer = destination.open({ project, digest });
    try {
      // The SDK verifies every chunk and the whole-object digest before
      // returning; the destination re-verifies what reached disk on commit.
      const done = await downloadNativeExport(this.connection(), { project, digest },
        chunk => writer.write(chunk), { chunkSize: 64 * 1024, ...flow });
      return await writer.commit(done);
    } catch (error) {
      await writer.abort();
      throw error;
    }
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
    this.offNative();
    clearTimeout(this.retry); clearTimeout(this.flush);
    this.client?.close();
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
