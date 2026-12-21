import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { ContentAddressedStore } from "@ave/cas";
import type { EventListener } from "@ave/contracts/native";
import { Assistant } from "./pi/assistant.js";
import type { ModelOptions } from "./pi/models.js";
import { Devices } from "./devices.js";
import { PushBroker, expoChannel, type PushChannel } from "./push.js";
import { Store } from "./store.js";
import { NativeProjectService } from "./native/service.js";
import { identifyRenderEngine, RenderCache } from "./native/cache.js";
import { binaries } from "./runtime.js";

export interface StudioOptions {
  root: string;
  models?: ModelOptions;
  push?: PushChannel;
}

/** The native-only daemon composition root. No legacy engine is constructed. */
export class Studio {
  private readonly store: Store;
  readonly native: NativeProjectService;
  private readonly cas: ContentAddressedStore;
  private readonly assistant: Assistant;
  readonly devices: Devices;
  readonly push: PushBroker;
  private closed = false;

  static async open(options: StudioOptions) {
    await mkdir(options.root, { recursive: true, mode: 0o700 });
    const root = await realpath(options.root);
    const engineVersion = await identifyRenderEngine(root);
    const studio = new Studio(root, options, engineVersion);
    try {
      await studio.cas.initialize();
      await studio.store.staging.recover();
      await studio.native.media.clearExpired();
      return studio;
    } catch (error) {
      await studio.close();
      throw error;
    }
  }

  private constructor(readonly root: string, options: StudioOptions, engineVersion: string) {
    this.store = new Store(root);
    this.devices = new Devices(this.store, device => {
      this.push.revoke(device);
      this.native.media.revoke(device);
    });
    this.push = new PushBroker(this.store, options.push ?? expoChannel(root));
    this.cas = new ContentAddressedStore(join(root, "cas"));
    this.native = new NativeProjectService(this.store.db, this.cas, root, {
      journal: this.store,
      cache: new RenderCache(join(root, ".artifacts", "native-render-cache"), this.cas, engineVersion),
      pixelweaveExecutable: process.env.AVE_PIXELWEAVE ?? binaries.pixelweave,
    });
    this.assistant = new Assistant(this, this.store, this.cas, options.models);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.native.drain();
    await this.assistant.close();
    await this.push.close();
    this.store.close();
  }

  waitForTurn(id: string) { return this.assistant.wait(id); }
  stop(id: string) {
    this.assistant.nativeLog.get(id);
    return this.assistant.stop(id);
  }
  get models() { return this.assistant.models; }
  get nativeChat() {
    return {
      askNative: this.assistant.askNative.bind(this.assistant),
      stop: this.assistant.stop.bind(this.assistant),
      nativeLog: this.assistant.nativeLog,
    };
  }
  subscribe(listener: EventListener) { return this.store.subscribe(listener); }
  events(afterSeq: number, limit?: number) { return this.store.events(afterSeq, limit); }
  latest() { return this.store.latest(); }

  activity() {
    const row = this.store.db.prepare(`
      SELECT (SELECT COUNT(*) FROM native_pending_exports WHERE state='pending') AS approvals,
             (SELECT COUNT(*) FROM native_turns WHERE status IN ('running','queued','waiting')) AS turns
    `).get()!;
    return { jobs: 0, approvals: Number(row.approvals), turns: Number(row.turns) };
  }
}
