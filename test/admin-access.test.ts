import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createAdminAccess } from "../src/access";
import { createSwaggerizer, type Swaggerizer } from "../src/server";

const host = "localhost:8080";
const refused = (headers: http.IncomingHttpHeaders, allow?: string[], method = "GET") =>
  createAdminAccess(allow).refusal(method, { host, ...headers }) !== undefined;

describe("admin access rules", () => {
  test("loopback origins, the admin page and non-browser clients are allowed", () => {
    for (const origin of ["http://localhost:3000", "http://127.0.0.1:5173", "http://[::1]:4200", "https://app.localhost"]) {
      assert.equal(refused({ origin }), false, origin);
    }
    assert.equal(refused({}), false);
    assert.equal(refused({ host: "192.168.1.5:8080", origin: "http://192.168.1.5:8080" }), false);
    assert.equal(refused({ host: "[::1]:8080" }), false);
  });

  test("other origins are refused", () => {
    for (const origin of ["https://evil.example", "http://localhost.evil.example", "http://192.168.1.9:3000", "null", "junk"]) {
      assert.equal(refused({ origin }), true, origin);
    }
    assert.equal(refused({ origin: "https://evil.example" }, undefined, "OPTIONS"), true);
  });

  test("a DNS name that is not listed cannot address the server", () => {
    assert.equal(refused({ host: "evil.example:8080", origin: "http://evil.example:8080" }), true);
    assert.equal(refused({ host: "evil.example:8080" }), true);
    assert.equal(refused({ host: "devbox:8080", origin: "http://devbox:8080" }, ["devbox"]), false);
  });

  test("cross-site requests without an Origin are allowed only as a top-level link", () => {
    const site = { "sec-fetch-site": "cross-site" };
    assert.equal(refused({ ...site, "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" }), true);
    assert.equal(refused({ ...site, "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" }), true);
    assert.equal(refused({ ...site, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }), false);
    assert.equal(refused({ "sec-fetch-site": "none" }), false);
  });

  test("allowed entries: exact origins, hostnames and '*'", () => {
    const allow = ["https://app.example.test"];
    assert.equal(refused({ origin: "https://app.example.test" }, allow), false);
    assert.equal(refused({ origin: "http://app.example.test" }, allow), true);
    assert.equal(refused({ origin: "http://devbox:3000" }, ["devbox"]), false);
    assert.equal(refused({ host: "anything", origin: "https://evil.example" }, ["*"]), false);
    assert.throws(() => createAdminAccess(["http://"]), /Invalid allowed origin/);
  });
});

describe("admin access on the server", () => {
  let server: Swaggerizer;
  let port: number;

  before(async () => {
    server = createSwaggerizer({ silent: true, allowOrigins: ["https://trusted.example"] });
    await server.load("example_specs");
    const listening = await server.listen(0, "127.0.0.1");
    port = (listening.address() as { port: number }).port;
  });
  after(() => server.close());

  const send = (path: string, headers: Record<string, string> = {}, method = "GET") =>
    new Promise<{ status: number; allowOrigin: unknown }>((resolve, reject) => {
      http
        .request({ host: "127.0.0.1", port, path, method, headers }, res => {
          res.resume();
          res.on("end", () => resolve({ status: res.statusCode!, allowOrigin: res.headers["access-control-allow-origin"] }));
        })
        .on("error", reject)
        .end();
    });

  test("a refused caller gets a 403 and no CORS headers, preflight included", async () => {
    const origin = "https://evil.example";
    assert.deepEqual(await send("/swaggerizer/api/state", { origin }), { status: 403, allowOrigin: undefined });
    assert.deepEqual(
      await send("/swaggerizer/api/select", { origin, "access-control-request-method": "POST" }, "OPTIONS"),
      { status: 403, allowOrigin: undefined }
    );
  });

  test("a refused request changes nothing", async () => {
    const path = "/swaggerizer/api/select?method=get&route=/pets&code=500";
    assert.equal((await send(path, { origin: "https://evil.example" })).status, 403);
    assert.deepEqual(server.scenarios, {});
  });

  test("allowed callers keep CORS access, and mock routes stay open", async () => {
    const trusted = "https://trusted.example";
    assert.deepEqual(await send("/swaggerizer/api/state", { origin: trusted }), { status: 200, allowOrigin: trusted });
    const origin = "https://evil.example";
    assert.deepEqual(await send("/pets", { origin }), { status: 200, allowOrigin: origin });
  });
});
