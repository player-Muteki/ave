import { expect, it } from "vitest";
import { initiate, respond } from "../src/noise.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import vector from "./nk.json" with { type: "json" };

// Noise-C basic vector, also check both transport directions beyond nonce zero.
// https://github.com/rweather/noise-c/blob/master/tests/vector/noise-c-basic.txt
it("matches Noise_NK_25519_ChaChaPoly_SHA256 and refuses altered or replayed transport frames", () => {
  const [first, second, ...messages] = vector.messages;
  const client = initiate(hexToBytes(vector.init_remote_static), hexToBytes(vector.init_ephemeral),
    hexToBytes(vector.init_prologue), hexToBytes(first.payload));
  expect(bytesToHex(client.message)).toBe(first.ciphertext);
  const server = respond(hexToBytes(vector.resp_static), client.message, hexToBytes(vector.resp_ephemeral),
    hexToBytes(vector.resp_prologue), hexToBytes(second.payload));
  expect(bytesToHex(server.message)).toBe(second.ciphertext);
  expect(bytesToHex(server.payload)).toBe(first.payload);
  const complete = client.finish(server.message);
  expect(bytesToHex(complete.payload)).toBe(second.payload);
  expect(bytesToHex(complete.hash)).toBe(vector.handshake_hash);
  expect(() => client.finish(server.message)).toThrow();
  for (const [i, { payload, ciphertext }] of messages.entries()) {
    const [sender, receiver] = i % 2 ? [server, complete] : [complete, server];
    const encrypted = sender.channel.encrypt(hexToBytes(payload));
    expect(bytesToHex(encrypted)).toBe(ciphertext);
    expect(bytesToHex(receiver.channel.decrypt(encrypted))).toBe(payload);
  }
  const packet = complete.channel.encrypt(new Uint8Array(24));
  server.channel.decrypt(packet);
  expect(() => server.channel.decrypt(packet)).toThrow();
  const changed = server.channel.encrypt(new Uint8Array(5));
  changed[3] ^= 1;
  expect(() => complete.channel.decrypt(changed)).toThrow();
  expect(() => complete.channel.encrypt(new Uint8Array(65520))).toThrow();
});
