import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { CredentialEntry } from "../src/credential-entry.js";

function store() {
  const saved = new Map<string, string>();
  let fail = -1;
  const create = (service: string, username: string) => {
    const slot = service + "/" + username;
    return {
      async getPassword() { return saved.get(slot) ?? null; },
      async setPassword(value: string) {
        if (--fail === 0 || Buffer.byteLength(value, "utf16le") > 2560) throw new Error("Credential rejected");
        saved.set(slot, value);
      },
      async deleteCredential() { return saved.delete(slot); },
    };
  };
  return { saved, entry: (name = "test") => new CredentialEntry("AVE.Pi", name, create), failAfter: (n: number) => { fail = n; } };
}

it("reads a legacy entry, atomically replaces a large login and clears old encrypted chunks", async () => {
  const { entry, saved } = store();
  const secret = randomUUID();
  const large = JSON.stringify({ token: (secret + "这是一次合成测试").repeat(160) });
  saved.set("AVE.Pi/test", "legacy");
  expect(await entry().getPassword()).toBe("legacy");
  await entry().setPassword(large);
  expect(saved.size).toBeGreaterThan(1);
  expect([...saved.values()].some(s => s.includes(secret))).toBe(false);
  expect(await entry().getPassword() === large).toBe(true);
  const first = new Set(saved.keys());
  await entry().setPassword(large + "!");
  expect([...saved.keys()].filter(key => first.has(key))).toEqual(["AVE.Pi/test"]);
  expect(await entry().getPassword() === large + "!").toBe(true);
  await entry().setPassword("short");
  expect(saved.size).toBe(1);
  expect(await entry().getPassword()).toBe("short");
  await entry().setPassword(large);
  await entry().deleteCredential();
  expect(await entry().getPassword()).toBeNull();
  expect(saved.size).toBe(0);
});

it("never publishes partial updates and rejects missing or modified chunks", async () => {
  const { entry, saved, failAfter } = store();
  const first = randomUUID().repeat(140);
  await entry().setPassword(first);
  const slots = saved.size;
  for (const stop of [3, slots]) {
    failAfter(stop);
    await expect(entry().setPassword(randomUUID().repeat(140))).rejects.toThrow();
    expect(await entry().getPassword() === first).toBe(true);
    expect(saved.size).toBe(slots);
  }
  const part = [...saved.keys()].find(key => key !== "AVE.Pi/test")!;
  const data = saved.get(part)!;
  saved.set(part, (data[0] === "a" ? "b" : "a") + data.slice(1));
  await expect(entry().getPassword()).rejects.toThrow();
  saved.delete(part);
  await expect(entry().getPassword()).rejects.toThrow();
  await entry().deleteCredential();
  expect(saved.size).toBe(0);
});

it("keeps two account namespaces independent, and never commits a cancelled write", async () => {
  const { entry, saved } = store();
  const first = randomUUID().repeat(128);
  const other = randomUUID().repeat(140);
  await entry().setPassword(first);
  await entry("other").setPassword(other);
  await expect(entry().setPassword(other, AbortSignal.abort())).rejects.toThrow();
  expect(await entry().getPassword() === first).toBe(true);
  await entry().deleteCredential();
  expect(await entry("other").getPassword() === other).toBe(true);
  await entry("other").deleteCredential();
  expect(saved.size).toBe(0);
});
