import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { AsyncEntry } from "@napi-rs/keyring";
import { editorFailure } from "@ave/contracts";

type Slot = Pick<AsyncEntry, "getPassword" | "setPassword" | "deleteCredential">;
type Open = (service: string, name: string) => Slot;
type Header = { nonce: string; key: string; tag: string; count: number };
const open: Open = (service, name) => new AsyncEntry(service, name);
const prefix = "\nAVE.Keyring.1/";
const chunkSize = 1024; // Fits a Windows credential blob even as UTF-16.
const maxParts = 512;
const invalid = () => editorFailure("CAPABILITY_UNAVAILABLE", "系统凭据不完整，请重新登录或更新密钥");

function header(value: string | null): Header | undefined {
  if (!value?.startsWith(prefix)) return;
  const match = /^([a-f0-9]{24})\/([a-f0-9]{64})\/([a-f0-9]{32})\/([1-9]\d{0,2})$/.exec(value.slice(prefix.length));
  if (!match || Number(match[4]) > maxParts) return invalid();
  return { nonce: match[1], key: match[2], tag: match[3], count: Number(match[4]) };
}

/** Keyring-only storage for long OAuth sessions. Callers serialize writers.
 * A single small entry publishes a complete generation. A crash before
 * publication or during cleanup can only strand keyless ciphertext. */
export class CredentialEntry {
  private readonly primary: Slot;
  private readonly aad: Buffer;

  constructor(private service: string, private account: string, private slot: Open = open) {
    this.primary = slot(service, account);
    this.aad = Buffer.from(service + "\0" + account);
  }

  private part(nonce: string, index: number) {
    return this.slot(this.service, this.account + "." + nonce + "." + index);
  }

  private async discard(old?: Pick<Header, "nonce" | "count">) {
    if (!old) return;
    for (let i = 0; i < old.count; i++) {
      try { await this.part(old.nonce, i).deleteCredential(); }
      catch { /* The OS has already dropped the only decryption key. */ }
    }
  }

  async getPassword() {
    const value = await this.primary.getPassword();
    const ref = header(value);
    if (!ref) return value;
    const chunks: string[] = [];
    for (let i = 0; i < ref.count; i++) {
      const part = await this.part(ref.nonce, i).getPassword();
      if (!part || part.length > chunkSize || !/^[A-Za-z0-9+/]+={0,2}$/.test(part)) return invalid();
      chunks.push(part);
    }
    const key = Buffer.from(ref.key, "hex");
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ref.nonce, "hex"));
      decipher.setAAD(this.aad);
      decipher.setAuthTag(Buffer.from(ref.tag, "hex"));
      return Buffer.concat([decipher.update(Buffer.from(chunks.join(""), "base64")), decipher.final()]).toString("utf8");
    } catch { return invalid(); }
    finally { key.fill(0); }
  }

  async setPassword(text: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const old = header(await this.primary.getPassword());
    if (Buffer.byteLength(text) <= chunkSize && !text.startsWith(prefix)) {
      signal?.throwIfAborted();
      await this.primary.setPassword(text);
    } else {
      const key = randomBytes(32);
      const iv = randomBytes(12);
      const nonce = iv.toString("hex");
      let count = 0;
      try {
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        cipher.setAAD(this.aad);
        const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]).toString("base64");
        if (data.length > chunkSize * maxParts) return invalid();
        for (let at = 0; at < data.length; at += chunkSize) {
          signal?.throwIfAborted();
          await this.part(nonce, count++).setPassword(data.slice(at, at + chunkSize));
        }
        signal?.throwIfAborted();
        const tag = cipher.getAuthTag().toString("hex");
        await this.primary.setPassword(prefix + [nonce, key.toString("hex"), tag, count].join("/"));
      } catch (error) {
        // A failed OS reply does not prove the write failed. Only discard
        // the new generation if the primary is known not to refer to it.
        const current = await this.primary.getPassword().catch(() => undefined);
        if (current === undefined) throw error;
        if (header(current)?.nonce !== nonce) {
          await this.discard({ nonce, count });
          throw error;
        }
      } finally { key.fill(0); }
    }
    await this.discard(old);
  }

  async deleteCredential(signal?: AbortSignal) {
    signal?.throwIfAborted();
    const old = header(await this.primary.getPassword());
    signal?.throwIfAborted();
    await this.primary.deleteCredential();
    await this.discard(old);
  }
}
