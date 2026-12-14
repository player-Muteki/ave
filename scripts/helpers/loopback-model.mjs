/** A deterministic offline model transport for integration tests. The real Pi
 * session calls the running daemon, FilmCraft and FFmpeg. No provider requests. */
import { createServer } from "node:http";
import { once } from "node:events";

export async function serveFixture(steps) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    requests.push(JSON.parse(Buffer.concat(parts).toString()));
    const next = steps.shift();
    if (!next) { res.writeHead(400); res.end("Unexpected turn"); return; }
    const call = typeof next === "string" ? null : { index: 0, type: "function", id: "call_" + requests.length,
      function: { name: next.tool, arguments: JSON.stringify(next.input) } };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    function send(delta, finish_reason) {
      res.write("data: " + JSON.stringify({
        id: "sse_" + requests.length, object: "chat.completion.chunk", model: "fixture",
        created: Math.floor(Date.now() / 1000), choices: [{ index: 0, delta, finish_reason }],
      }) + "\n\n");
    }
    send({ role: "assistant", ...(call ? { tool_calls: [call] } : { content: next }) }, null);
    send({}, call ? "tool_calls" : "stop");
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  return {
    requests, url: "http://127.0.0.1:" + address.port + "/v1",
    close() { server.closeAllConnections(); server.close(); },
  };
}
