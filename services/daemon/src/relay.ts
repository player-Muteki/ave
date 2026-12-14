import { createHash, createHmac } from "node:crypto";
import { WebSocket } from "ws";
import { editorFailure } from "@ave/contracts";

export function relayAddress(address: string) {
  const url = new URL(address);
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if ((url.protocol !== "wss:" && !(loopback && url.protocol === "ws:")) ||
      url.search || url.hash || url.username || url.password || url.pathname !== "/")
    editorFailure("INVALID_ARGUMENT", "请提供不含路径或凭据的 WSS 中继地址");
  return url.origin;
}

export function serveRelay(base: string, secret: Uint8Array, accept: (socket: WebSocket, local: false) => void) {
  const routeKey = createHmac("sha256", secret).update("AVE/2 relay host").digest("hex");
  const route = createHash("sha256").update(routeKey).digest("hex");
  const idle = new Set<WebSocket>();
  const retries = new Set<NodeJS.Timeout>();
  let stopped = false;

  function reserve(attempt = 0) {
    if (stopped) return;
    const socket = new WebSocket(base + "/host/" + routeKey, {
      maxPayload: 65535, handshakeTimeout: 10_000, perMessageDeflate: false,
    });
    idle.add(socket);
    let alive = true;
    const ping = setInterval(() => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (!alive) return socket.terminate();
      alive = false;
      socket.ping();
    }, 25_000).unref();
    socket.on("pong", () => { alive = true; });
    socket.on("error", () => socket.terminate());
    socket.on("close", () => {
      clearInterval(ping);
      if (!idle.delete(socket) || stopped) return;
      const backoff = Math.min(30_000, 500 * 2 ** Math.min(attempt, 6));
      const timer = setTimeout(() => { retries.delete(timer); reserve(attempt + 1); }, backoff).unref();
      retries.add(timer);
    });
    // Only arm the short NK timeout when a phone actually connects.
    socket.once("message", (data, binary) => {
      clearInterval(ping);
      if (!idle.delete(socket) || stopped) return;
      reserve();
      accept(socket, false);
      socket.emit("message", data, binary);
    });
  }
  reserve();
  reserve();
  return {
    url: base + "/join/" + route,
    ready: () => [...idle].some(socket => socket.readyState === WebSocket.OPEN),
    close() {
      stopped = true;
      for (const timer of retries) clearTimeout(timer);
      for (const socket of idle) socket.terminate();
      idle.clear();
    },
  };
}
