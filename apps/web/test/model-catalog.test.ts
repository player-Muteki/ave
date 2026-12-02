import { expect, it, vi } from "vitest";
import { createModelCatalogReader } from "../src/model-catalog.js";

it("reuses a verified account's model directory while checking status on every open", async () => {
  let time = 0;
  const bridge = {
    accountStatus: vi
      .fn()
      .mockResolvedValue({ account: "test-account", enabled: true }),
    accountModels: vi
      .fn()
      .mockResolvedValue([
        { id: "test-model", name: "Protocol fixture model" },
      ]),
  };
  const read = createModelCatalogReader(bridge, () => time);
  await Promise.all([read(), read(), read()]);
  await read();
  expect(bridge.accountStatus).toHaveBeenCalledTimes(2);
  expect(bridge.accountModels).toHaveBeenCalledTimes(1);
  time = 60_001;
  await read();
  expect(bridge.accountModels).toHaveBeenCalledTimes(2);
});

it("invalidates the directory when the account changes or logs out", async () => {
  const bridge = {
    accountStatus: vi
      .fn()
      .mockResolvedValue({ account: "first-account", enabled: true }),
    accountModels: vi
      .fn()
      .mockResolvedValue([{ id: "first-model", name: "First" }]),
  };
  const read = createModelCatalogReader(bridge);
  await read();
  bridge.accountStatus.mockResolvedValue({
    account: "second-account",
    enabled: true,
  });
  bridge.accountModels.mockResolvedValue([
    { id: "second-model", name: "Second" },
  ]);
  expect((await read()).models[0]?.id).toBe("second-model");
  bridge.accountStatus.mockResolvedValue({ account: null, enabled: false });
  expect(await read()).toEqual({ enabled: false, models: [] });
  bridge.accountStatus.mockResolvedValue({
    account: "second-account",
    enabled: true,
  });
  await read();
  expect(bridge.accountModels).toHaveBeenCalledTimes(3);
});

it("a failed request does not poison later attempts", async () => {
  const bridge = {
    accountStatus: vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ account: "test", enabled: true }),
    accountModels: vi.fn().mockResolvedValue([]),
  };
  const read = createModelCatalogReader(bridge);
  await expect(read()).rejects.toThrow("offline");
  expect(await read()).toEqual({ enabled: true, models: [] });
});
