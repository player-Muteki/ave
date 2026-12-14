import { randomBytes, createHash } from "node:crypto";
import { AsyncEntry } from "@napi-rs/keyring";
import { editorFailure, noticeFor, SubscriptionSchema, type Subscription, type StudioEvent } from "@ave/contracts";
import { sealNotice, type Sealed } from "@ave/protocol";
import type { Store } from "./store.js";
import { Serial } from "./serial.js";

export interface PushChannel {
  store(id: string, value: Subscription | null): Promise<void>;
  read(id: string): Promise<Subscription | undefined>;
  deliver(target: Subscription, data: Sealed, signal: AbortSignal): Promise<boolean>;
}

export function expoChannel(root: string): PushChannel {
  const service = "AVE.Notice." + createHash("sha256").update(root).digest("hex").slice(0, 24);
  return {
    async store(id, value) {
      const entry = new AsyncEntry(service, id);
      if (value) await entry.setPassword(JSON.stringify(value));
      else await entry.deleteCredential();
    },
    async read(id) {
      const data = await new AsyncEntry(service, id).getPassword();
      if (data) return SubscriptionSchema.parse(JSON.parse(data));
    },
    async deliver({ to, platform }, data, signal) {
      const response = await fetch("https://exp.host/--/api/v2/push/send", {
        method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ to, contentAvailable: true, data: { ave: data }, ttl: 900,
          priority: platform === "ios" ? "normal" : "high" }),
        redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      });
      if (!response.ok) throw new Error("通知服务不可用");
      const reply = await response.json() as { data?: unknown };
      const ticket = Array.isArray(reply.data) ? reply.data[0] : reply.data;
      if (ticket?.details?.error === "DeviceNotRegistered") return false;
      if (ticket?.status !== "ok") throw new Error("无法投递通知");
      return true;
    },
  };
}

export class PushBroker {
  private readonly serial = new Serial();
  private readonly live = new Map<string, AbortController>();
  private readonly off: () => void;

  constructor(private store: Store, private channel: PushChannel) {
    // Only membership is persisted in the project database. Each mobile token
    // and independent XChaCha key stay in an OS-protected credential entry.
    store.db.exec("CREATE TABLE IF NOT EXISTS subscribers(device TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE) STRICT");
    this.off = store.subscribe(event => this.notify(event));
  }

  private enabled(id: string) {
    return !!this.store.db.prepare("SELECT 1 FROM subscribers WHERE device=?").get(id);
  }

  set(id: string, next: Subscription | null) {
    this.live.get(id)?.abort();
    return this.serial.run(id, async () => {
      if (!this.store.db.prepare("SELECT 1 FROM devices WHERE id=?").get(id)) editorFailure("UNAUTHENTICATED", "设备已吊销");
      if (!next && !this.enabled(id)) return null;
      this.store.db.prepare("DELETE FROM subscribers WHERE device=?").run(id);
      try {
        await this.channel.store(id, next);
        if (next) this.store.db.prepare("INSERT INTO subscribers VALUES(?)").run(id);
      } catch { editorFailure("CAPABILITY_UNAVAILABLE", "无法更新系统凭据库中的通知设置"); }
      return null;
    });
  }

  revoke(id: string) {
    this.live.get(id)?.abort();
    // Membership is already removed by ON DELETE CASCADE.
    void this.serial.run(id, () => this.channel.store(id, null)).catch(() => {});
  }

  private notify(event: StudioEvent) {
    if (!event.notify) return;
    for (const row of this.store.db.prepare("SELECT device FROM subscribers").all()) {
      const id = String(row.device);
      void this.serial.run(id, async () => {
        if (!this.enabled(id) || Date.now() - event.at > 900_000) return;
        const subscription = await this.channel.read(id);
        if (!subscription || !this.enabled(id)) return;
        const p = this.store.workspace(event.project);
        const value = p.notify && noticeFor(event, p.name);
        if (!value) return;
        const ctl = new AbortController();
        this.live.set(id, ctl);
        try {
          const sealed = sealNotice(subscription.key, value, randomBytes(24));
          if (!await this.channel.deliver(subscription, sealed, ctl.signal)) {
            this.store.db.prepare("DELETE FROM subscribers WHERE device=?").run(id);
            await this.channel.store(id, null);
          }
        } finally { this.live.delete(id); }
      }).catch(() => {
        // A transient push failure cannot affect the edit or its durable event.
        // Reconnecting clients replay the journal starting from their last seq.
      });
    }
  }

  drain() { return this.serial.drain(); }
  async close() {
    this.off();
    for (const ctl of this.live.values()) ctl.abort();
    await this.drain();
  }
}
