import { concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { MAX_PLAINTEXT, type Channel } from "./noise.js";

export const MAX_BODY = 256 * 1024;
const MAX_HEADER = 8 * 1024 * 1024;
interface Envelope { header: unknown; body: Uint8Array }

function checkSize(header: number, body: number, limit: number) {
  if (header < 2 || header > limit || body > MAX_BODY) throw new Error("Invalid AVE record size");
}

// Each WebSocket message carries precisely one Noise transport message.
// The authenticated eight-byte prefix fixes both lengths, so no delimiter can be smuggled.
export class Records {
  private buffer?: Uint8Array;
  private headerBytes = 0;
  private used = 0;
  constructor(private readonly channel: Channel) {}

  *send(header: unknown, body: Uint8Array = new Uint8Array()) {
    const json = utf8ToBytes(JSON.stringify(header));
    checkSize(json.length, body.length, MAX_HEADER);
    const prefix = new DataView(new ArrayBuffer(8));
    prefix.setUint32(0, json.length);
    prefix.setUint32(4, body.length);
    const bytes = concatBytes(new Uint8Array(prefix.buffer), json, body);
    for (let i = 0; i < bytes.length; i += MAX_PLAINTEXT)
      yield this.channel.encrypt(bytes.subarray(i, i + MAX_PLAINTEXT));
  }

  receive(packet: Uint8Array, limit = MAX_HEADER): Envelope | undefined {
    let data = this.channel.decrypt(packet);
    if (!this.buffer) {
      const prefix = new DataView(data.buffer, data.byteOffset, data.length);
      this.headerBytes = prefix.getUint32(0);
      const bodyBytes = prefix.getUint32(4);
      checkSize(this.headerBytes, bodyBytes, limit);
      this.buffer = new Uint8Array(this.headerBytes + bodyBytes);
      this.used = 0;
      data = data.subarray(8);
    }
    this.buffer.set(data, this.used);
    this.used += data.length;
    if (this.used !== this.buffer.length) {
      if (packet.length !== 65535) throw new Error("Truncated AVE record");
      return;
    }
    const bytes = this.buffer;
    this.buffer = undefined;
    const json = new TextDecoder().decode(bytes.subarray(0, this.headerBytes));
    return { header: JSON.parse(json), body: bytes.subarray(this.headerBytes) };
  }

  close() {
    this.buffer?.fill(0);
    this.buffer = undefined;
    this.channel.destroy();
  }
}
