import {
  AccessSchema, EditorError, InvitationSchema, ResponseSchema,
  isNativeV4Method, nativeV4Operations,
  type Access, type Auth, type EventListener, type Invitation,
  type NativeV4Method, type NativeV4Params, type NativeV4Result, type Role,
} from "@ave/contracts/native";

/** The only protocol accepted by this native-only client and daemon. */
export const CLIENT_PROTOCOL = 4 as const;
export const NATIVE_ONLY_PROTOCOL = 4 as const;
import { Records, initiate } from "@ave/protocol";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

export interface Socket {
  binaryType: string;
  onopen: null | (() => void);
  onmessage: null | ((event: { data: ArrayBuffer }) => void);
  onclose: null | ((event: { code: number }) => void);
  onerror: null | (() => void);
  send(packet: Uint8Array): void;
  close(): void;
}
export type Transport = { socket(url: string): Socket; random(count: number): Uint8Array };
export type Resume = { afterSeq?: number; onEvent?: EventListener; timeoutMs?: number; protocol?: 4 };
type Pending = {
  method: NativeV4Method;
  resolve(value: { result: unknown; body: Uint8Array }): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};
const disconnected = () => new EditorError("UPSTREAM_UNAVAILABLE", "工作站连接中断", true);

export class Connection {
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<EventListener>();
  private readonly closed = new Set<(reason: EditorError) => void>();
  private stopped?: EditorError;
  private records?: Records;
  private nextId = 1;
  private position: number;
  private readonly protocol: 4;
  private identity?: { role: Role; device: string; latest: number };

  private constructor(readonly access: Access, private readonly socket: Socket, resume: Resume) {
    this.protocol = resume.protocol ?? CLIENT_PROTOCOL;
    this.position = resume.afterSeq ?? 0;
    if (resume.onEvent) this.listeners.add(resume.onEvent);
  }

  get role() { return this.identity!.role; }
  get device() { return this.identity!.device; }
  get seq() { return this.position; }
  get connected() { return !!this.identity && !this.stopped; }

  static async dial(access: Access, transport: Transport, resume: Resume, pair?: Auth["pair"]) {
    for (const url of access.urls) {
      try {
        const client = new Connection(access, transport.socket(url), resume);
        await client.handshake(transport.random(32), resume.timeoutMs ?? 7000, pair);
        return client;
      } catch (e) {
        if (e instanceof EditorError && !e.retryable) throw e;
      }
    }
    throw disconnected();
  }

  private handshake(secret: Uint8Array, timeout: number, pair?: Auth["pair"]) {
    return new Promise<void>((resolve, reject) => {
      const state = initiate(hexToBytes(this.access.key), secret);
      secret.fill(0);
      const socket = this.socket;
      const timer = setTimeout(() => this.shutdown(disconnected()), timeout);
      const off = this.onClose(error => { clearTimeout(timer); reject(error); });
      socket.binaryType = "arraybuffer";
      socket.onopen = () => socket.send(state.message);
      socket.onerror = () => this.shutdown(disconnected());
      socket.onclose = ({ code }) => this.shutdown(code === 4003
        ? new EditorError("UNAUTHENTICATED", "设备授权已撤销") : disconnected());
      socket.onmessage = ({ data }) => {
        if (this.stopped) return;
        try {
          if (!(data instanceof ArrayBuffer)) throw new Error("Invalid wire data");
          const packet = new Uint8Array(data);
          if (!this.records) {
            if (packet.length !== 48) throw new Error("Invalid NK reply");
            this.records = new Records(state.finish(packet).channel);
            this.send({
              type: "auth", token: this.access.token, afterSeq: this.seq, pair,
              protocol: this.protocol,
            });
            return;
          }
          const envelope = this.records.receive(packet);
          if (!envelope) return;
          const msg = ResponseSchema.parse(envelope.header);
          if (msg.type !== "ok" && envelope.body.length) throw new Error("Unexpected body");
          if (msg.type === "error") {
            const error = new EditorError(msg.code, msg.sanitizedDetail, msg.retryable);
            if (!msg.id) return this.shutdown(error);
            this.take(msg.id)?.reject(error);
          } else if (msg.type === "ready") {
            if (this.identity || msg.latest < this.seq) throw new Error("Invalid position");
            this.identity = msg;
            clearTimeout(timer);
            off();
            resolve();
          } else if (msg.type === "events") {
            if (!this.identity) throw new Error("Missing identity");
            for (const event of msg.events) {
              if (event.seq !== this.position + 1) throw new Error("Noncontiguous sequence");
              this.position = event.seq;
              for (const fn of this.listeners) fn(event);
            }
            this.send({ type: "ack", through: this.seq });
          } else {
            const request = this.take(msg.id);
            if (!request) return; // Response to a timed-out call.
            const method = request.method as string;
            if (!isNativeV4Method(method)) {
              return request.reject(new EditorError("SCHEMA_UNSUPPORTED", "此版本只提供原生方法"));
            }
            const output = nativeV4Operations[method].output;
            const parsed = output.safeParse(msg.result);
            if (!parsed.success) return request.reject(new EditorError("SCHEMA_UNSUPPORTED", "工作站响应格式错误"));
            request.resolve({ result: parsed.data, body: envelope.body });
          }
        } catch { this.shutdown(disconnected()); }
      };
    });
  }

  private send(header: unknown, data?: Uint8Array) {
    if (!this.records || this.stopped) throw disconnected();
    for (const packet of this.records.send(header, data)) this.socket.send(packet);
  }

  private take(id: number) {
    const call = this.pending.get(id);
    if (call) { clearTimeout(call.timer); this.pending.delete(id); }
    return call;
  }

  async exchange<M extends NativeV4Method>(method: M, params: NativeV4Params<M>, body?: Uint8Array):
    Promise<{ result: NativeV4Result<M>; body: Uint8Array }>;
  async exchange(method: NativeV4Method, params: unknown, body?: Uint8Array):
    Promise<{ result: unknown; body: Uint8Array }> {
    return this.request(method, params, body);
  }

  async call<M extends NativeV4Method>(method: M, params: NativeV4Params<M>): Promise<NativeV4Result<M>>;
  async call(method: NativeV4Method, params: unknown): Promise<unknown> {
    return (await this.request(method, params)).result;
  }

  private async request(method: NativeV4Method, params: unknown, body?: Uint8Array) {
    if (this.stopped) throw this.stopped;
    const id = this.nextId++;
    const response = await new Promise<{ result: unknown; body: Uint8Array }>((resolve, reject) => {
      const timer = setTimeout(() => this.take(id)?.reject(new EditorError("UPSTREAM_UNAVAILABLE", "工作站响应超时，请先同步状态")),
        method === "model.login" ? 16 * 60_000 : 120_000);
      this.pending.set(id, { method, resolve, reject, timer });
      try { this.send({ type: "call", id, method, params }, body); }
      catch { this.shutdown(disconnected()); }
    });
    return response;
  }

  subscribe(fn: EventListener) {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  onClose(fn: (reason: EditorError) => void) {
    if (this.stopped) fn(this.stopped);
    else this.closed.add(fn);
    return () => { this.closed.delete(fn); };
  }

  close() { this.shutdown(new EditorError("CANCELLED", "已断开连接")); }

  private shutdown(reason: EditorError) {
    if (this.stopped) return;
    this.stopped = reason;
    this.records?.close();
    this.socket.close();
    for (const id of this.pending.keys()) this.take(id)!.reject(reason);
    for (const fn of this.closed) fn(reason);
    this.closed.clear();
    this.listeners.clear();
  }
}

export function connect(access: Access, transport: Transport, resume: Resume = {}) {
  return Connection.dial(AccessSchema.parse(access), transport, resume);
}

export function pair(invite: Invitation, name: string, transport: Transport, resume: Resume = {}) {
  const { protocol, urls, key, ticket } = InvitationSchema.parse(invite);
  const token = bytesToHex(transport.random(32));
  return Connection.dial({ protocol, urls, key, token }, transport, resume, { ticket, name });
}
