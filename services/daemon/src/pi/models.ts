import { createServer } from "node:net";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { AuthEvent, AuthOperationOptions, Credential, CredentialStore } from "@earendil-works/pi-ai";
import { CredentialEntry } from "../credential-entry.js";
import { sha256Bytes } from "@ave/cas";
import { EditorError, ModelCatalogSchema, editorFailure } from "@ave/contracts";
import { Serial } from "../serial.js";

type Credentials = Record<string, Credential>;

// Mirror the chat defaults of Pi 1.10.0's model-resolver. The SDK exports its
// catalog but not its defaultModelPerProvider table. Never invent an endpoint
// or a model outside the configured, currently available providers.
const piDefaults = new Map([
  ["openai-codex", "gpt-6.2-sol"], ["openai", "gpt-6.2-sol"],
  ["anthropic", "claude-opus-5-5"], ["google", "gemini-4-argon"], ["deepseek", "deepseek-flash"],
]);

/** Pi performs token refresh inside modify(). All processes for a data directory
 * share the same daemon lease. No auth.json, API key or refresh token in SQLite. */
export class KeyringStore implements CredentialStore {
  private readonly serial = new Serial();
  private snapshot?: Promise<Credentials>;
  private readonly account: string;

  constructor(root: string) {
    this.account = sha256Bytes(Buffer.from(root)).slice(0, 24);
  }

  private entry() { return new CredentialEntry("AVE.Pi", this.account); }

  private load() {
    return this.snapshot ??= Promise.resolve().then(() => this.entry().getPassword()).then(text =>
      (text ? JSON.parse(text) : {}) as Credentials).catch(() => {
        this.snapshot = undefined;
        return editorFailure("CAPABILITY_UNAVAILABLE", "系统凭据库不可用");
      });
  }

  async read(id: string, options?: AuthOperationOptions) {
    options?.signal?.throwIfAborted();
    const data = await this.load();
    return Object.hasOwn(data, id) ? data[id] : undefined;
  }

  async list(options?: AuthOperationOptions) {
    options?.signal?.throwIfAborted();
    return Object.entries(await this.load()).map(([providerId, c]) => ({ providerId, type: c.type }));
  }

  modify(id: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>, options?: AuthOperationOptions) {
    return this.serial.run("keyring", async () => {
      const old = await this.read(id, options);
      const next = await fn(old);
      if (!next) return old;
      const values = { ...await this.load(), [id]: next };
      await this.entry().setPassword(JSON.stringify(values), options?.signal);
      this.snapshot = Promise.resolve(values);
      return next;
    });
  }

  delete(id: string, options?: AuthOperationOptions) {
    return this.serial.run("keyring", async () => {
      const values = { ...await this.load() };
      if (!Object.hasOwn(values, id)) return;
      delete values[id];
      if (Object.keys(values).length) await this.entry().setPassword(JSON.stringify(values), options?.signal);
      else await this.entry().deleteCredential(options?.signal);
      this.snapshot = Promise.resolve(values);
    });
  }
}

export type LoginNotice = Extract<AuthEvent, { type: "device_code" | "auth_url" }>;
export type ModelOptions = {
  credentials?: CredentialStore;
  local?: { id: string; baseUrl: string; vision: boolean };
  showLogin?: (notice: LoginNotice) => void;
};

// Pi 1.10 falls back to pasted codes when its fixed Codex port is busy.
// AVE never takes a pasted callback through the renderer. Check that Pi can
// bind locally before opening the system browser and offer device login if not.
async function checkBrowserCallback() {
  const host = process.env.PI_OAUTH_CALLBACK_HOST || "127.0.0.1";
  const local = ["127.0.0.1", "::1", "localhost"].includes(host);
  const ready = local && await new Promise<boolean>(resolve => {
    const probe = createServer(socket => socket.destroy());
    probe.once("error", () => resolve(false));
    probe.listen(1455, host, () => probe.close(() => resolve(true)));
  });
  if (!ready) editorFailure("CAPABILITY_UNAVAILABLE", "浏览器登录需要本机回调端口 1455，请改用设备码登录");
}

export class PiModels {
  private runtime?: Promise<ModelRuntime>;
  private readonly credentials: CredentialStore;
  private loginController?: AbortController;
  constructor(root: string, private readonly options: ModelOptions = {},
    private readonly preferences: { preferredModel: string | null } = { preferredModel: null }) {
    this.credentials = options.credentials ?? new KeyringStore(root);
  }

  private async create() {
    const local = this.options.local;
    // A headless workstation may have no login session. In that case only a
    // configured loopback model can run. Writes always require the native vault.
    const vault = this.credentials;
    function unavailable<T>(error: unknown, value: T) {
      if (local && error instanceof EditorError && error.code === "CAPABILITY_UNAVAILABLE") return value;
      throw error;
    }
    const credentials: CredentialStore = {
      list: async opts => vault.list(opts).catch(e => unavailable(e, [])),
      read: async (id, opts) => vault.read(id, opts).catch(e => unavailable(e, undefined)),
      modify: (id, fn, opts) => vault.modify(id, fn, opts),
      delete: (id, opts) => vault.delete(id, opts),
    };
    const runtime = await ModelRuntime.create({
      credentials, modelsPath: null, allowModelNetwork: false, oauthProviders: ["openai-codex"],
    });
    if (local) {
      const url = new URL(local.baseUrl);
      if (!["http:", "https:"].includes(url.protocol) || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
          || url.password || url.username || url.search || url.hash) editorFailure("INVALID_ARGUMENT", "本地模型仅允许回环地址");
      runtime.registerProvider("ave-local", {
        name: "本机", api: "openai-completions", apiKey: "local-unauthenticated", baseUrl: local.baseUrl,
        models: [{ id: local.id, name: local.id, reasoning: false,
          input: local.vision ? ["text", "image"] : ["text"], contextWindow: 65_536, maxTokens: 16_384,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      });
    }
    return runtime;
  }

  private get() {
    return this.runtime ??= this.create().catch(e => { this.runtime = undefined; throw e; });
  }

  private async candidates(runtime: ModelRuntime) {
    const stored = new Set((await this.credentials.list().catch(error => {
      if (this.options.local && error instanceof EditorError && error.code === "CAPABILITY_UNAVAILABLE") return [];
      throw error;
    })).map(entry => entry.providerId));
    const available = (await runtime.getAvailable()).filter(m =>
      (m.provider === "ave-local" && this.options.local) || (stored.has(m.provider) && piDefaults.has(m.provider)))
      .sort((a, b) => Number(b.provider === "openai-codex") - Number(a.provider === "openai-codex"));
    const vision = available.filter(m => m.input.includes("image"));
    const pool = vision.length ? vision : available;
    const automatic = pool.find(m => piDefaults.get(m.provider) === m.id) ?? pool[0];
    return { available, automatic };
  }

  private usage?: { value: number; expires: number };

  // Only keep the numeric primary-window estimate, never transport headers.
  observeQuota(headers: Record<string, string>) {
    const raw = headers["x-codex-primary-used-percent"];
    if (!raw?.trim()) return;
    const used = Number(raw);
    if (!Number.isFinite(used) || used < 0 || used > 100) return;
    const reset = Number(headers["x-codex-primary-reset-at"]) * 1000;
    const expires = Date.now() + 5 * 60_000;
    this.usage = { value: Math.floor(100 - used), expires: reset ? Math.min(reset, expires) : expires };
  }

  async catalog() {
    const runtime = await this.get();
    const { available, automatic } = await this.candidates(runtime);
    return ModelCatalogSchema.parse({
      ...(this.usage && this.usage.expires > Date.now() && runtime.isUsingSubscription("openai-codex")
        ? { codexRemaining: this.usage.value } : {}),
      automatic: automatic ? automatic.provider + "/" + automatic.id : null,
      models: available.map(m => ({
        id: m.provider + "/" + m.id, label: m.name, provider: m.provider, vision: m.input.includes("image"),
        // Hide aliases such as minimal → low when the native level is available.
        thinkingLevels: m.reasoning ? getSupportedThinkingLevels(m).filter((level, _, levels) => {
          const mapped = m.thinkingLevelMap?.[level];
          return !levels.some(other => other !== level && other === mapped);
        }) : [],
      })),
      subscription: runtime.isUsingSubscription("openai-codex"), preferred: this.preferences.preferredModel,
    });
  }

  async prefer(preferred: string | null) {
    const catalog = await this.catalog();
    if (preferred !== null && !catalog.models.some(m => m.id === preferred))
      editorFailure("CAPABILITY_UNAVAILABLE", "请从已配置的对话模型中选择");
    this.preferences.preferredModel = preferred;
    return { ...catalog, preferred };
  }

  async resolve(requested?: string) {
    const id = requested ?? this.preferences.preferredModel;
    const modelRuntime = await this.get();
    const { available, automatic } = await this.candidates(modelRuntime);
    const model = id ? available.find(m => m.provider + "/" + m.id === id) : automatic;
    if (!model) editorFailure("CAPABILITY_UNAVAILABLE", id
      ? "指定模型不可用，请在工作站检查模型配置"
      : "没有已配置的模型，请在桌面登录或配置本地模型");
    return { modelRuntime, model };
  }

  async login(method: "browser" | "device_code", lifetime?: AbortSignal) {
    if (!this.options.showLogin) editorFailure("CAPABILITY_UNAVAILABLE", "请在宿主机发起 Pi 登录");
    if (this.loginController) editorFailure("WORKER_BUSY", "已有登录进行中");
    const controller = new AbortController();
    this.loginController = controller;
    const cancelled = lifetime ? AbortSignal.any([controller.signal, lifetime]) : controller.signal;
    const signal = AbortSignal.any([cancelled, AbortSignal.timeout(15 * 60_000)]);
    try {
      const runtime = await this.get();
      if (method === "browser") await checkBrowserCallback();
      signal.throwIfAborted();
      this.usage = undefined;
      await runtime.login("openai-codex", "oauth", {
        signal,
        prompt: async prompt => {
          if (prompt.type === "select" && prompt.options.some(o => o.id === method)) return method;
          if (prompt.type === "manual_code") {
            // Keep the browser callback alive. Never transport pasted OAuth secrets through a page.
            const stop = prompt.signal ? AbortSignal.any([prompt.signal, signal]) : signal;
            return new Promise<string>((_, reject) => {
              stop.throwIfAborted();
              stop.addEventListener("abort", () => reject(stop.reason), { once: true });
            });
          }
          return editorFailure("CANCELLED", "请使用设备码登录");
        },
        notify: event => {
          if (event.type === "auth_url" || event.type === "device_code") this.options.showLogin!(event);
        },
      });
      return await this.catalog();
    } catch (error) {
      if (cancelled.aborted) editorFailure("CANCELLED", "已取消登录");
      if (error instanceof EditorError && error.code === "CAPABILITY_UNAVAILABLE") throw error;
      editorFailure("UNAUTHENTICATED", "Pi 登录未完成，请重试或使用设备码");
    } finally { this.loginController = undefined; }
  }

  cancelLogin() { this.loginController?.abort(); }

  async logout() {
    this.usage = undefined;
    this.cancelLogin();
    await (await this.get()).logout("openai-codex");
    return this.catalog();
  }

  // Called only by the local non-renderer command line.
  async setKey(provider: "anthropic" | "google" | "openai" | "deepseek", key: string | null) {
    if (key === null) await this.credentials.delete(provider);
    else {
      if (!key.trim() || key.trim().startsWith("!")) editorFailure("INVALID_ARGUMENT", "无效的凭据");
      await this.credentials.modify(provider, async () => ({ type: "api_key", key: key.trim() }));
    }
    this.runtime = undefined;
  }
}
