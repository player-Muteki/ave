import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { HashSchema, NoticeSchema, type Notice } from "@ave/contracts";
import { z } from "zod";

const context = utf8ToBytes("AVE/2/notifications");
const packet = z.strictObject({
  recipient: HashSchema,
  nonce: z.string().regex(/^[a-f0-9]{48}$/),
  sealed: z.string().max(3400).regex(/^[a-f0-9]+$/),
});
export type Sealed = z.infer<typeof packet>;
export const recipient = (key: string) => bytesToHex(sha256(hexToBytes(HashSchema.parse(key))));

export function sealNotice(key: string, notice: Notice, nonce: Uint8Array): Sealed {
  const plain = utf8ToBytes(JSON.stringify(NoticeSchema.parse(notice)));
  const box = xchacha20poly1305(hexToBytes(key), nonce, context);
  return packet.parse({ recipient: recipient(key), nonce: bytesToHex(nonce), sealed: bytesToHex(box.encrypt(plain)) });
}

export function openNotice(key: string, input: unknown, last: number, now = Date.now()): Notice {
  const { recipient: owner, sealed, nonce } = packet.parse(input);
  if (recipient(key) !== owner) throw new Error("接收设备不匹配");
  const box = xchacha20poly1305(hexToBytes(key), hexToBytes(nonce), context);
  const message = new TextDecoder().decode(box.decrypt(hexToBytes(sealed)));
  const value = NoticeSchema.parse(JSON.parse(message));
  if (value.seq <= last || value.at < now - 900_000 || value.at > now + 60_000) throw new Error("通知已处理或已过期");
  return value;
}
