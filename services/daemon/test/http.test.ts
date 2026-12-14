import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { it, expect, onTestFinished } from "vitest";
import { fetch } from "undici";
import { workstationProxy } from "../src/http.js";

async function start(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error();
  return "http://127.0.0.1:" + addr.port;
}

it("honors configured outbound proxies but never routes local model data through one", async () => {
  const requests: string[] = [];
  const proxy = await start(createServer((req, res) => { requests.push(req.url!); res.end("via proxy"); }));
  const local = await start(createServer((_req, res) => res.end("direct")));
  expect(workstationProxy({})).toBeUndefined();
  const dispatcher = workstationProxy({ HTTPS_PROXY: proxy, HTTP_PROXY: proxy, NO_PROXY: ".office.invalid" })!;
  onTestFinished(() => dispatcher.destroy());
  expect(await (await fetch(local + "/v1", { dispatcher })).text()).toBe("direct");
  expect(requests).toHaveLength(0);
  expect(await (await fetch("http://example.invalid/models", { dispatcher })).text()).toBe("via proxy");
  expect(requests).toEqual(["http://example.invalid/models"]);
});
