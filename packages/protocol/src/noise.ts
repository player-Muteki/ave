import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";

const PROTOCOL = utf8ToBytes("Noise_NK_25519_ChaChaPoly_SHA256");
const PROLOGUE = utf8ToBytes("AVE/2");
const EMPTY = new Uint8Array();
const MAX_NONCE = (1n << 64n) - 1n;
export const MAX_PLAINTEXT = 65535 - 16;
export const publicKey = (secret: Uint8Array) => x25519.getPublicKey(secret);

export interface Channel {
  encrypt(plain: Uint8Array): Uint8Array;
  decrypt(packet: Uint8Array): Uint8Array;
  destroy(): void;
}

function transport(sendKey: Uint8Array, receiveKey: Uint8Array): Channel {
  let sent = 0n, received = 0n;
  function nonce(n: bigint) {
    if (n >= MAX_NONCE) throw new Error("Noise session closed");
    const value = new Uint8Array(12);
    new DataView(value.buffer).setBigUint64(4, n, true);
    return value;
  }
  return {
    encrypt(plain) {
      if (plain.length > MAX_PLAINTEXT) throw new Error("Oversized Noise message");
      const result = chacha20poly1305(sendKey, nonce(sent)).encrypt(plain);
      sent++;
      return result;
    },
    decrypt(packet) {
      if (packet.length > 65535 || packet.length < 16) throw new Error("Malformed Noise message");
      const result = chacha20poly1305(receiveKey, nonce(received)).decrypt(packet);
      received++;
      return result;
    },
    destroy() {
      sent = received = MAX_NONCE;
      sendKey.fill(0);
      receiveKey.fill(0);
    },
  };
}

// Noise revision 34, 7.4 and 7.5. NK pins the responder key via the QR.
// Application authentication is sent only after Split, never in a replayable first flight.
function handshake(server: Uint8Array, prologue: Uint8Array) {
  let hash: Uint8Array = PROTOCOL.length > 32 ? sha256(PROTOCOL) : concatBytes(PROTOCOL, new Uint8Array(32 - PROTOCOL.length));
  let chain = hash;
  function mix(data: Uint8Array) { hash = sha256(concatBytes(hash, data)); }
  mix(prologue);
  mix(server);
  function derive(secret: Uint8Array) {
    const keys = hkdf(sha256, secret, chain, EMPTY, 64);
    secret.fill(0);
    return [keys.subarray(0, 32), keys.subarray(32)];
  }
  function flight(ephemeral: Uint8Array, secret: Uint8Array, data: Uint8Array, writing: boolean) {
    mix(ephemeral);
    const [next, key] = derive(secret);
    chain = next;
    try {
      const cipher = chacha20poly1305(key, new Uint8Array(12), hash);
      const out = writing ? cipher.encrypt(data) : cipher.decrypt(data);
      mix(writing ? out : data);
      return out;
    } finally { key.fill(0); }
  }
  return {
    send(ephemeral: Uint8Array, secret: Uint8Array, data: Uint8Array) {
      if (data.length > MAX_PLAINTEXT - 32) throw new Error("Oversized Noise handshake");
      return concatBytes(ephemeral, flight(ephemeral, secret, data, true));
    },
    read(packet: Uint8Array, secret: Uint8Array) {
      if (packet.length < 48 || packet.length > 65535) throw new Error("Malformed Noise handshake");
      return flight(packet.subarray(0, 32), secret, packet.subarray(32), false);
    },
    split(initiator: boolean) {
      const [left, right] = derive(EMPTY);
      chain.fill(0);
      return { hash, channel: initiator ? transport(left, right) : transport(right, left) };
    }
  };
}

export function initiate(server: Uint8Array, ephemeral: Uint8Array, prologue: Uint8Array = PROLOGUE, data: Uint8Array = EMPTY) {
  const state = handshake(server, prologue);
  const local = Uint8Array.from(ephemeral);
  const message = state.send(publicKey(local), x25519.getSharedSecret(local, server), data);
  let used = false;
  return {
    message,
    finish(reply: Uint8Array) {
      if (used) throw new Error("Noise handshake consumed");
      used = true;
      try {
        const payload = state.read(reply, x25519.getSharedSecret(local, reply.subarray(0, 32)));
        return { payload, ...state.split(true) };
      } finally { local.fill(0); }
    }
  };
}

export function respond(secret: Uint8Array, packet: Uint8Array, ephemeral: Uint8Array, prologue: Uint8Array = PROLOGUE, data: Uint8Array = EMPTY) {
  const state = handshake(publicKey(secret), prologue);
  const remote = packet.subarray(0, 32);
  const payload = state.read(packet, x25519.getSharedSecret(secret, remote));
  const message = state.send(publicKey(ephemeral), x25519.getSharedSecret(ephemeral, remote), data);
  return { message, payload, ...state.split(false) };
}
