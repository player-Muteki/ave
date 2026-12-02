import type { ChatGptBridge } from "./ChatGptPanel.js";

/** Cache directory metadata only. Check account status on every open; no tokens
 * are cached here, and changing/logging out of the account invalidates the list.
 */
export function createModelCatalogReader(
  bridge: Pick<ChatGptBridge, "accountStatus" | "accountModels">,
  now = Date.now,
) {
  let cached:
    | {
        account: string | null;
        loadedAt: number;
        models: Array<{ id: string; name: string }>;
      }
    | undefined;
  let pending:
    | Promise<{ enabled: boolean; models: Array<{ id: string; name: string }> }>
    | undefined;
  return () => {
    if (pending) return pending;
    pending = (async () => {
      const status = await bridge.accountStatus();
      if (!status.enabled) {
        cached = undefined;
        return { enabled: false, models: [] };
      }
      if (
        cached?.account &&
        cached.account === status.account &&
        now() - cached.loadedAt < 60_000
      )
        return { enabled: true, models: cached.models };
      const models = await bridge.accountModels();
      cached = { account: status.account, loadedAt: now(), models };
      return { enabled: true, models };
    })().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}
