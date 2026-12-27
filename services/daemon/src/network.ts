import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { hostname, networkInterfaces } from "node:os";
import { WebSocket, WebSocketServer } from "ws";
import {
  AuthSchema, EditorError, RequestSchema, describeEditorError, editorFailure,
  type Access, type Invitation,
} from "@ave/contracts";
import { Records, respond, publicKey } from "@ave/protocol";
import { identityKey, type Actor } from "./devices.js";
import { relayAddress, serveRelay } from "./relay.js";
import { nativeDispatcher, type NativeGeneral } from "./native-rpc.js";
import { isNativeV4Method } from "@ave/contracts";
import type { Studio } from "./studio.js";

interface ListenOptions {
  port?: number;
  lan?: boolean;
  managed?: boolean;
  relay?: string;
  name?: string;
}

function lanUrls(port: number) {
  return Object.values(networkInterfaces()).flatMap(list => list ?? [])
    .filter(x => x.family === "IPv4" && !x.internal && !x.address.startsWith("169.254."))
    .slice(0, 15).map(x => "ws://" + x.address + ":" + port + "/ave");
}

type Peer = {
  socket: WebSocket; actor?: Actor; alive: boolean; close(code: number): void;
  /** The protocol this connection speaks, settled during the handshake. */
  protocol: 4;
};

export async function listen(studio: Studio, options: ListenOptions = {}) {
  const relayBase = options.relay && relayAddress(options.relay);
  const secret = await identityKey(studio.root);
  const peers = new Set<Peer>();
  const jobs = new Set<Promise<void>>();
  const config = { path: "/ave", maxPayload: 65535, perMessageDeflate: false, clientTracking: true };
  const server = new WebSocketServer({
    ...config, host: "127.0.0.1", port: options.lan || options.managed ? 0 : options.port ?? 0,
  });
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const key = Buffer.from(publicKey(secret)).toString("hex");
  const owner: Access = {
    protocol: 4, key, urls: ["ws://127.0.0.1:" + port + "/ave"], token: randomBytes(32).toString("hex"),
  };

  let network: WebSocketServer | undefined;
  const lanPort = () => (network!.address() as { port: number }).port;
  let changing = Promise.resolve();
  function setLan(enabled: boolean) {
    const update = changing.then(async () => {
      if (!!network === enabled) return;
      if (network) {
        const old = network;
        network = undefined;
        for (const client of old.clients) client.terminate();
        await new Promise<void>(resolve => old.close(() => resolve()));
      } else {
        const listener = new WebSocketServer({ ...config, host: "0.0.0.0", port: options.port ?? 4318 });
        listener.on("connection", socket => accept(socket, false));
        try { await once(listener, "listening"); }
        catch { listener.close(); editorFailure("UPSTREAM_UNAVAILABLE", "局域网端口不可用"); }
        network = listener;
      }
    });
    changing = update.catch(() => {});
    return update;
  }
  function invite(role: Invitation["role"]): Invitation {
    const urls = network ? lanUrls(lanPort()) : relay || options.managed ? [] : [...owner.urls];
    if (relay) urls.push(relay.url);
    if (!urls.length) editorFailure("CAPABILITY_UNAVAILABLE", "本机没有可用的局域网地址");
    return { protocol: 4, urls, key, name: options.name ?? hostname(), ...studio.devices.invite(role) };
  }
  function revoke(device: string) {
    studio.devices.revoke(device);
    for (const peer of peers) if (peer.actor?.device === device) peer.close(4003);
  }

  const general: NativeGeneral = {
    activity: () => ({ ...studio.activity(), phones: [...peers].flatMap(({ actor }) =>
      actor && actor.role !== "owner" ? [actor.device] : []).length }),
    invite,
    revoke,
    listDevices: () => studio.devices.list(),
    listWorkers: () => [],
    catalog: () => studio.models.catalog(),
    prefer: preferred => studio.models.prefer(preferred),
    login: (method, signal) => studio.models.login(method, signal),
    cancelLogin: () => studio.models.cancelLogin(),
    logout: () => studio.models.logout(),
    subscribe: (device, subscription) => studio.push.set(device, subscription as never),
  };
  const nativeDispatch = nativeDispatcher(
    studio.native,
    actor => studio.devices.isCurrent(actor),
    studio.nativeChat,
    general,
  );
  function accept(socket: WebSocket, local: boolean) {
    if (peers.size >= 128) { socket.terminate(); return; }
    const lifetime = new AbortController();
    let channel: Records | undefined;
    let unsubscribe: (() => void) | undefined;
    let sent = 0, acknowledged = 0, pending = 0, lastId = 0;
    const expires = setTimeout(() => close(4000), 10_000);
    const peer: Peer = { socket, alive: true, close, protocol: 4 };
    peers.add(peer);
    function close(code: number) {
      if (!peers.delete(peer)) return;
      clearTimeout(expires);
      unsubscribe?.();
      lifetime.abort();
      channel?.close();
      if (socket.readyState === WebSocket.OPEN) socket.close(code);
    }
    function send(header: unknown, body?: Uint8Array) {
      if (!peers.has(peer) || !channel) return;
      try {
        for (const part of channel.send(header, body)) {
          if (socket.bufferedAmount > 16 * 1024 * 1024) return close(4008);
          socket.send(part, { binary: true });
        }
      } catch { close(4000); }
    }
    function pump() {
      if (sent !== acknowledged) return;
      const events = studio.events(sent, 128);
      if (events.length) {
        sent = events.at(-1)!.seq;
        send({ type: "events", events });
      }
    }
    async function call(actor: Actor, id: number, method: string, params: unknown, body: Uint8Array) {
      try {
        if (!isNativeV4Method(method)) {
          editorFailure("SCHEMA_UNSUPPORTED", "原生协议不提供此旧方法");
        }
        // Only an upload chunk may carry a request body. Downloads carry
        // bodies only in responses.
        if (body.length && method !== "native.media.chunk") {
          editorFailure("INVALID_ARGUMENT", "请求参数无效");
        }
        const response = await nativeDispatch(actor, method, params, lifetime.signal, body);
        send({ type: "ok", id, result: response.value }, response.body);
      } catch (error) {
        send({ type: "error", id, ...describeEditorError(error) });
      } finally { pending--; }
    }

    socket.on("pong", () => { peer.alive = true; });
    socket.on("close", () => close(1000));
    socket.on("error", () => close(4000));
    socket.on("message", (data, binary) => {
      if (!peers.has(peer)) return;
      try {
        if (!binary || !Buffer.isBuffer(data)) return close(4000);
        if (!channel) {
          if (data.length !== 48) return close(4000);
          const response = respond(secret, data, randomBytes(32));
          channel = new Records(response.channel);
          socket.send(response.message, { binary: true });
          return;
        }
        const frame = channel.receive(data, peer.actor ? undefined : 1024);
        if (!frame) return;
        if (!peer.actor) {
          // Check the version before the v4-only schema so an old client gets
          // a structured refusal rather than a generic parse/disconnect error.
          const protocol = (frame.header as { protocol?: unknown } | null)?.protocol;
          if (protocol !== 4) {
            editorFailure("SCHEMA_UNSUPPORTED", "此版本只接受原生协议版本 4");
          }
          const auth = AuthSchema.parse(frame.header);
          if (frame.body.length) return close(4000);
          peer.actor = studio.devices.authenticate(auth, local ? owner.token : undefined);
          clearTimeout(expires);
          const latest = studio.latest();
          if (auth.afterSeq > latest) editorFailure("NEEDS_RECONCILIATION", "本地进度超过工作站，请重新同步");
          sent = acknowledged = auth.afterSeq;
          peer.protocol = 4;
          send({ type: "ready", ...peer.actor, latest, protocol: 4 });
          unsubscribe = studio.subscribe(pump);
          pump();
          return;
        }
        const request = RequestSchema.parse(frame.header);
        if (request.type === "ack") {
          if (frame.body.length || request.through !== sent || acknowledged === sent) return close(4000);
          acknowledged = sent;
          pump();
          return;
        }
        if (pending >= 32 || request.id <= lastId) return close(4008);
        pending++;
        lastId = request.id;
        const work = call(peer.actor, request.id, request.method, request.params, frame.body);
        jobs.add(work);
        void work.finally(() => jobs.delete(work));
      } catch (error) {
        if (error instanceof EditorError) send({ type: "error", id: 0, ...describeEditorError(error) });
        close(4000);
      }
    });
  }

  server.on("connection", (socket, request) => accept(socket, request.socket.remoteAddress === "127.0.0.1"));
  if (options.lan) {
    try { await setLan(true); }
    catch (error) { server.close(); secret.fill(0); throw error; }
  }
  const relay = relayBase ? serveRelay(relayBase, secret, accept) : undefined;
  const heartbeat = setInterval(() => {
    for (const peer of peers) {
      if (!peer.alive) peer.socket.terminate();
      else { peer.alive = false; peer.socket.ping(); }
    }
  }, 30_000).unref();
  return {
    owner, get port() { return network ? lanPort() : port; }, invite, setLan,
    get relayReady() { return relay?.ready() ?? false; },
    async close() {
      relay?.close();
      clearInterval(heartbeat);
      await setLan(false);
      for (const peer of peers) { peer.close(1001); peer.socket.terminate(); }
      for (const client of server.clients) client.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
      studio.models.cancelLogin();
      await Promise.allSettled(jobs);
      secret.fill(0);
    },
  };
}
