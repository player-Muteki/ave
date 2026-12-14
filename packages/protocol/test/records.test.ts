import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { initiate, respond, publicKey, Records, MAX_BODY } from "../src/index.js";

function pair() {
  const sk = randomBytes(32);
  const start = initiate(publicKey(sk), randomBytes(32));
  const reply = respond(sk, start.message, randomBytes(32));
  return [new Records(start.finish(reply.message).channel), new Records(reply.channel)];
}

it("fragments authenticated headers and binary payloads without putting them on the wire in plaintext", () => {
  const [a, b] = pair();
  const data = randomBytes(MAX_BODY);
  const header = { type: "rpc", value: "穗".repeat(97_000) };
  const packets = [...a.send(header, data)];
  expect(packets.length).toBeGreaterThan(4);
  for (const frame of packets) {
    expect(frame.length).toBeLessThanOrEqual(65535);
    expect(Buffer.from(frame).includes(data.subarray(0, 20))).toBe(false);
    expect(Buffer.from(frame).includes("穗穗穗穗")).toBe(false);
  }
  for (const part of packets.slice(0, -1)) expect(b.receive(part)).toBeUndefined();
  const result = b.receive(packets.at(-1)!)!;
  expect(result.header).toEqual(header);
  expect(Buffer.compare(data, result.body)).toBe(0);
  const ack = [...b.send({ ack: true })][0];
  expect(a.receive(ack)?.header).toEqual({ ack: true });
  expect(() => [...a.send(header, randomBytes(MAX_BODY + 1))]).toThrow();
});

it("refuses an injected key and reordered transmissions", () => {
  const start = initiate(publicKey(randomBytes(32)), randomBytes(32));
  expect(() => respond(randomBytes(32), start.message, randomBytes(32))).toThrow();
  const [a, b] = pair();
  const [, rest] = [...a.send({}, randomBytes(MAX_BODY))];
  expect(() => b.receive(rest)).toThrow();
});
