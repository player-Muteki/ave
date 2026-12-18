import { expect, it, vi } from "vitest";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { PiModels } from "../src/pi/models.js";

const defaults = [
  ["openai-codex", "gpt-6.2-sol"], ["openai", "gpt-6.2-sol"],
  ["anthropic", "claude-opus-5-5"], ["google", "gemini-4-argon"],
];

async function configured(providers: string[]) {
  const credentials = new InMemoryCredentialStore();
  for (const provider of providers) {
    await credentials.modify(provider, async () => provider === "openai-codex"
      ? { type: "oauth", access: "fixture-only", refresh: "fixture-only", expires: Date.now() + 3600_000 }
      : { type: "api_key", key: "fixture-only" });
  }
  return new PiModels("test", { credentials });
}

it.each(defaults)("chooses the pinned Pi vision default for %s and reports the exact automatic route", async (provider, expected) => {
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network in catalog test"));
  try {
    const models = await configured([provider]);
    const catalog = await models.catalog();
    const automatic = provider + "/" + expected;
    expect(catalog.automatic).toBe(automatic);
    expect(catalog.models).toContainEqual(expect.objectContaining({ id: automatic, vision: true }));
    expect((await models.resolve()).model.id).toBe(expected);
    expect(JSON.stringify(catalog)).not.toContain("fixture-only");
    expect(network).not.toHaveBeenCalled();
  } finally { network.mockRestore(); }
});

it("keeps provider choices distinct for the same model, including explicit overrides and an empty vault", async () => {
  const models = await configured(["openai", "openai-codex", "anthropic"]);
  expect((await models.catalog()).automatic).toBe("openai-codex/gpt-6.2-sol");
  expect((await models.resolve()).model.provider).toBe("openai-codex");
  await models.prefer("openai/gpt-6.2-sol");
  expect((await models.resolve()).model.provider).toBe("openai");
  expect((await models.resolve("anthropic/claude-opus-5-5")).model.provider).toBe("anthropic");
  expect((await models.prefer(null)).automatic).toBe("openai-codex/gpt-6.2-sol");
  expect((await (await configured([])).catalog()).automatic).toBeNull();
});

it("uses OAuth only for ChatGPT while retaining API-key models", async () => {
  const credentials = new InMemoryCredentialStore();
  await credentials.modify("anthropic", async () => ({
    type: "oauth", access: "fixture-only", refresh: "fixture-only", expires: Date.now() + 3600_000,
  }));
  await credentials.modify("openai", async () => ({ type: "api_key", key: "fixture-only" }));
  const models = new PiModels("test", { credentials });

  expect(new Set((await models.catalog()).models.map(model => model.provider))).toEqual(new Set(["openai"]));
  await expect(models.resolve("anthropic/claude-opus-5-5")).rejects.toMatchObject({
    code: "CAPABILITY_UNAVAILABLE",
  });
});

it("reports only distinct reasoning levels for each configured model", async () => {
  const models = await configured(["openai-codex", "deepseek"]);
  const catalog = await models.catalog();
  const levels = (id: string) => catalog.models.find(m => m.id === id)?.thinkingLevels;
  expect(levels("openai-codex/gpt-6.2-sol")).toEqual(["low", "medium", "high", "xhigh", "max"]);
  expect(levels("deepseek/deepseek-v4-pro")).toEqual(["off", "high", "max"]);
  expect(levels("deepseek/deepseek-flash")).toEqual(["off", "low", "high", "max"]);
});
