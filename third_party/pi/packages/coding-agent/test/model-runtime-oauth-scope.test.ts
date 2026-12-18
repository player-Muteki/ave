import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("AVE OAuth provider scope", () => {
	it("keeps ChatGPT OAuth without registering Google AI Ultra", async () => {
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(), modelsPath: null, oauthProviders: ["openai-codex"],
		});

		expect(runtime.getProvider("openai-codex")?.auth.oauth).toBeDefined();
		expect(runtime.getProvider("google-ai-ultra")).toBeUndefined();
		expect(runtime.getProvider("anthropic")?.auth.oauth).toBeUndefined();
		expect(runtime.getProvider("openai")?.auth.apiKey).toBeDefined();
	});

	it("preserves upstream OAuth defaults when no scope is supplied", async () => {
		const runtime = await ModelRuntime.create({ credentials: AuthStorage.inMemory(), modelsPath: null });
		expect(runtime.getProvider("anthropic")?.auth.oauth).toBeDefined();
	});

	it("does not use or refresh a stored OAuth credential outside the scope", async () => {
		const credentials = new InMemoryCredentialStore();
		await credentials.modify("anthropic", async () => ({
			type: "oauth", access: "fixture-access", refresh: "fixture-refresh", expires: Date.now() + 60_000,
		}));
		const network = vi.spyOn(globalThis, "fetch");
		const runtime = await ModelRuntime.create({ credentials, modelsPath: null, oauthProviders: ["openai-codex"] });

		expect(await runtime.checkAuth("anthropic")).toBeUndefined();
		expect(await runtime.getAuth("anthropic")).toBeUndefined();
		expect(await runtime.getAvailable("anthropic")).toEqual([]);
		expect(network).not.toHaveBeenCalled();
	});

	it("rejects OAuth login outside the scope without calling the provider", async () => {
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(), modelsPath: null, oauthProviders: ["openai-codex"],
		});
		await expect(runtime.login("anthropic", "oauth", {
			signal: new AbortController().signal,
			prompt: () => Promise.reject(new Error("prompt must not be called")),
			notify: () => {},
		})).rejects.toThrow("does not support oauth login");
	});
});
