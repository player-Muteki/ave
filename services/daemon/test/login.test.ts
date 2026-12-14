import { Server } from "node:net";
import { randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import { connect, type Socket } from "@ave/client-sdk";
import { studio } from "./fixture.js";
import { listen } from "../src/network.js";
import { afterEach, expect, it, vi } from "vitest";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { PiModels, type LoginNotice } from "../src/pi/models.js";

// Use Pi's actual OAuth provider and loopback handler. Route the fixed callback
// port to an ephemeral one so another developer's Codex session is untouched.
function fixture(busy = false) {
  vi.stubEnv("PI_OAUTH_CALLBACK_HOST", "127.0.0.1");
  const listen = Server.prototype.listen;
  let server: Server | undefined;
  vi.spyOn(Server.prototype, "listen").mockImplementation(function (this: Server, ...args: unknown[]) {
    if (args[0] === 1455) {
      if (busy) {
        queueMicrotask(() => this.emit("error", Object.assign(new Error("occupied"), { code: "EADDRINUSE" })));
        return this;
      }
      args[0] = 0;
      args[1] = "127.0.0.1";
      server = this;
    }
    return Reflect.apply(listen, this, args);
  });
  const credentials = new InMemoryCredentialStore();
  const notices: LoginNotice[] = [];
  const models = new PiModels("test", { credentials, showLogin: event => notices.push(event) });
  const loopback = globalThis.fetch;
  const calls: string[] = [];
  const content = { "https://api.openai.com/auth": { chatgpt_account_id: "local-test-only" } };
  const payload = Buffer.from(JSON.stringify(content)).toString("base64url");
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== "https://auth.openai.com" || init?.method !== "POST") throw new Error("external request");
    calls.push(url.pathname);
    if (url.pathname.endsWith("/usercode"))
      return Response.json({ device_auth_id: "fixture-device", user_code: "AVE-TEST", interval: 0 });
    if (url.pathname.endsWith("/deviceauth/token"))
      return Response.json({ authorization_code: "synthetic", code_verifier: "fixture-proof" });
    if (url.pathname === "/oauth/token" && new URLSearchParams(String(init.body)).get("code") === "synthetic")
      return Response.json({ access_token: "test." + payload + ".test", refresh_token: "fixture-refresh", expires_in: 3600 });
    throw new Error("unexpected Pi endpoint");
  });
  async function completeBrowser() {
    const notice = notices.at(-1);
    expect(notice?.type).toBe("auth_url");
    const url = new URL(notice?.type === "auth_url" ? notice.url : "");
    const address = server?.address();
    if (!address || typeof address === "string" || address.address !== "127.0.0.1") throw new Error("no local callback");
    const state = url.searchParams.get("state");
    const redirect = new URL(url.searchParams.get("redirect_uri")!);
    expect(redirect.origin).toBe("http://localhost:1455");
    const local = new URL("http://127.0.0.1:" + address.port + redirect.pathname);
    local.searchParams.set("state", state!);
    local.searchParams.set("code", "synthetic");
    const response = await loopback(local, { signal: AbortSignal.timeout(3000), redirect: "error" });
    expect(response.ok).toBe(true);
    await response.body?.cancel();
  }
  return { models, credentials, notices, calls, completeBrowser, network, active: () => !!server?.listening };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it.each(["device_code", "browser"] as const)("completes Pi %s login and logout, exposing only model capabilities", async method => {
  const { models, credentials, notices, calls, completeBrowser, active } = fixture();
  try {
    const login = models.login(method);
    if (method === "browser") {
      await vi.waitFor(() => expect(notices.length).toBe(1));
      await completeBrowser();
    }
    const catalog = await login;
    expect(catalog.subscription).toBe(true);
    expect(catalog.automatic).toMatch(/^openai-codex\//);
    expect(JSON.stringify(catalog)).not.toMatch(/fixture-refresh|AVE-TEST|local-test-only|user_code|device_auth_id/);
    expect(await credentials.read("openai-codex")).toMatchObject({ type: "oauth", accountId: "local-test-only" });
    expect(calls.at(-1)).toBe("/oauth/token");
    if (method === "device_code") expect(notices).toMatchObject([{ type: "device_code", userCode: "AVE-TEST" }]);
    expect(active()).toBe(false);
    expect((await models.logout()).subscription).toBe(false);
    expect(await credentials.read("openai-codex")).toBeUndefined();
  } finally { models.cancelLogin(); }
});

it("cancels an outstanding browser flow, releases its port and permits a later device login", async () => {
  const { models, credentials, notices, active } = fixture();
  const login = models.login("browser");
  try {
    await vi.waitFor(() => expect(notices.length).toBe(1));
    expect(active()).toBe(true);
    await expect(models.login("device_code")).rejects.toMatchObject({ code: "WORKER_BUSY" });
    models.cancelLogin();
    await expect(login).rejects.toMatchObject({ code: "CANCELLED" });
    expect(active()).toBe(false);
    expect(await credentials.list()).toHaveLength(0);
    expect((await models.login("device_code")).subscription).toBe(true);
  } finally { models.cancelLogin(); }
});

it("avoids opening a browser when the callback port belongs to another process", async () => {
  const { models, notices, calls } = fixture(true);
  const stop = setTimeout(() => models.cancelLogin(), 500);
  try {
    await expect(models.login("browser")).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    expect(notices).toEqual([]);
    expect(calls).toEqual([]);
  } finally { clearTimeout(stop); }
});

it("stops the callback listener only when its initiating desktop disconnects", async () => {
  const { credentials, notices, active } = fixture();
  const s = await studio({ models: { credentials, showLogin: event => notices.push(event) } });
  const server = await listen(s);
  const transport = { random: (n: number) => randomBytes(n), socket: (url: string) => new WebSocket(url) as unknown as Socket };
  const owner = await connect(server.owner, transport);
  const other = await connect(server.owner, transport);
  const call = owner.call("model.login", { method: "browser" }).catch(() => {});
  try {
    await vi.waitFor(() => expect(active() && notices.length === 1).toBe(true));
    other.close();
    await expect(owner.call("model.login", { method: "device_code" })).rejects.toMatchObject({ code: "WORKER_BUSY" });
    owner.close();
    await call;
    await vi.waitFor(() => expect(active()).toBe(false));
    expect(await credentials.list()).toHaveLength(0);
  } finally { other.close(); owner.close(); await server.close(); }
});

it("does not relay a provider's raw authentication error to the caller", async () => {
  const { models, network, credentials } = fixture();
  network.mockImplementationOnce(async () => new Response("sensitive-fixture-code", { status: 400 }));
  await expect(models.login("device_code")).rejects.toMatchObject({
    code: "UNAUTHENTICATED", message: expect.not.stringContaining("sensitive-fixture-code"),
  });
  expect(await credentials.list()).toHaveLength(0);
});
