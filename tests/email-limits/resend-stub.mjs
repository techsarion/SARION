import http from "node:http";

/**
 * Local stand-in for Resend's API: records messages, delivers nothing.
 * @typedef {{ messages: { to: string | string[], subject: string }[], attempts: number, failNext: number, url: string, close: () => Promise<unknown> }} ResendStub
 * @returns {Promise<ResendStub>}
 */
export async function startResendStub(port = 0) {
  /** @type {ResendStub} */
  const stub = { messages: [], attempts: 0, failNext: 0, url: "", close: async () => {} };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      stub.attempts++;
      res.setHeader("content-type", "application/json");
      if (stub.failNext > 0) {
        stub.failNext--;
        res.statusCode = 422;
        return res.end(JSON.stringify({ name: "validation_error", message: "stub failure" }));
      }
      stub.messages.push(JSON.parse(body));
      res.end(JSON.stringify({ id: `stub_${stub.messages.length}` }));
    });
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", () => r(undefined)));
  stub.url = `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (server.address()).port}`;
  stub.close = () => new Promise((r) => { server.closeAllConnections(); server.close(r); });
  return stub;
}
