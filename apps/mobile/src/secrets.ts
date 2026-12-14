import * as SecureStore from "expo-secure-store";
import { AccessSchema, HashSchema, IdSchema, NameSchema, RemoteRoleSchema } from "@ave/contracts";
import { recipient } from "@ave/protocol";
import type { Saved, Secrets } from "./fleet.js";

const locked = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const background = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };
const index = "ave.workstations.v2";
const info = (key: string) => "ave.host." + HashSchema.parse(key);
const inbox = (tag: string) => "ave.inbox." + HashSchema.parse(tag);
const get = SecureStore.getItemAsync;
const put = SecureStore.setItemAsync;
const drop = SecureStore.deleteItemAsync;
let tail = Promise.resolve();
function exclusive<T>(fn: () => Promise<T>) {
  const done = tail.then(fn);
  tail = done.then(() => {}, () => {});
  return done;
}
async function keys(): Promise<string[]> {
  return HashSchema.array().parse(JSON.parse(await get(index, locked) ?? "[]"));
}

export const secrets: Secrets = {
  all() {
    return exclusive(async () => {
      const list: Saved[] = [];
      for (const key of await keys()) {
        const data = await get(info(key), locked);
        if (!data) continue;
        const value = JSON.parse(data);
        const access = AccessSchema.parse(value.access);
        if (access.key !== key) continue;
        list.push({ access, role: RemoteRoleSchema.parse(value.role), device: IdSchema.parse(value.device),
          name: NameSchema.parse(value.name), seq: Number.isSafeInteger(value.seq) ? value.seq : 0,
          noticeKey: HashSchema.parse(value.noticeKey), subscribed: value.subscribed === true });
      }
      return list;
    });
  },
  write(saved) {
    return exclusive(async () => {
      const key = saved.access.key;
      const list = await keys();
      const name = info(key);
      const tag = recipient(saved.noticeKey);
      await put(name, JSON.stringify(saved), locked);
      if (saved.subscribed) {
        const entry = inbox(tag);
        const old = await get(entry, background);
        if (!old) await put(entry, JSON.stringify({ host: key, key: saved.noticeKey, last: 0 }), background);
      } else {
        await drop(inbox(tag), background);
      }
      if (!list.includes(key)) await put(index, JSON.stringify([...list, key]), locked);
    });
  },
  remove(key) {
    return exclusive(async () => {
      const record = await get(info(key), locked);
      if (record) await drop(inbox(recipient(JSON.parse(record).noticeKey)), background);
      await drop(info(key), locked);
      await put(index, JSON.stringify((await keys()).filter(k => k !== key)), locked);
    });
  },
};

// Background delivery gets its own keychain item. It cannot use the device
// authorization token, which is readable only on an unlocked phone.
export function receive(tag: string, apply: (data: { key: string; last: number; host: string }) => Promise<number>) {
  return exclusive(async () => {
    const name = inbox(tag);
    const text = await get(name, background);
    if (!text) return;
    const data = JSON.parse(text);
    const last = await apply(data);
    if (last > data.last) await put(name, JSON.stringify({ ...data, last }), background);
  });
}
